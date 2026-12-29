// services/schools/standing.js
//
// What a school may do, for the checks that run often: whether SchoolMule
// suspended it, who made it, and whether the trial limits (services/
// schoolSignup/rules.js) apply. Read from the schools table and kept 30 seconds
// per process; suspending or resuming drops the entry at once.
//
// A read that fails answers "an ordinary active school": the schools that were
// here before sign-up opened must never be stopped by a check made for new ones.

const db = require('../../config/database');
const logger = require('../../logger');
const { isPlatformOwner } = require('../../middleware/requirePlatformOwner');

const TTL_MS = 30_000;
const ORDINARY = Object.freeze({ status: 'active', origin: 'founder', onTrial: false });
const cache = new Map(); // code -> { standing, at }

/**
 * A school (alias `s`) the trial limits apply to: it made itself and has a
 * trial. They still apply after the trial's last day, until someone clears it.
 */
const ON_TRIAL = "(s.origin = 'self_serve' AND s.trial_ends_at IS NOT NULL)";

const selectStanding = `/* school:standing */
  SELECT s.status, s.origin, ${ON_TRIAL} AS on_trial FROM schools s WHERE s.school_code::text = $1`;

/**
 * @param {string} code
 * @returns {Promise<{ status: 'active'|'suspended', origin: 'founder'|'self_serve', onTrial: boolean }>} never rejects
 */
async function standingOf(code) {
  const hit = cache.get(code);
  if (hit && Date.now() - hit.at < TTL_MS) return hit.standing;
  try {
    const { rows: [row] } = await db.query(selectStanding, [code]);
    if (!row) return ORDINARY;
    const standing = { status: row.status, origin: row.origin, onTrial: row.on_trial };
    cache.set(code, { standing, at: Date.now() });
    return standing;
  } catch (err) {
    logger.warn({ err, school: code }, "A school's standing could not be read; treating it as an ordinary one");
    return ORDINARY;
  }
}

/** Forget one school, or all of them. */
function refresh(code) {
  if (code === undefined) cache.clear();
  else cache.delete(code);
}

const SCHOOL_SUSPENDED = Object.freeze({
  status: 403,
  code: 'SCHOOL_SUSPENDED',
  message: "This school's account is paused. Contact SchoolMule to restore it.",
});

/** Is this person kept out because their school is suspended? Never the platform owner. */
const isShutOut = async ({ school, email }) =>
  (await standingOf(school)).status === 'suspended' && !isPlatformOwner(email);

module.exports = { standingOf, refresh, isShutOut, SCHOOL_SUSPENDED, ON_TRIAL, TTL_MS };
