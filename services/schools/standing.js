// services/schools/standing.js
//
// What a school may do, for the checks that run often: whether SchoolMule
// suspended it, who made it, whether the trial limits (services/schoolSignup/
// rules.js) apply, and where it stands with its bill (services/billing). Read
// from the schools table and kept 30 seconds per process; suspending or
// resuming a school, and any change to its bill, drops the entry at once. The
// row is what is kept: a trial that ends in those seconds has ended.
//
// A read that fails answers what the school was when it was last read, however
// long ago, and "an ordinary active school" when it never was: the schools that
// were here before sign-up opened must never be stopped by a check made for new
// ones. Its bill is then unknown (`billing` null), so nobody is read-only.

const db = require('../../config/database');
const logger = require('../../logger');
const { isPlatformOwnerAccount } = require('../../middleware/requirePlatformOwner');
const { withBillingColumns } = require('../billing/columns');
const { billingStateOf, onTrialLimits } = require('../billing/state');
const { billingOn } = require('../billing/rules');

const TTL_MS = 30_000;
const ORDINARY = Object.freeze({ status: 'active', origin: 'founder', onTrial: false, billing: null });
const cache = new Map(); // code -> { row, at }

const selectStanding = (columns) => `/* school:standing */
  SELECT s.status, ${columns} FROM schools s WHERE s.school_code::text = $1`;

/** @param {object} row a schools row with `status` and billing/columns.js's `state` list */
function standingOfRow(row, { billingKnown = true } = {}) {
  const now = new Date(Date.now());
  return {
    status: row.status, origin: row.origin, onTrial: onTrialLimits(row, now), billing: billingKnown && billingOn() ? billingStateOf(row, now) : null,
  };
}

/**
 * @param {string} code
 * @returns {Promise<{ status: 'active'|'suspended', origin: 'founder'|'self_serve', onTrial: boolean, billing: string|null }>}
 *   never rejects. `billing` is billingStateOf's answer, null while BILLING is off or when it can't be read
 */
async function standingOf(code) {
  const hit = cache.get(code);
  if (hit && Date.now() - hit.at < TTL_MS) return standingOfRow(hit.row);
  try {
    const { rows: [row] } = await withBillingColumns(({ state }) => db.query(selectStanding(state), [code]));
    if (!row) return ORDINARY;
    cache.set(code, { row, at: Date.now() });
    return standingOfRow(row);
  } catch (err) {
    logger.warn({ err, school: code, known: Boolean(hit) }, "A school's standing could not be read; using the last known one, or an ordinary school's");
    return hit ? standingOfRow(hit.row, { billingKnown: false }) : ORDINARY;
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

// Shown to anybody at the school, a parent or a student too, and in the app,
// where no word about plans or paying may stand.
const SCHOOL_READ_ONLY = Object.freeze({
  status: 402,
  code: 'SCHOOL_READ_ONLY',
  message: "SchoolMule is read-only for your school right now, so this wasn't saved.",
});

// To somebody outside who wants in. It says nothing about why.
const SCHOOL_CLOSED = Object.freeze({
  status: 403,
  code: 'SCHOOL_CLOSED',
  message: "This school isn't taking new sign-ups right now. Please contact the school.",
});

/** @param {string} code */
const isSuspended = async (code) => (await standingOf(code)).status === 'suspended';

/** Has the school stopped paying, so that nothing may be changed? Never while BILLING is off. @param {string} code */
const isReadOnly = async (code) => billingOn() && (await standingOf(code)).billing === 'read_only';

/**
 * Why a school takes nobody and nothing new from outside (a sign-up, a form, an
 * order, a payment), as the answer to give; null when it does. It is suspended,
 * or read-only: what came in then nobody at the school could do anything with.
 * @param {string} code
 */
async function closedToPublic(code) {
  if (await isSuspended(code)) return SCHOOL_SUSPENDED;
  return (await isReadOnly(code)) ? SCHOOL_CLOSED : null;
}

/**
 * The platform owner is never kept out of a suspended school. Someone previewing
 * the site as them ("View as") is, and so is another account that holds their
 * address in other capitals. `user` is a session's token or a users row.
 */
const isExempt = async ({ userId, user_id: rowId, email, impersonator }) =>
  !impersonator && isPlatformOwnerAccount({ userId: userId ?? rowId, email });

/** Is this person (a session's token or a users row) kept out because their school is suspended? */
const isShutOut = async (user) => (await isSuspended(user.school)) && !(await isExempt(user));

module.exports = { standingOf, standingOfRow, refresh, isSuspended, isReadOnly, closedToPublic, isExempt, isShutOut, SCHOOL_SUSPENDED, SCHOOL_READ_ONLY, TTL_MS };
