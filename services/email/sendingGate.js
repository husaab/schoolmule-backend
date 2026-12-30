// services/email/sendingGate.js
//
// Which schools' queued emails wait. The four email queues (email_outbox,
// message_email_jobs, announcement_email_jobs, classroom_email_jobs) ask
// heldSchools before each claim and leave those schools' jobs where they are:
// not failed, not counted as a try, due as before. Three kinds of school wait:
//   suspended        until SchoolMule's owner resumes it
//   read-only        it stopped paying (services/billing), until it pays. Its
//                    receipts (services/email/staleEmail.js) still go
//   over its cap     a self-made school on a trial that sent its emails for the
//                    day (SELF_SERVE_DAILY_EMAIL_CAP), until tomorrow in Toronto
// Each email that goes out is counted with noteSent. Every other school is
// never counted and never waits. What waited too long is skipped when the school
// comes back (services/email/staleEmail.js).
//
// Neither of those throws. When the gate can't be read nobody waits, so a fault
// here can't stop the email of the schools that were here before it.
//
// A few emails go straight to the provider while someone waits for the answer
// (a certificate to typed addresses, an announcement preview). There is no
// queue to wait in, so their handlers ask refuseDirect first and send nothing
// when it answers.

const db = require('../../config/database');
const logger = require('../../logger');
const { dailyEmailCap } = require('../schoolSignup/rules');
const { torontoDay } = require('../schools/defaults');
const { standingOf, standingOfRow, SCHOOL_SUSPENDED } = require('../schools/standing');
const { withBillingColumns } = require('../billing/columns');
const { noticeEmailCap } = require('./capNotice');
const { ONE_ADDRESS_RE } = require('../../utils/emailUtils');

const TODAY = "(NOW() AT TIME ZONE 'America/Toronto')::date";

// The schools that may have to wait: the suspended ones, those that made
// themselves, and a founder school that is held to paying. Which of them do is
// standing's to say. $1 the cap
const selectMayWait = ({ state: columns, enforced }) => `/* email:held-schools */
  SELECT s.school_code::text AS school, s.status, COALESCE(d.sent, 0) >= $1::bigint AS full, ${columns}
  FROM schools s
  LEFT JOIN school_email_daily d ON d.school = s.school_code::text AND d.day = ${TODAY}
  WHERE s.status = 'suspended' OR s.origin = 'self_serve' OR ${enforced}`;

// $1 school, $2 emails
const countSent = `/* email:count-sent */
  INSERT INTO school_email_daily (school, day, sent) VALUES ($1::text, ${TODAY}, $2::int)
  ON CONFLICT (school, day) DO UPDATE SET sent = school_email_daily.sent + EXCLUDED.sent`;

// Counts these emails if there is room for all of them, in one statement, so
// several requests at once can't pass the cap together. $1 school, $2 emails, $3 the cap
const takeSome = `/* email:take */
  INSERT INTO school_email_daily (school, day, sent)
  SELECT $1::text, ${TODAY}, $2::int WHERE $2::bigint <= $3::bigint
  ON CONFLICT (school, day) DO UPDATE SET sent = school_email_daily.sent + EXCLUDED.sent
    WHERE school_email_daily.sent + EXCLUDED.sent <= $3::bigint
  RETURNING sent`;

// The schools whose notice this process has tried today. The queues ask before
// every email, so without it a notice refused for the hour would be tried
// before each one. Across processes, owner_notices keeps it to one.
const noticed = { day: null, schools: new Set() };

/** Tell the owner about a school at its cap. Not waited for: other schools' emails are behind the caller. */
function noticeOnce(school) {
  const day = torontoDay(new Date());
  if (noticed.day !== day) {
    noticed.day = day;
    noticed.schools.clear();
  }
  if (noticed.schools.has(school)) return;
  noticed.schools.add(school);
  void noticeEmailCap(school);
}

/** Forget which notices were tried (tests). */
const forgetNotices = () => { noticed.day = null; };

/**
 * The schools whose jobs the next claim must skip: `held` for everything,
 * `readOnly` for everything but receipts. Tells the owner, once a day, about
 * each one at its cap.
 * @returns {Promise<{ held: string[], readOnly: string[] }>}
 */
async function holds(client) {
  try {
    const { rows } = await withBillingColumns((columns) => client.query(selectMayWait(columns), [dailyEmailCap()]));
    const held = [];
    const readOnly = [];
    for (const row of rows) {
      const { status, onTrial, billing } = standingOfRow(row);
      const capped = status === 'active' && onTrial && row.full;
      if (capped) noticeOnce(row.school);
      if (capped || status === 'suspended') held.push(row.school);
      else if (billing === 'read_only') readOnly.push(row.school);
    }
    return { held, readOnly };
  } catch (err) {
    logger.warn({ err }, 'The email gate could not be read; every school sends');
    return { held: [], readOnly: [] };
  }
}

/** The same in one list, for the queues that hold no receipts. */
async function heldSchools(client) {
  const { held, readOnly } = await holds(client);
  return [...held, ...readOnly];
}

/** An email of this school's went out. */
async function noteSent(client, school, n = 1) {
  try {
    if ((await standingOf(school)).onTrial) await client.query(countSent, [school, n]);
  } catch (err) {
    logger.warn({ err, school }, 'A sent email was not counted against the daily cap');
  }
}

/**
 * May this school send `n` emails now, past the queues? Counts them when it may.
 * Always true, and nothing is counted, for a school the trial limits don't apply to.
 */
async function takeEmails(school, n) {
  if (!(await standingOf(school)).onTrial) return true;
  const { rows } = await db.query(takeSome, [school, n, dailyEmailCap()]);
  return rows.length > 0;
}

// Addresses a trial school may type into one request.
const MAX_TYPED = 10;
const isBlank = (entry) => typeof entry === 'string' && entry.trim() === '';
const isOneAddress = (entry) => typeof entry === 'string' && ONE_ADDRESS_RE.test(entry.trim());

const refusal = (status, code, message) => ({ status, body: { status: 'failed', code, message } });

/**
 * Why a request may not send its emails, as { status, body } to answer with, or
 * null: they are counted and may go. Ask before making or sending anything.
 * @param {string} school
 * @param {{ emails: number, typed?: unknown[] }} what how many addresses the emails go
 *   to (to and cc, once for each email), and the entries the person typed, as they
 *   were sent: several addresses in one entry would count as one
 */
async function refuseDirect(school, { emails, typed = [] }) {
  const { status, onTrial } = await standingOf(school);
  if (status === 'suspended') return refusal(SCHOOL_SUSPENDED.status, SCHOOL_SUSPENDED.code, SCHOOL_SUSPENDED.message);
  const entries = typed.filter((entry) => !isBlank(entry));
  if (onTrial && !entries.every(isOneAddress)) return refusal(400, 'BAD_INPUT', 'Enter one email address in each box.');
  if (onTrial && entries.length > MAX_TYPED) return refusal(400, 'TOO_MANY_RECIPIENTS', `Send to at most ${MAX_TYPED} addresses at a time.`);
  if (await takeEmails(school, emails)) return null;
  return refusal(429, 'EMAILS_FULL', "Your school has reached today's email limit. Try again tomorrow.");
}

module.exports = { holds, heldSchools, noteSent, takeEmails, refuseDirect, forgetNotices };
