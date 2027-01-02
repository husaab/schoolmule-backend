// services/messageNotifier.js
//
// Drains message_email_jobs. A job is one (conversation, recipient) pair that
// becomes due two minutes after the first message the recipient has not seen;
// every message posted in that window rides in the same email. The job is
// skipped outright when the recipient has read the thread since, muted it,
// or has no address.
//
// IMPORTANT: startWorker() must only be called from a real server process
// (see the require.main guard in server.js). Every test suite requires
// server.js, so a poller started at module load would leave timers running.

const db = require('../config/database');
const logger = require('../logger');
const q = require('../queries/messaging.queries');
const schoolQueries = require('../queries/school.queries');
const { getResend, sendOrThrow } = require('../utils/emailUtils');
const { schoolSender } = require('./email/senderIdentity');
const { getSchoolName } = require('../utils/schoolUtils');
const { getConversationDigestEmailHTML, getGuardianInviteEmailHTML, getAnnouncementEmailHTML } = require('../templates/emailTemplate');
const aq = require('../queries/announcement.queries');
const { scopeLabel, parentLink, studentLink } = require('../utils/announcementScope');
const { avatarPngUrl } = require('../utils/avatar');
const adminUserQueries = require('../queries/adminUser.queries');
const { emailAttachments } = require('../utils/attachmentUpload');
const scheduler = require('./classroom/scheduler');
const classroom = require('./classroom/classroomNotifier');
const outbox = require('./email/outbox');
const { heldSchools, noteSent } = require('./email/sendingGate');
const replyReminders = require('./replyReminders');
const meetingsScheduler = require('./meetings/scheduler');
const push = require('./push/pushQueue');
const { threadPath } = require('../utils/appPaths');
const { isEffectivelyModified } = require('../utils/modifiedMark');
const { isTeachingStaffRow } = require('./access/teaching');

const DEFAULT_INTERVAL_MS = 30000;
const MAX_ATTEMPTS = 3;
const RATE_LIMIT_MS = 600;
const EMAIL_DELAY = '2 minutes';
// Announcement fan-out per tick: bounded so a school-wide post cannot starve message digests.
const ANNOUNCEMENT_BATCH = 40;
// Postgres: relation does not exist.
const UNDEFINED_TABLE = '42P01';

let timer = null;
let draining = false;
// Toronto date of the last reminder sweep; one sweep per day.
let lastReminderDate = null;
const torontoDate = () => new Date().toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
// Set when the outbox table is missing: say so once and stand down.
let disabledReason = null;
// Files of one announcement, downloaded once per tick and shared by every recipient's job.
const announcementFileCache = new Map();
let announcementsDisabled = null;
// Set when classwork_items is missing (migration not applied): say so once and stand down.
let classworkDisabled = null;

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const timeLabel = (d) =>
  new Date(d).toLocaleString('en-CA', {
    timeZone: 'America/Toronto', month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit',
  });

function threadLink(role, conversationId) {
  return `${process.env.FRONTEND_URL || ''}${threadPath(role, conversationId)}`;
}

/** "14/20 (70%)" for the facts block, or null when the score must not be shown. */
async function contextLineFor(ctx) {
  if (!ctx.assessment_id) return null;
  const { rows } = await db.query(q.selectAssessmentContext, [ctx.assessment_id, ctx.student_id]);
  const a = rows[0];
  if (!a) return null;
  // The publish gate: a guardian or the student never sees an unpublished score.
  if ((ctx.recipient_role === 'PARENT' || ctx.recipient_role === 'STUDENT') && !a.is_published) return null;
  if (a.status === 'missing') return 'Missing (0%)';
  if (a.status === 'excused') return 'Excused';
  if (a.score == null || !a.max_score) return null;
  const pct = Math.round((Number(a.score) / Number(a.max_score)) * 1000) / 10;
  const line = `${Number(a.score)}/${Number(a.max_score)} (${pct}%)`;
  return isEffectivelyModified(a) ? `${line} · Modified` : line;
}

/**
 * The digest's subject. Parent–teacher threads keep main's wording ("Mona
 * sent a message about Amina's Unit 3 Quiz"). A thread the student is in
 * (S10) never names the student twice: a general thread shows its own
 * subject line ("New message from Adam Haddad: Question about the quiz";
 * to the student "Ziad Teacher sent you a message: …"), and there is no
 * possessive when the student wrote about their own work.
 */
function digestSubject({ ctx, msgs, forStudent }) {
  const sender = msgs[0].sender_name || 'SchoolMule';
  const many = msgs.length > 1;
  const general = Boolean(ctx.includes_student && !ctx.assessment_id && !ctx.classwork_item_id);
  if (forStudent && general) return many ? `${msgs.length} new messages: ${ctx.title}` : `${sender} sent you a message: ${ctx.title}`;
  if (forStudent) return many ? `${msgs.length} new messages about ${ctx.title}` : `${sender} sent you a message about ${ctx.title}`;
  if (general) return many ? `${msgs.length} new messages: ${ctx.title}` : `New message from ${sender}: ${ctx.title}`;
  if (many) return `${msgs.length} new messages about ${ctx.student_name}'s ${ctx.title}`;
  if (ctx.includes_student && msgs[0].sender_role === 'STUDENT') return `${sender} sent a message about ${ctx.title}`;
  return `${sender} sent a message about ${ctx.student_name}'s ${ctx.title}`;
}

/** Process one claimed job. Returns 'sent' | 'skipped'. Throws on a send failure. */
async function processJob(job) {
  const { rows } = await db.query(q.selectJobContext, [job.job_id]);
  const ctx = rows[0];
  if (!ctx) {
    await db.query(q.finishJob, [job.job_id, 'skipped', 'job context missing']);
    return 'skipped';
  }

  const readSince = Boolean(ctx.last_read_at) && new Date(ctx.last_read_at) >= new Date(ctx.last_message_at);
  if (ctx.muted || ctx.recipient_archived || !ctx.recipient_email || readSince) {
    const reason = ctx.muted ? 'muted'
      : readSince ? 'read before send'
        : ctx.recipient_archived ? 'recipient archived' : 'no recipient';
    await db.query(q.finishJob, [job.job_id, 'skipped', reason]);
    return 'skipped';
  }
  // Student threads (T17), re-checked at send time.
  const isStudent = ctx.recipient_role === 'STUDENT';
  const threadSkip = isStudent && !ctx.recipient_in_thread ? 'not in thread'
    : isStudent && !ctx.student_email_on ? 'student email off'
      : ctx.recipient_role === 'PARENT' && ctx.guardians_hidden ? 'hidden from guardians'
        : null;
  if (threadSkip) {
    await db.query(q.finishJob, [job.job_id, 'skipped', threadSkip]);
    return 'skipped';
  }

  // Timestamps that go back into SQL stay as Postgres text (microseconds). A JS
  // Date keeps milliseconds only, so the message just emailed would read as newer
  // than last_emailed_at and be queued and sent again until the thread is read.
  const since = ctx.since_exact;
  const { rows: msgs } = await db.query(q.selectMessagesForEmail, [job.conversation_id, job.recipient_id, since]);
  if (!msgs.length) {
    await db.query(q.finishJob, [job.job_id, 'skipped', 'nothing unread']);
    return 'skipped';
  }

  // The files ride inside the email so a parent never has to open the portal
  // to see a worksheet; anything over the size budget falls back to a link.
  const withFiles = msgs.filter((m) => m.attachment_count > 0).map((m) => m.message_id);
  const { rows: attachmentRows } = withFiles.length
    ? await db.query(q.selectAttachmentsByMessageIds, [withFiles])
    : { rows: [] };
  const { attachments, files } = await emailAttachments(attachmentRows);

  let schoolInfo = null;
  try {
    const r = await db.query(schoolQueries.selectSchoolByCode, [job.school]);
    schoolInfo = r.rows[0] || null;
  } catch (error) {
    logger.warn('School lookup failed for message email:', error);
  }
  const schoolName = getSchoolName(job.school);

  const html = getConversationDigestEmailHTML({
    forStudent: isStudent,
    // "Your parents are in every conversation" only when it's true: a linked
    // guardian, and not an item thread the school keeps from guardians.
    parentsIncluded: !ctx.guardians_hidden && Boolean(ctx.has_guardians),
    recipientFirstName: ctx.recipient_first_name,
    studentName: ctx.student_name,
    className: ctx.class_subject,
    title: ctx.title,
    contextLine: await contextLineFor(ctx),
    messages: msgs.map((m) => ({
      senderName: m.sender_name || 'SchoolMule',
      body: m.body,
      sentAtLabel: timeLabel(m.created_at),
      attachmentCount: m.attachment_count,
      attachments: files.filter((f) => f.message_id === m.message_id),
    })),
    link: await messageLink(ctx, job.recipient_id, job.conversation_id),
    accountSetup: Boolean(ctx.recipient_invite_pending),
    schoolName,
    schoolInfo,
  });
  const subject = digestSubject({ ctx, msgs, forStudent: isStudent });

  await sendOrThrow(getResend(), {
    ...schoolSender({ school: job.school, schoolInfo, role: 'messages' }),
    to: [ctx.recipient_email],
    subject,
    html,
    ...(attachments.length ? { attachments } : {}),
  });

  // Resend accepted it: record that FIRST so a bookkeeping hiccup can never resend.
  await db.query(q.finishJob, [job.job_id, 'sent', null]);
  const lastRendered = msgs[msgs.length - 1].created_at_exact;
  try {
    await db.query(q.markEmailed, [job.conversation_id, job.recipient_id, lastRendered]);
    // A message posted while we were sending has no job of its own (the
    // pending row swallowed its enqueue); give it one now.
    const { rows: newer } = await db.query(q.selectMessagesForEmail, [job.conversation_id, job.recipient_id, lastRendered]);
    if (newer.length) {
      await db.query(q.enqueueEmailJobs, [job.conversation_id, [job.recipient_id], job.school, EMAIL_DELAY]);
    }
  } catch (error) {
    logger.warn({ jobId: job.job_id, err: error.message }, 'Sent digest but failed to update participant state');
  }
  return 'sent';
}

/**
 * Where an email's button goes: the thread, or for a guardian with no account
 * yet a fresh invite link, since they have no way to sign in.
 * `ctx` needs recipient_role and recipient_invite_pending.
 */
async function messageLink(ctx, recipientId, conversationId) {
  if (!ctx.recipient_invite_pending) return threadLink(ctx.recipient_role, conversationId);
  const { rows: [token] } = await db.query(adminUserQueries.createInviteToken, [recipientId]);
  return inviteLink(token.token, conversationId);
}

/** Build the invite landing link: set a password, then land in the thread. */
function inviteLink(token, conversationId) {
  const base = process.env.FRONTEND_URL || '';
  const next = encodeURIComponent(threadPath('PARENT', conversationId));
  return `${base}/reset-password?token=${token}&invite=1&next=${next}`;
}

/**
 * One reminder per invited guardian, three days after the invite, while the
 * account is still pending, carrying the messages waiting for them as they
 * read now. If every one has been taken back, nothing is left to remind them
 * of. A held school's (services/email/sendingGate.js) are left for a later day.
 * Runs once per Toronto day from the worker tick.
 * @returns the number of reminders sent
 */
async function sendInviteReminders() {
  const { rows } = await db.query(q.selectInviteReminderCandidates, [await heldSchools(db)]);
  let sent = 0;
  for (const link of rows) {
    try {
      const { rows: waiting } = await db.query(q.selectMessagesForEmail, [link.invite_conversation_id, link.parent_id, link.since_exact]);
      if (!waiting.length) {
        await db.query(q.markInviteReminded, [link.parent_student_link_id]);
        continue;
      }
      const { rows: tok } = await db.query(adminUserQueries.createInviteToken, [link.parent_id]);
      let schoolInfo = null;
      try {
        const r = await db.query(schoolQueries.selectSchoolByCode, [link.school]);
        schoolInfo = r.rows[0] || null;
      } catch (e) {
        logger.warn('School lookup failed for invite reminder:', e);
      }
      const schoolName = getSchoolName(link.school);
      const studentFirstName = String(link.student_name || '').split(' ')[0];
      await sendOrThrow(getResend(), {
        ...schoolSender({ school: link.school, schoolInfo, role: 'messages' }),
        to: [link.email],
        subject: `Still waiting for you: a message about ${studentFirstName}`,
        html: getGuardianInviteEmailHTML({
          recipientFirstName: link.first_name || link.parent_name,
          teacherName: link.invited_by_name || 'A teacher',
          studentFirstName,
          title: link.conversation_title || 'Your conversation on SchoolMule',
          preview: null,
          messages: waiting.map((m) => ({
            senderName: m.sender_name || 'SchoolMule',
            body: m.body,
            sentAtLabel: timeLabel(m.created_at),
            attachmentCount: m.attachment_count,
          })),
          url: inviteLink(tok[0].token, link.invite_conversation_id),
          schoolName,
          schoolInfo,
          reminder: true,
        }),
      });
      await db.query(q.markInviteReminded, [link.parent_student_link_id]);
      sent += 1;
      await sleep(RATE_LIMIT_MS);
    } catch (error) {
      logger.warn({ linkId: link.parent_student_link_id, err: error.message }, 'Invite reminder failed');
    }
  }
  return sent;
}

async function remindIfDue(today = torontoDate()) {
  if (today === lastReminderDate) return 0;
  lastReminderDate = today;
  return sendInviteReminders();
}

// ── Announcements ───────────────────────────────────────────────────

function announcementLink(kind, ctx, token) {
  const base = process.env.FRONTEND_URL || '';
  if (kind === 'student') return studentLink(ctx);
  if (kind === 'signup') return `${base}/signup/${String(ctx.school).toLowerCase()}/parent`;
  if (kind === 'invite') {
    return `${base}/reset-password?token=${token}&invite=1&next=${encodeURIComponent(`/parent/messages?tab=announcements&announcement=${ctx.announcement_id}`)}`;
  }
  return parentLink(ctx.announcement_id);
}

/** An announcement's files for email, downloaded once per tick (see announcementFileCache). */
async function announcementFiles(ctx) {
  if (!(ctx.attachment_count > 0)) return { attachments: [], files: [] };
  const cached = announcementFileCache.get(ctx.announcement_id);
  if (cached) return cached;
  const { rows } = await db.query(aq.selectAttachments, [ctx.announcement_id]);
  const result = await emailAttachments(rows);
  announcementFileCache.set(ctx.announcement_id, result);
  return result;
}

/** One announcement job: render the row as it is now and send once. Returns 'sent' | 'skipped'. */
async function processAnnouncementJob(job) {
  const { rows } = await db.query(aq.selectAnnouncementJobContext, [job.job_id]);
  const ctx = rows[0];
  const isStudent = ctx?.kind === 'student';
  // child_names is derived through IN_AUDIENCE per recipient, so an empty list
  // means this address no longer belongs to anyone in the audience (a family
  // removed from a custom post, or an archived student) — do not send. A
  // student job asks the same of the student's own row, and re-checks the
  // school's student-email switch, which may have been turned off since.
  const outOfAudience = isStudent
    ? (!ctx.student_in_audience ? 'removed from audience' : !ctx.student_email_on ? 'student email off' : null)
    : (!(ctx?.child_names && ctx.child_names.length) ? 'removed from audience' : null);
  const skip = !ctx ? 'job context missing'
    : ctx.deleted_at ? 'announcement removed'
      : ctx.recipient_archived ? 'recipient archived'
        : !ctx.recipient_email ? 'no recipient'
          : ctx.address_changed ? 'address changed'
            : outOfAudience;
  if (skip) {
    await db.query(aq.finishAnnouncementJob, [job.job_id, 'skipped', skip]);
    return 'skipped';
  }
  let token = null;
  if (ctx.kind === 'invite' && ctx.recipient_id) {
    await db.query(adminUserQueries.deleteTokensForUser, [ctx.recipient_id]);
    const { rows: tok } = await db.query(adminUserQueries.createInviteToken, [ctx.recipient_id]);
    token = tok[0]?.token;
  }
  let schoolInfo = null;
  try {
    const r = await db.query(schoolQueries.selectSchoolByCode, [ctx.school]);
    schoolInfo = r.rows[0] || null;
  } catch (error) {
    logger.warn('School lookup failed for announcement email:', error);
  }
  const schoolName = getSchoolName(ctx.school);
  const label = scopeLabel(ctx);
  const { attachments, files } = await announcementFiles(ctx);
  const link = announcementLink(ctx.kind, ctx, token);
  const html = getAnnouncementEmailHTML({
    recipientFirstName: isStudent ? (ctx.student_first_name || ctx.recipient_first_name) : ctx.recipient_first_name,
    authorName: ctx.author_name || 'SchoolMule',
    authorAvatarUrl: isStudent ? avatarPngUrl(ctx.author_avatar) : null,
    scopeLabel: label,
    childNames: ctx.scope === 'school' || isStudent ? [] : ctx.child_names || [],
    title: ctx.title,
    body: ctx.body,
    attachmentCount: ctx.attachment_count,
    attachments: files,
    link,
    ackRequested: Boolean(ctx.ack_requested),
    ackLink: `${link}&ack=1`,
    kind: ctx.kind,
    schoolName,
    schoolInfo,
  });
  // A reply to a teacher's post should reach the teacher as well as the office.
  // That includes an admin who also teaches (teaching staff); other admin
  // authors are the office. An archived author has no inbox to reach.
  // Never for a student: a student must not open an email side-channel to a
  // teacher without the parents (D14); students ask in SchoolMule.
  const authorTeaches = isTeachingStaffRow({ role: ctx.author_role, also_teaches: ctx.author_also_teaches });
  const extraReplyTo = !isStudent && authorTeaches && !ctx.author_archived && ctx.author_email ? [ctx.author_email] : [];
  await sendOrThrow(getResend(), {
    ...schoolSender({ school: ctx.school, schoolInfo, role: 'messages', extraReplyTo }),
    to: [ctx.recipient_email],
    subject: `${label}: ${ctx.title}`,
    html,
    ...(attachments.length ? { attachments } : {}),
  });
  await db.query(aq.finishAnnouncementJob, [job.job_id, 'sent', null]);
  return 'sent';
}

async function drainAnnouncementOnce() {
  if (announcementsDisabled) return 0;
  const held = await heldSchools(db);
  let rows;
  try {
    ({ rows } = await db.query(aq.claimDueAnnouncementJob, [held]));
  } catch (error) {
    if (error?.code === UNDEFINED_TABLE) {
      announcementsDisabled = 'announcements_migration.sql has not been applied';
      logger.error('Announcement emails disabled: announcement_email_jobs is missing. Apply announcements_migration.sql and restart.');
      return 0;
    }
    throw error;
  }
  const job = rows[0];
  if (!job) return 0;
  try {
    const outcome = await processAnnouncementJob(job);
    if (outcome === 'sent') {
      await noteSent(db, job.school);
      await sleep(RATE_LIMIT_MS);
    }
  } catch (error) {
    await db.query(aq.retryOrFailAnnouncementJob, [job.job_id, String(error.message || error), MAX_ATTEMPTS]);
    logger.warn({ jobId: job.job_id, attempts: job.attempts, err: error.message }, 'Announcement email failed; will retry');
  }
  return 1;
}

/** Drains announcement jobs, bounded per tick. */
async function drainAnnouncements(limit = ANNOUNCEMENT_BATCH) {
  let handled = 0;
  announcementFileCache.clear();
  try {
    while (handled < limit) {
      const n = await drainAnnouncementOnce();
      if (n === 0) break;
      handled += n;
    }
  } finally {
    // Buffers are only worth holding for one fan-out; free them between ticks.
    announcementFileCache.clear();
  }
  return handled;
}

/**
 * Claim and process one due job, if any.
 * @returns the number of jobs handled (0 or 1)
 */
async function drainOnce() {
  if (disabledReason) return 0;

  const held = await heldSchools(db);
  let rows;
  try {
    ({ rows } = await db.query(q.claimDueJob, [held]));
  } catch (error) {
    if (error?.code === UNDEFINED_TABLE) {
      disabledReason = 'messaging_migration.sql has not been applied';
      stopWorker();
      logger.error('Message notifier disabled: message_email_jobs is missing. Apply messaging_migration.sql and restart.');
      return 0;
    }
    throw error;
  }

  const job = rows[0];
  if (!job) return 0;

  try {
    const outcome = await processJob(job);
    if (outcome === 'sent') {
      await noteSent(db, job.school);
      await sleep(RATE_LIMIT_MS);
    }
  } catch (error) {
    await db.query(q.retryOrFailJob, [job.job_id, String(error.message || error), MAX_ATTEMPTS]);
    logger.warn({ jobId: job.job_id, attempts: job.attempts, err: error.message }, 'Message email failed; will retry');
  }
  return 1;
}

/** Drains until the queue is empty (bounded), so a backlog clears in one tick. */
async function drainAll(limit = 20) {
  let handled = 0;
  while (handled < limit) {
    const n = await drainOnce();
    if (n === 0) break;
    handled += n;
  }
  return handled;
}

/**
 * Posts scheduled classwork whose time has come. Never throws: a failure is
 * logged and the tick carries on with the email queues.
 * @returns {Promise<{ item_id: string, class_id: string }[]>} the items posted
 */
async function promoteScheduled() {
  if (classworkDisabled) return [];
  try {
    return await scheduler.promoteScheduledItems();
  } catch (error) {
    if (error?.code === UNDEFINED_TABLE) {
      classworkDisabled = 'student_portal_20_classwork.sql has not been applied';
      logger.error('Scheduled classwork disabled: classwork_items is missing. Apply student_portal_20_classwork.sql and restart.');
      return [];
    }
    logger.error({ err: error }, 'Posting scheduled classwork failed');
    return [];
  }
}

/**
 * The classroom part of a tick (T21), before the other queues: post scheduled
 * classwork, queue its "new work" emails and run the daily sweeps (due
 * reminders, missing alerts, summaries). Never throws.
 */
async function classroomTick(now = new Date()) {
  try {
    const promoted = await promoteScheduled();
    if (promoted.length) await classroom.enqueueNewWork(promoted.map((r) => r.item_id), { now });
    await classroom.runSchedule(now);
  } catch (error) {
    logger.error({ err: error }, 'Classroom emails tick failed');
  }
}

/**
 * Queues the day's reply reminders, office emails and parent nudges (from
 * 7 am Toronto, once per school day), just before the outbox drain that sends
 * them. Never throws.
 */
async function replyReminderTick(now = new Date()) {
  try {
    return await replyReminders.runSchedule(now);
  } catch (error) {
    logger.error({ err: error }, 'Reply reminders tick failed');
    return null;
  }
}

/**
 * Parent–teacher meetings (services/meetings/scheduler): opens booking when
 * it's due (queuing every invitation at once) and queues the reminders,
 * "times still open" and teachers' lists. Never throws.
 */
async function meetingsTick(now = new Date()) {
  try {
    return await meetingsScheduler.runSchedule(now);
  } catch (error) {
    logger.error({ err: error }, 'Parent–teacher meetings tick failed');
    return null;
  }
}

/**
 * Sends due email_outbox rows (the parents' "New Grades Posted", the reply
 * reminders), first in the tick: a teacher may be watching the publish
 * window. Never throws.
 */
async function drainEmailOutbox() {
  try {
    return await outbox.drainOutbox();
  } catch (error) {
    logger.error({ err: error }, 'Sending outbox emails failed');
    return 0;
  }
}

/**
 * Sends due classroom emails, last in the tick so a 4 pm surge of summaries
 * never holds back message digests or announcements. Never throws.
 */
async function drainClassroom() {
  try {
    return await classroom.drainClassroomJobs();
  } catch (error) {
    logger.error({ err: error }, 'Sending classroom emails failed');
    return 0;
  }
}

// A kick that arrived mid-tick: run again once this one ends.
let kickedWhileDraining = false;

/**
 * One pass over every queue. Never overlaps itself (a tick or kick that
 * arrives meanwhile asks for one more pass). When the outbox had more due
 * than one pass sends (a big report card send), the next pass starts at
 * once, so its progress bar never stalls for the 30-second interval.
 */
async function runTick() {
  if (draining) {
    kickedWhileDraining = true;
    return;
  }
  draining = true;
  kickedWhileDraining = false;
  let more = false;
  try {
    // Push first: a notification is a second's work and someone is waiting for it.
    await push.drain();
    await replyReminderTick();
    await meetingsTick();
    more = (await drainEmailOutbox()) >= outbox.DRAIN_LIMIT;
    await classroomTick();
    if (!disabledReason) await remindIfDue();
    await drainAll();
    await drainAnnouncements();
    await drainClassroom();
  } catch (error) {
    // Never let a worker error take the process down.
    logger.error({ err: error }, 'Message notifier tick failed');
  } finally {
    draining = false;
    if ((more || kickedWhileDraining) && timer) setImmediate(() => { void runTick(); });
  }
}

function startWorker(intervalMs = DEFAULT_INTERVAL_MS) {
  if (timer) return;
  disabledReason = null;
  announcementsDisabled = null;
  classworkDisabled = null;
  classroom.resetScheduleState();
  outbox.resetOutboxState();
  replyReminders.resetScheduleState();
  meetingsScheduler.resetScheduleState();
  // A restart part-way through the day must not re-run the reminder sweep.
  lastReminderDate = torontoDate();
  timer = setInterval(runTick, intervalMs);
  // A send someone is watching (report cards) starts a tick now.
  outbox.setKick(() => { void runTick(); });
  // A queued push is sent at once, without waiting for the tick.
  push.start();
  // Don't hold the event loop open on shutdown.
  if (typeof timer.unref === 'function') timer.unref();
  logger.info({ intervalMs }, 'Message notifier started');
}

function stopWorker() {
  if (timer) {
    clearInterval(timer);
    timer = null;
  }
  outbox.setKick(null);
  push.stop();
}

module.exports = {
  startWorker, stopWorker, drainOnce, drainAll, processJob, sendInviteReminders, messageLink, timeLabel, MAX_ATTEMPTS,
  drainAnnouncements, processAnnouncementJob, ANNOUNCEMENT_BATCH, promoteScheduled, classroomTick, drainClassroom,
  drainEmailOutbox, replyReminderTick, meetingsTick,
};
