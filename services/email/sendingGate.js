// services/email/sendingGate.js
//
// Which schools' queued emails wait. The four email queues (email_outbox,
// message_email_jobs, announcement_email_jobs, classroom_email_jobs) ask
// heldSchools before each claim and leave those schools' jobs where they are:
// not failed, not counted as a try, due as before. Two kinds of school wait:
//   suspended        until SchoolMule's owner resumes it
//   over its cap     a self-made school on a trial that sent its emails for the
//                    day (SELF_SERVE_DAILY_EMAIL_CAP), until tomorrow in Toronto
// Each email that goes out is counted with noteSent. Every other school is
// never counted and never waits.
//
// Neither function throws. When the gate can't be read nobody waits, so a
// fault here can't stop the email of the schools that were here before it.

const logger = require('../../logger');
const { dailyEmailCap } = require('../schoolSignup/rules');
const { torontoDay } = require('../schools/defaults');
const { ON_TRIAL } = require('../schools/standing');
const { noticeEmailCap } = require('./capNotice');

const TODAY = "(NOW() AT TIME ZONE 'America/Toronto')::date";

// $1 the cap
const selectHeld = `/* email:held-schools */
  SELECT h.school, h.capped FROM (
    SELECT s.school_code::text AS school, s.status = 'suspended' AS suspended,
           s.status = 'active' AND ${ON_TRIAL} AND COALESCE(d.sent, 0) >= $1::bigint AS capped
    FROM schools s
    LEFT JOIN school_email_daily d ON d.school = s.school_code::text AND d.day = ${TODAY}
  ) h
  WHERE h.suspended OR h.capped`;

// $1 school, $2 emails
const countSent = `/* email:count-sent */
  INSERT INTO school_email_daily (school, day, sent)
  SELECT s.school_code::text, ${TODAY}, $2::int FROM schools s WHERE s.school_code::text = $1 AND ${ON_TRIAL}
  ON CONFLICT (school, day) DO UPDATE SET sent = school_email_daily.sent + EXCLUDED.sent`;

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

/** The schools whose jobs the next claim must skip. Tells the owner, once a day, about each one at its cap. */
async function heldSchools(client) {
  let rows;
  try {
    ({ rows } = await client.query(selectHeld, [dailyEmailCap()]));
  } catch (err) {
    logger.warn({ err }, 'The email gate could not be read; every school sends');
    return [];
  }
  for (const { school, capped } of rows) if (capped) noticeOnce(school);
  return rows.map((r) => r.school);
}

/** An email of this school's went out. */
async function noteSent(client, school, n = 1) {
  try {
    await client.query(countSent, [school, n]);
  } catch (err) {
    logger.warn({ err, school }, 'A sent email was not counted against the daily cap');
  }
}

module.exports = { heldSchools, noteSent, forgetNotices };
