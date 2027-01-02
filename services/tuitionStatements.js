// services/tuitionStatements.js
//
// Finance → Tuition → Statements: a PDF per family saying what it owes for a
// period, previewed, then emailed to its addresses with the PDF attached.
//
//   review    the grid (services/finance/gridData → assembleGrid → ledger.js,
//             invoices dated after today left out) → one statement per family
//             (statements/build.js). Nothing is stored; a preview renders one
//             family's PDF on request.
//   send      recomputes the same rows, refuses with STALE when a reviewed
//             row's numbers changed, then stores a run and one item per family
//             (its snapshot) and queues one email_outbox row per address, in
//             one transaction. The outbox renders the email and the PDF from
//             the snapshot as each goes (tuitionStatementHandler), so what was
//             reviewed is what is sent, closing the page stops nothing, and an
//             address taken off the family since is skipped.
//   history   each send with its per-family delivery, the PDF as sent, retry,
//             resend one family, cancel what is still queued, remove.
//
// No money is written anywhere and nothing reaches QuickBooks.

const defaultDb = require('../config/database');
const logger = require('../logger');
const q = require('../queries/tuitionStatements.queries');
const schoolQueries = require('../queries/school.queries');
const outbox = require('./email/outbox');
const { schoolSender } = require('./email/senderIdentity');
const { getResend, sendOrThrow } = require('../utils/emailUtils');
const { getSchoolName } = require('../utils/schoolUtils');
const audit = require('./audit/auditLog');
const gridData = require('./finance/gridData');
const { monthKeys } = require('./finance/ledger');
const { round2, dateStr } = require('./finance/util');
const { resolvePeriod, periodLabel } = require('./finance/statements/period');
const { buildStatementRows } = require('./finance/statements/build');
const message = require('./finance/statements/message');
const render = require('./finance/statements/render');

const KIND = 'tuition_statement';
const STALE_SYNC_MS = 24 * 3600 * 1000;
const RECENT_RUNS = 25;
// A whole send (a PDF made for each of up to ~300 emails) waits behind the
// school's other mail (payments 2, meetings 4, the rest 5); one family's
// resend goes at once.
const BULK_PRIORITY = 6;
const RESEND_PRIORITY = 2;
const SCOPES = ['all', 'owing', 'paid', 'picked'];

const SKIP = {
  GONE: 'Send removed',
  CANCELLED: 'Cancelled',
  NOT_FAMILY: 'No longer a family address',
};

/** An error the controller turns into its status and body. */
class StatementError extends Error {
  constructor(status, message, { code = null, data = null } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const todayIn = (timeZone) => new Date().toLocaleDateString('en-CA', { timeZone: timeZone || 'America/Toronto' });

// ─── Settings ─────────────────────────────────────────────────────────

/** The school's words, every unset one at its default. */
function shapeSettings(row, school) {
  const defaults = {
    contactEmail: school.email || null,
    subject: message.DEFAULT_SUBJECT,
    body: message.DEFAULT_BODY,
    footerNote: '',
  };
  const saved = {
    contactEmail: row?.contact_email ?? null,
    subject: row?.subject_template ?? null,
    body: row?.body_template ?? null,
    footerNote: row?.footer_note ?? null,
  };
  return {
    contactEmail: saved.contactEmail ?? defaults.contactEmail,
    subject: saved.subject ?? defaults.subject,
    body: saved.body ?? defaults.body,
    footerNote: saved.footerNote ?? defaults.footerNote,
    isDefault: {
      contactEmail: saved.contactEmail === null,
      subject: saved.subject === null,
      body: saved.body === null,
      footerNote: saved.footerNote === null,
    },
    defaults,
    placeholders: message.PLACEHOLDERS,
    lastPeriod: row?.last_period ?? null,
    updatedAt: row?.updated_at ?? null,
  };
}

async function getSettings(schoolCode, { db = defaultDb } = {}) {
  const [{ rows: [row] }, school] = await Promise.all([
    db.query(q.selectSettings, [schoolCode]),
    render.statementSchool(schoolCode, { db }),
  ]);
  return shapeSettings(row, school);
}

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/** A value equal to its default is stored as the default (NULL), so a later change of default follows. */
function toStored(value, fallback) {
  if (value === undefined || value === null) return null;
  const text = String(value).replace(/\r\n/g, '\n');
  return text.trim() === String(fallback ?? '').trim() ? null : text;
}

/**
 * Saves the school's words. Each of contactEmail, subject, body, footerNote
 * is optional; one left out keeps what is saved.
 */
async function saveSettings({ school: schoolCode, input, actor, db = defaultDb }) {
  const current = await getSettings(schoolCode, { db });
  const next = {
    contactEmail: input.contactEmail !== undefined ? String(input.contactEmail || '').trim().toLowerCase() : current.contactEmail,
    subject: input.subject !== undefined ? String(input.subject ?? '') : current.subject,
    body: input.body !== undefined ? String(input.body ?? '') : current.body,
    footerNote: input.footerNote !== undefined ? String(input.footerNote ?? '') : current.footerNote,
  };
  if (next.contactEmail && !EMAIL_RE.test(next.contactEmail)) throw new StatementError(400, 'Enter a valid contact email');
  const problem = message.templateProblem({ subject: next.subject, body: next.body, footerNote: next.footerNote });
  if (problem) throw new StatementError(400, problem);

  const { rows: [row] } = await db.query(q.upsertSettings, [
    schoolCode,
    toStored(next.contactEmail || null, current.defaults.contactEmail),
    toStored(next.subject, current.defaults.subject),
    toStored(next.body, current.defaults.body),
    next.footerNote.trim() ? next.footerNote.trim() : null,
    actor.actorUserId,
  ]);
  const changed = ['contactEmail', 'subject', 'body', 'footerNote'].filter((k) => next[k] !== current[k]);
  await audit.record({
    ...actor,
    action: 'tuition_statements.settings',
    entityType: 'tuition_statement_settings',
    summary: changed.length ? `Changed the tuition statement ${changed.map(settingLabel).join(', ')}` : 'Saved the tuition statement settings',
    changes: changed.map((k) => ({ key: k, label: settingLabel(k) })),
  });
  const school = await render.statementSchool(schoolCode, { db });
  return shapeSettings(row, school);
}

function settingLabel(key) {
  return { contactEmail: 'contact email', subject: 'subject', body: 'message', footerNote: 'footer note' }[key] || key;
}

async function resetSettings({ school: schoolCode, actor, db = defaultDb }) {
  const { rows: [row] } = await db.query(q.resetSettings, [schoolCode, actor.actorUserId]);
  await audit.record({
    ...actor,
    action: 'tuition_statements.settings_reset',
    entityType: 'tuition_statement_settings',
    summary: 'Reset the tuition statement settings to the defaults',
  });
  const school = await render.statementSchool(schoolCode, { db });
  return shapeSettings(row, school);
}

// ─── What the page starts from ────────────────────────────────────────

function shapeSync(sync, now = Date.now()) {
  const last = sync?.lastSuccessAt ? new Date(sync.lastSuccessAt).getTime() : null;
  return {
    connected: Boolean(sync?.connected),
    status: sync?.status ?? null,
    lastSuccessAt: sync?.lastSuccessAt ?? null,
    pendingSync: Boolean(sync?.pendingSync),
    stale: Boolean(sync?.connected) && (last === null || now - last > STALE_SYNC_MS),
  };
}

const monthOf = (d) => dateStr(d).slice(0, 7);

/**
 * The year's months, its terms as month ranges, the school's words, the last
 * period used and the sync state.
 */
async function setup({ school: schoolCode, year, db = defaultDb }) {
  const months = monthKeys(dateStr(year.start_date), dateStr(year.end_date));
  const [{ rows: termRows }, settings, school, syncState] = await Promise.all([
    db.query(q.selectTerms, [schoolCode, year.school_year_id]),
    getSettings(schoolCode, { db }),
    render.statementSchool(schoolCode, { db }),
    gridData.loadSyncState(schoolCode, db),
  ]);
  const terms = termRows.map((t) => {
    const from = monthOf(t.start_date) < months[0] ? months[0] : monthOf(t.start_date);
    const to = monthOf(t.end_date) > months[months.length - 1] ? months[months.length - 1] : monthOf(t.end_date);
    return { termId: t.term_id, name: t.name, from, to };
  }).filter((t) => t.from <= t.to && months.includes(t.from) && months.includes(t.to));
  const today = todayIn(school.timeZone);
  const sync = syncState.row
    ? shapeSync({ connected: syncState.row.status !== 'disconnected', status: syncState.row.status, lastSuccessAt: syncState.row.last_success_at, pendingSync: Boolean(syncState.job && syncState.job.state !== 'failed') })
    : shapeSync(null);
  const last = settings.lastPeriod && settings.lastPeriod.schoolYearId === year.school_year_id ? settings.lastPeriod : null;
  return {
    year: { schoolYearId: year.school_year_id, label: year.label, months },
    terms,
    today,
    currentMonth: today.slice(0, 7),
    timeZone: school.timeZone,
    schoolName: school.name,
    lastPeriod: last ? { from: last.from, to: last.to, includeEarlier: Boolean(last.includeEarlier) } : null,
    settings,
    sync,
  };
}

// ─── Review ───────────────────────────────────────────────────────────

/** The period checked against the year's months; throws 400 when it doesn't fit. */
function periodFor(year, input) {
  const months = monthKeys(dateStr(year.start_date), dateStr(year.end_date));
  const period = resolvePeriod(input, months);
  if (period.error) throw new StatementError(400, period.error);
  return period;
}

/**
 * Every family's statement for the period, from the grid as it is now.
 * @returns {Promise<{ period, rows, totals, sync, asOf, today, school }>}
 */
async function computeRows({ school: schoolCode, year, period, includeEarlier, db = defaultDb }) {
  const school = await render.statementSchool(schoolCode, { db });
  const today = todayIn(school.timeZone);
  const { grid } = await gridData.loadGridData({ school: schoolCode, year, today, invoicesThrough: today, db });
  const sync = shapeSync(grid.sync);
  const { rows: sent } = await db.query(q.selectSentForPeriod, [schoolCode, year.school_year_id, period.from, period.to]);
  const sentBefore = new Map(sent.map((s) => [s.family_id, new Date(s.sent_at).toISOString()]));
  const asOf = grid.sync.lastSuccessAt || null;
  const built = buildStatementRows(grid, { period, includeEarlier, asOf, today, sentBefore });
  return { period, ...built, sync, asOf, today, school };
}

/** A review row as the list shows it (the snapshot stays on the server). */
const listRow = ({ snapshot, ...row }) => row;

/** The review list, and the period saved as the one to start from next time. */
async function review({ school: schoolCode, year, input, db = defaultDb }) {
  const period = periodFor(year, input);
  const includeEarlier = Boolean(input.includeEarlier);
  const result = await computeRows({ school: schoolCode, year, period, includeEarlier, db });
  try {
    await db.query(q.saveLastPeriod, [schoolCode, JSON.stringify({ schoolYearId: year.school_year_id, from: period.from, to: period.to, includeEarlier })]);
  } catch (err) {
    logger.warn({ err, school: schoolCode }, 'Tuition statements: could not save the last period');
  }
  return {
    period: { from: period.from, to: period.to, label: period.label, short: period.short },
    includeEarlier,
    asOf: result.asOf,
    today: result.today,
    sync: result.sync,
    totals: result.totals,
    rows: result.rows.map(listRow),
  };
}

/** One family's statement now; 404 when the family isn't in the year. */
async function familyStatement({ school: schoolCode, year, input, familyId, db = defaultDb }) {
  const period = periodFor(year, input);
  const result = await computeRows({ school: schoolCode, year, period, includeEarlier: Boolean(input.includeEarlier), db });
  const row = result.rows.find((r) => r.familyId === familyId);
  if (!row) throw new StatementError(404, 'Family not found');
  return { row, snapshot: row.snapshot, school: result.school };
}

/** The words for this preview or send: the ones given, else the school's saved ones. */
async function wordsFor(schoolCode, input, db) {
  const settings = await getSettings(schoolCode, { db });
  const subject = input.subject !== undefined && input.subject !== null ? String(input.subject) : settings.subject;
  const body = input.body !== undefined && input.body !== null ? String(input.body) : settings.body;
  const problem = message.templateProblem({ subject, body });
  if (problem) throw new StatementError(400, problem);
  return { subject, body, contactEmail: settings.contactEmail, footerNote: settings.footerNote || null, settings };
}

async function schoolRow(schoolCode, db = defaultDb) {
  try {
    const { rows } = await db.query(schoolQueries.selectSchoolByCode, [schoolCode]);
    return rows[0] || null;
  } catch (err) {
    logger.warn({ err, school: schoolCode }, 'Tuition statements: school lookup failed');
    return null;
  }
}

function emailFor({ snapshot, recipient, words, schoolInfo, school, schoolCode }) {
  return message.statementEmail({
    snapshot,
    recipient,
    subject: words.subject,
    body: words.body,
    contactEmail: words.contactEmail,
    schoolInfo,
    schoolName: schoolInfo?.name || school.name || getSchoolName(schoolCode),
    timeZone: school.timeZone,
  });
}

/** A family's statement as a PDF or a picture, for the preview and the download. */
async function previewFile({ school: schoolCode, year, input, familyId, format = 'pdf', db = defaultDb }) {
  const { snapshot, school } = await familyStatement({ school: schoolCode, year, input, familyId, db });
  const settings = await getSettings(schoolCode, { db });
  const words = { contactEmail: settings.contactEmail, note: settings.footerNote || null };
  const buffer = format === 'png'
    ? await render.renderStatementPng(snapshot, school, words)
    : await render.renderStatementPdf(snapshot, school, words);
  return { buffer, fileName: render.statementFileName(snapshot) };
}

/** The email a family's first address would get, with the words given. */
async function previewEmail({ school: schoolCode, year, input, familyId, db = defaultDb }) {
  const { snapshot, school, row } = await familyStatement({ school: schoolCode, year, input, familyId, db });
  const words = await wordsFor(schoolCode, input, db);
  const schoolInfo = await schoolRow(schoolCode, db);
  const email = emailFor({ snapshot, recipient: snapshot.recipients[0] || null, words, schoolInfo, school, schoolCode });
  return {
    familyId,
    to: snapshot.recipients.map((r) => r.email),
    subject: email.subject,
    text: email.text,
    html: email.html,
    fileName: render.statementFileName(snapshot),
    hash: row.hash,
  };
}

/**
 * "Send a test to me": the family's statement, emailed now to the person
 * asking and nobody else, subject marked [Test]. Never goes through the
 * outbox and never touches a family's address.
 */
async function sendTest({ school: schoolCode, year, input, familyId, user, actor, db = defaultDb }) {
  const { rows: [me] } = await db.query(q.selectUserEmail, [user.userId, schoolCode]);
  const to = String(me?.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(to)) throw new StatementError(400, 'Your account has no email address to send a test to');
  const { snapshot, school } = await familyStatement({ school: schoolCode, year, input, familyId, db });
  const words = await wordsFor(schoolCode, input, db);
  const schoolInfo = await schoolRow(schoolCode, db);
  const email = emailFor({ snapshot, recipient: snapshot.recipients[0] || null, words, schoolInfo, school, schoolCode });
  const pdf = await render.renderStatementPdf(snapshot, school, { contactEmail: words.contactEmail, note: words.footerNote });
  const sender = schoolSender({ school: schoolCode, schoolInfo, role: 'academics' });
  await sendOrThrow(getResend(), {
    ...sender,
    ...(words.contactEmail ? { replyTo: [words.contactEmail] } : {}),
    to: [to],
    subject: `[Test] ${email.subject}`,
    html: email.html,
    text: email.text,
    attachments: [{ filename: render.statementFileName(snapshot), content: pdf }],
  });
  await audit.record({
    ...actor,
    action: 'tuition_statements.test_send',
    entityType: 'family',
    entityId: familyId,
    summary: `Sent a test tuition statement for ${snapshot.period.label} to themself`,
  });
  return { to };
}

// ─── Send ─────────────────────────────────────────────────────────────

/**
 * Queues the reviewed statements. `families` are [{ familyId, hash }] as the
 * page reviewed them; a row whose numbers, names or addresses changed since
 * answers 409 STALE with those families, and nothing is queued.
 */
async function send({ school: schoolCode, year, input, actor, db = defaultDb }) {
  const period = periodFor(year, input);
  const includeEarlier = Boolean(input.includeEarlier);
  const scope = SCOPES.includes(input.scope) ? input.scope : 'picked';
  const picked = Array.isArray(input.families) ? input.families : [];
  if (picked.length === 0) throw new StatementError(400, 'Choose at least one family');
  const ids = new Set();
  for (const f of picked) {
    if (!f || typeof f.familyId !== 'string' || typeof f.hash !== 'string') throw new StatementError(400, 'Each family needs its id and the hash it was reviewed with');
    if (ids.has(f.familyId)) throw new StatementError(400, 'A family is listed twice');
    ids.add(f.familyId);
  }

  const words = await wordsFor(schoolCode, input, db);
  const result = await computeRows({ school: schoolCode, year, period, includeEarlier, db });
  const byId = new Map(result.rows.map((r) => [r.familyId, r]));

  const unknown = picked.filter((f) => !byId.has(f.familyId));
  if (unknown.length) throw new StatementError(400, 'A family is not in this school year');
  const stale = picked.filter((f) => byId.get(f.familyId).hash !== f.hash);
  if (stale.length) {
    throw new StatementError(409, `${stale.length === 1 ? "One family's statement has" : `${stale.length} families' statements have`} changed since you reviewed them. Check them again before sending.`, {
      code: 'STALE',
      data: { families: stale.map((f) => ({ familyId: f.familyId, name: byId.get(f.familyId).name })) },
    });
  }
  const notSendable = picked.map((f) => byId.get(f.familyId)).filter((r) => !r.sendable);
  if (notSendable.length) {
    throw new StatementError(400, `${notSendable.map((r) => r.name).join(', ')} can't be sent a statement (${notSendable[0].recipients.length ? 'not included' : 'no email address'}).`);
  }
  const rows = picked.map((f) => byId.get(f.familyId));

  const client = await db.connect();
  let runId;
  try {
    await client.query('BEGIN');
    await client.query(q.lockSends, [`tuition_statements:${schoolCode}`]);
    const { rows: pending } = await client.query(q.selectPendingForFamilies, [schoolCode, year.school_year_id, period.from, period.to, rows.map((r) => r.familyId)]);
    if (pending.length) {
      const names = [...new Set(pending.map((p) => byId.get(p.family_id)?.name).filter(Boolean))];
      throw new StatementError(409, `Statements for ${period.label} are still going out to ${names.length === 1 ? names[0] : `${names.length} of these families`}. Wait for them to finish, or cancel them, before sending again.`, {
        code: 'BUSY',
        data: { families: [...new Set(pending.map((p) => p.family_id))] },
      });
    }

    const owingRows = rows.filter((r) => r.status === 'owing');
    const totalOwing = round2(owingRows.reduce((s, r) => s + r.owing, 0));
    const { rows: [run] } = await client.query(q.insertRun, [
      schoolCode, year.school_year_id, period.from, period.to, period.label,
      JSON.stringify({ includeEarlier, scope }),
      words.subject, words.body, words.contactEmail, words.footerNote, result.asOf,
      rows.length, owingRows.length, rows.length - owingRows.length, totalOwing, actor.actorUserId,
    ]);
    runId = run.run_id;
    const { rows: items } = await client.query(q.insertItems, [runId, schoolCode, JSON.stringify(rows.map((r) => ({
      family_id: r.familyId,
      family_name: r.name,
      status: r.status,
      owing: r.owing,
      recipients: r.snapshot.recipients,
      snapshot: r.snapshot,
      hash: r.hash,
    })))]);
    const itemOf = new Map(items.map((i) => [i.family_id, i.item_id]));
    await outbox.enqueue(client, rows.flatMap((r) => r.snapshot.recipients.map((rec) => ({
      kind: KIND,
      school: schoolCode,
      recipientEmail: rec.email,
      subjectType: q.SUBJECT_TYPE,
      subjectId: itemOf.get(r.familyId),
      dedupeKey: itemOf.get(r.familyId),
      priority: BULK_PRIORITY,
      createdBy: actor.actorUserId,
    }))));
    if (input.saveAsDefault) {
      const current = words.settings;
      await client.query(q.upsertSettings, [
        schoolCode,
        current.isDefault.contactEmail ? null : current.contactEmail,
        toStored(words.subject, current.defaults.subject),
        toStored(words.body, current.defaults.body),
        current.footerNote || null,
        actor.actorUserId,
      ]);
    }
    await client.query('COMMIT');
    const addresses = rows.reduce((s, r) => s + r.snapshot.recipients.length, 0);
    await audit.record({
      ...actor,
      action: 'tuition_statements.send',
      entityType: 'tuition_statement_run',
      entityId: runId,
      summary: `Sent ${rows.length} tuition statement${rows.length === 1 ? '' : 's'} for ${period.label} (${addresses} email${addresses === 1 ? '' : 's'})`,
      changes: [
        { key: 'families', label: 'Families', before: null, after: rows.length },
        { key: 'emails', label: 'Emails', before: null, after: addresses },
        { key: 'totalOwing', label: 'Total owing', before: null, after: totalOwing },
      ],
    });
    if (input.saveAsDefault) {
      await audit.record({ ...actor, action: 'tuition_statements.settings', entityType: 'tuition_statement_settings', summary: 'Saved the tuition statement message as the default' });
    }
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  outbox.kick();
  return runDelivery({ school: schoolCode, runId, db });
}

// ─── History ──────────────────────────────────────────────────────────

/** A family's state across its addresses: any queued → pending; any failed → failed; any sent → sent. */
function familyStatus(recipients) {
  const states = new Set(recipients.map((r) => r.status));
  if (states.has('pending')) return 'pending';
  if (states.has('failed')) return 'failed';
  if (states.has('sent')) return 'sent';
  return 'skipped';
}

const shapeRun = (run, counts = null) => ({
  runId: run.run_id,
  from: String(run.from_month).trim(),
  to: String(run.to_month).trim(),
  periodLabel: run.period_label || periodLabel(String(run.from_month).trim(), String(run.to_month).trim()),
  includeEarlier: Boolean(run.options?.includeEarlier),
  scope: run.options?.scope || 'picked',
  asOf: run.as_of,
  familyCount: run.family_count,
  owingCount: run.owing_count,
  paidCount: run.paid_count,
  totalOwing: Number(run.total_owing) || 0,
  createdBy: run.created_by,
  createdByName: run.created_by_name || null,
  createdAt: run.created_at,
  cancelledAt: run.cancelled_at,
  ...(counts ? { counts } : {}),
});

/** Every family of a send with what happened to each of its emails. */
function summarize(rows) {
  const byItem = new Map();
  for (const r of rows) {
    let entry = byItem.get(r.item_id);
    if (!entry) {
      entry = {
        itemId: r.item_id,
        familyId: r.family_id,
        familyName: r.family_name,
        statementStatus: r.statement_status,
        owing: Number(r.owing) || 0,
        recipients: [],
      };
      byItem.set(r.item_id, entry);
    }
    if (!r.id) continue;
    entry.recipients.push({
      outboxId: r.id,
      email: r.recipient_email,
      status: r.status,
      error: r.status === 'failed' ? r.last_error || 'Email failed' : null,
      reason: r.status === 'skipped' ? r.skip_reason : null,
      sentAt: r.status === 'sent' ? r.finished_at : null,
      queuedAt: r.created_at,
    });
  }
  const counts = { pending: 0, sent: 0, failed: 0, skipped: 0 };
  const families = [...byItem.values()].map((f) => {
    // A resend adds rows for the same address; the newest says where it stands.
    const latest = new Map();
    for (const r of f.recipients) latest.set(r.email, r);
    const current = [...latest.values()];
    const status = familyStatus(current);
    counts[status] += 1;
    return {
      ...f,
      status,
      reason: status === 'skipped' ? current.find((r) => r.reason)?.reason || null : null,
      recipients: current,
      history: f.recipients.length > current.length ? f.recipients : undefined,
    };
  });
  return { counts, families };
}

/** A send of this school with each family's emails; 404 when it isn't one. */
async function runDelivery({ school: schoolCode, runId, db = defaultDb }) {
  const { rows: [run] } = await db.query(q.selectRunInSchool, [runId, schoolCode]);
  if (!run) throw new StatementError(404, 'Send not found');
  const { rows } = await db.query(q.selectDelivery, [run.run_id]);
  const { counts, families } = summarize(rows);
  return { ...shapeRun(run, counts), families };
}

/** The year's sends, newest first, with their counts. */
async function recentRuns({ school: schoolCode, year, limit = RECENT_RUNS, db = defaultDb }) {
  const { rows: runs } = await db.query(q.selectRecentRuns, [schoolCode, year.school_year_id, limit]);
  if (runs.length === 0) return [];
  const { rows } = await db.query(q.selectDeliveryForRuns, [runs.map((r) => r.run_id)]);
  const byRun = new Map();
  for (const r of rows) byRun.set(r.run_id, [...(byRun.get(r.run_id) || []), r]);
  return runs.map((run) => {
    const byItem = new Map();
    for (const r of byRun.get(run.run_id) || []) {
      if (!byItem.has(r.item_id)) byItem.set(r.item_id, new Map());
      if (r.recipient_email) byItem.get(r.item_id).set(r.recipient_email, { status: r.status });
    }
    const counts = { pending: 0, sent: 0, failed: 0, skipped: 0 };
    for (const latest of byItem.values()) counts[familyStatus([...latest.values()])] += 1;
    return shapeRun(run, counts);
  });
}

async function itemOf({ school: schoolCode, runId, itemId, db }) {
  const { rows: [item] } = await db.query(q.selectItem, [runId, itemId, schoolCode]);
  if (!item) throw new StatementError(404, 'Statement not found');
  return item;
}

/** The statement as it was sent (its stored snapshot), as a PDF or picture. */
async function sentFile({ school: schoolCode, runId, itemId, format = 'pdf', db = defaultDb }) {
  const item = await itemOf({ school: schoolCode, runId, itemId, db });
  const school = await render.statementSchool(schoolCode, { db });
  const words = { contactEmail: item.contact_email, note: item.footer_note };
  const buffer = format === 'png'
    ? await render.renderStatementPng(item.snapshot, school, words)
    : await render.renderStatementPdf(item.snapshot, school, words);
  return { buffer, fileName: render.statementFileName(item.snapshot) };
}

/**
 * Runs fn(client) in a transaction holding the school's send lock, the one a
 * new send takes, so two clicks or two admins can't queue a family twice.
 */
async function underSendLock(db, schoolCode, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(q.lockSends, [`tuition_statements:${schoolCode}`]);
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Families of the period with a statement still waiting to go, from any send. */
async function pendingFamilies(client, schoolCode, run, familyIds) {
  if (familyIds.length === 0) return new Set();
  const { rows } = await client.query(q.selectPendingForFamilies, [schoolCode, run.school_year_id, run.from_month, run.to_month, familyIds]);
  return new Set(rows.map((r) => r.family_id));
}

/**
 * Failed emails of a send back in the queue. A family whose statement for the
 * period is going out from another send now is left for that one.
 */
async function retryRun({ school: schoolCode, runId, actor, db = defaultDb }) {
  const delivery = await runDelivery({ school: schoolCode, runId, db });
  if (delivery.cancelledAt) throw new StatementError(409, 'This send was cancelled');
  const failedFamilies = delivery.families.filter((f) => f.recipients.some((r) => r.status === 'failed'));
  if (failedFamilies.length === 0) return { retried: 0, delivery };
  const { rows: [run] } = await db.query(q.selectRunInSchool, [runId, schoolCode]);
  if (!run) throw new StatementError(404, 'Send not found');
  const rows = await underSendLock(db, schoolCode, async (client) => {
    const busy = await pendingFamilies(client, schoolCode, run, failedFamilies.map((f) => f.familyId));
    const failed = failedFamilies
      .filter((f) => !busy.has(f.familyId))
      .flatMap((f) => f.recipients.filter((r) => r.status === 'failed').map((r) => r.outboxId));
    if (failed.length === 0) return [];
    // Only rows still failed come back, so a second click requeues nothing.
    return (await client.query(q.requeueFailed, [failed])).rows;
  });
  if (rows.length === 0) return { retried: 0, delivery: await runDelivery({ school: schoolCode, runId, db }) };
  await audit.record({
    ...actor,
    action: 'tuition_statements.retry',
    entityType: 'tuition_statement_run',
    entityId: runId,
    summary: `Retried ${rows.length} failed tuition statement email${rows.length === 1 ? '' : 's'}`,
    changes: [{ key: 'emails', label: 'Emails', before: null, after: rows.length }],
  });
  outbox.kick();
  return { retried: rows.length, delivery: await runDelivery({ school: schoolCode, runId, db }) };
}

/**
 * One family's statement again, the same snapshot, to the family's addresses
 * now (a corrected address gets it; one taken off doesn't).
 */
async function resendItem({ school: schoolCode, runId, itemId, actor, db = defaultDb }) {
  const item = await itemOf({ school: schoolCode, runId, itemId, db });
  const delivery = await runDelivery({ school: schoolCode, runId, db });
  if (delivery.cancelledAt) throw new StatementError(409, 'This send was cancelled');
  const { rows: emails } = await db.query(q.selectFamilyEmails, [item.family_id]);
  const addresses = [...new Set(emails.map((e) => e.email).filter((e) => EMAIL_RE.test(e)))];
  if (addresses.length === 0) throw new StatementError(400, `${item.family_name} has no email address. Add one in the family's contacts first.`);
  const stamp = Date.now();
  await underSendLock(db, schoolCode, async (client) => {
    // Checked under the lock: a second click, or this family's statement for
    // the period going out from another send, would email it twice.
    const busy = await pendingFamilies(client, schoolCode, item, [item.family_id]);
    if (busy.size) throw new StatementError(409, `A statement for ${delivery.periodLabel} is still going out to ${item.family_name}. Wait for it to finish, or cancel it, before resending.`, { code: 'BUSY' });
    await outbox.enqueue(client, addresses.map((email) => ({
      kind: KIND,
      school: schoolCode,
      recipientEmail: email,
      subjectType: q.SUBJECT_TYPE,
      subjectId: itemId,
      dedupeKey: `${itemId}:resend:${stamp}`,
      priority: RESEND_PRIORITY,
      createdBy: actor.actorUserId,
    })));
  });
  await audit.record({
    ...actor,
    action: 'tuition_statements.resend',
    entityType: 'tuition_statement_item',
    entityId: itemId,
    summary: `Resent a tuition statement for ${delivery.periodLabel} (${addresses.length} email${addresses.length === 1 ? '' : 's'})`,
    changes: [{ key: 'emails', label: 'Emails', before: null, after: addresses.length }, { key: 'runId', label: 'Send', before: null, after: runId }],
  });
  outbox.kick();
  return runDelivery({ school: schoolCode, runId, db });
}

/** Stops the emails of a send that haven't gone yet. */
async function cancelRun({ school: schoolCode, runId, actor, db = defaultDb }) {
  const { rows: [run] } = await db.query(q.selectRunInSchool, [runId, schoolCode]);
  if (!run) throw new StatementError(404, 'Send not found');
  const client = await db.connect();
  let cancelled = 0;
  try {
    await client.query('BEGIN');
    await client.query(q.lockSends, [`tuition_statements:${schoolCode}`]);
    const { rows } = await client.query(q.cancelPending, [runId]);
    cancelled = rows.length;
    await client.query(q.markCancelled, [runId, actor.actorUserId]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  await audit.record({
    ...actor,
    action: 'tuition_statements.cancel',
    entityType: 'tuition_statement_run',
    entityId: runId,
    summary: `Cancelled ${cancelled} queued tuition statement email${cancelled === 1 ? '' : 's'}`,
    changes: [{ key: 'emails', label: 'Emails', before: null, after: cancelled }],
  });
  return { cancelled, delivery: await runDelivery({ school: schoolCode, runId, db }) };
}

/** Takes a finished send off the history (its rows stay, flagged). */
async function removeRun({ school: schoolCode, runId, actor, db = defaultDb }) {
  const { rows: [run] } = await db.query(q.selectRunInSchool, [runId, schoolCode]);
  if (!run) throw new StatementError(404, 'Send not found');
  const { rows: [{ pending }] } = await db.query(q.countPending, [runId]);
  if (pending > 0) throw new StatementError(409, 'This send is still going out. Cancel it first, or wait for it to finish.');
  await db.query(q.softDeleteRun, [runId, schoolCode, actor.actorUserId]);
  await audit.record({
    ...actor,
    action: 'tuition_statements.remove',
    entityType: 'tuition_statement_run',
    entityId: runId,
    summary: `Removed a tuition statement send for ${run.period_label} from the history`,
  });
  return { removed: true };
}

// ─── The outbox handler ───────────────────────────────────────────────

// A family's PDF goes to each of its addresses in turn: render it once.
const pdfCache = new Map();
const PDF_TTL_MS = 5 * 60 * 1000;
const PDF_CACHE_MAX = 20;

async function itemPdf(item, school) {
  const hit = pdfCache.get(item.item_id);
  if (hit && Date.now() - hit.at < PDF_TTL_MS) return hit.buffer;
  const buffer = await render.renderStatementPdf(item.snapshot, school, { contactEmail: item.contact_email, note: item.footer_note });
  pdfCache.set(item.item_id, { buffer, at: Date.now() });
  if (pdfCache.size > PDF_CACHE_MAX) pdfCache.delete(pdfCache.keys().next().value);
  return buffer;
}

function clearPdfCache() {
  pdfCache.clear();
}

/** Builds one queued statement email at send time (services/email/outbox.js). */
const tuitionStatementHandler = {
  async build(job) {
    const { rows: [item] } = await defaultDb.query(q.selectItemWithRun, [job.subject_id]);
    if (!item || item.deleted_at) return { skip: SKIP.GONE };
    if (item.cancelled_at) return { skip: SKIP.CANCELLED };
    const address = String(job.recipient_email || '').toLowerCase();
    const { rows: emails } = await defaultDb.query(q.selectFamilyEmails, [item.family_id]);
    const contact = emails.find((e) => e.email === address);
    if (!contact) return { skip: SKIP.NOT_FAMILY };

    const school = await render.statementSchool(item.school);
    const schoolInfo = await schoolRow(item.school);
    const words = { subject: item.subject_template, body: item.body_template, contactEmail: item.contact_email };
    const snapshotName = (item.snapshot.recipients || []).find((r) => r.email === address)?.name;
    const email = emailFor({
      snapshot: item.snapshot,
      recipient: { email: address, name: contact.name || snapshotName || null },
      words,
      schoolInfo,
      school,
      schoolCode: item.school,
    });
    const pdf = await itemPdf(item, school);
    const sender = schoolSender({ school: item.school, schoolInfo, role: 'academics' });
    return {
      message: {
        ...sender,
        ...(item.contact_email ? { replyTo: [item.contact_email] } : {}),
        to: [address],
        subject: email.subject,
        html: email.html,
        text: email.text,
        attachments: [{ filename: render.statementFileName(item.snapshot), content: pdf }],
      },
      sentContent: { subject: email.subject, runId: item.run_id, itemId: item.item_id },
    };
  },
};

module.exports = {
  KIND,
  SKIP,
  StatementError,
  shapeSettings,
  getSettings,
  saveSettings,
  resetSettings,
  setup,
  review,
  familyStatement,
  previewFile,
  previewEmail,
  sendTest,
  send,
  runDelivery,
  recentRuns,
  sentFile,
  retryRun,
  resendItem,
  cancelRun,
  removeRun,
  summarize,
  tuitionStatementHandler,
  clearPdfCache,
};
