// services/invites/inviteCap.js
//
// How many people a self-made school on a trial may invite in a Toronto day
// (SELF_SERVE_DAILY_INVITES): an invitation is an email to any address someone
// types, in the school's name. The Users page, the guardians a message invites
// and those invited when parent-teacher meetings open count together. Every
// other school is neither limited nor counted.

const db = require('../../config/database');
const { standingOf } = require('../schools/standing');
const { dailyInvites } = require('../schoolSignup/rules');

const INVITES_FULL = Object.freeze({
  status: 'failed',
  code: 'INVITES_FULL',
  message: "You've reached today's limit for invites. You can invite more people tomorrow.",
});

// Counts one invite if there is room for it, in one statement, so several at
// once can't pass the limit together. $1 school, $2 the limit
const takeOne = `
  INSERT INTO school_email_daily (school, day, invites)
  SELECT $1::text, (NOW() AT TIME ZONE 'America/Toronto')::date, 1 WHERE $2::bigint > 0
  ON CONFLICT (school, day) DO UPDATE SET invites = school_email_daily.invites + 1
    WHERE school_email_daily.invites < $2::bigint
  RETURNING invites`;

/**
 * Call just before inviting someone, or sending an invitation again. False: the
 * school has used up today's. One taken for an address that turns out to have an
 * account already is not given back.
 * @param {object} [client] the caller's transaction: if it is undone, so is the count
 */
async function takeInvite(school, client = db) {
  if (!(await standingOf(school)).onTrial) return true;
  const { rows } = await client.query(takeOne, [school, dailyInvites()]);
  return rows.length > 0;
}

module.exports = { takeInvite, INVITES_FULL };
