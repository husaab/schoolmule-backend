// services/invites/inviteCap.js
//
// How many people a self-made school on a trial may invite in a Toronto day
// (SELF_SERVE_DAILY_INVITES): an invitation is an email to any address someone
// types, in the school's name. The Users page, the guardians a message invites,
// those invited when parent-teacher meetings open and the staff accounts a list
// import makes count together. Every other school is neither limited nor counted.

const db = require('../../config/database');
const { standingOf } = require('../schools/standing');
const { dailyInvites } = require('../schoolSignup/rules');

const INVITES_FULL = Object.freeze({
  status: 'failed',
  code: 'INVITES_FULL',
  message: "You've reached today's limit for invites. You can invite more people tomorrow.",
});

const TODAY = "(NOW() AT TIME ZONE 'America/Toronto')::date";
// Counts so many if there is room for all of them, in one statement, so several
// at once can't pass the limit together. $1 school, $2 the limit, $3 how many
const takeSome = `
  INSERT INTO school_email_daily (school, day, invites)
  SELECT $1::text, ${TODAY}, $3::int WHERE $3::bigint <= $2::bigint
  ON CONFLICT (school, day) DO UPDATE SET invites = school_email_daily.invites + EXCLUDED.invites
    WHERE school_email_daily.invites + EXCLUDED.invites <= $2::bigint
  RETURNING invites`;

/**
 * Call just before inviting someone, or sending an invitation again. False: the
 * school has used up today's. One taken for an address that turns out to have an
 * account already is not given back.
 * @param {object} [client] the caller's transaction: if it is undone, so is the count
 * @param {number} [count]  how many at once: all of them or none
 */
async function takeInvite(school, client = db, count = 1) {
  if (!(await standingOf(school)).onTrial) return true;
  const { rows } = await client.query(takeSome, [school, dailyInvites(), count]);
  return rows.length > 0;
}

/** How many more a school may invite today, or null when it has no limit. Takes none. */
async function invitesLeft(school, client = db) {
  if (!(await standingOf(school)).onTrial) return null;
  const { rows: [day] } = await client.query(`SELECT invites FROM school_email_daily WHERE school = $1::text AND day = ${TODAY}`, [school]);
  return Math.max(0, dailyInvites() - (day?.invites ?? 0));
}

module.exports = { takeInvite, invitesLeft, INVITES_FULL };
