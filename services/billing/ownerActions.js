// services/billing/ownerActions.js
//
// What SchoolMule's owner decides about a school's bill in Observe → Schools:
// more trial days, letting a school off, and a price of its own. None of them
// touches Stripe, so none is allowed to contradict a subscription that Stripe
// goes on charging for.

const db = require('../../config/database');
const standing = require('../schools/standing');
const { trialEnd } = require('../schoolSignup/rules');
const { getSchoolBilling } = require('./billing');
const { billingStateOf, hasLiveSubscription } = require('./state');
const { skipStale } = require('../email/staleEmail');
const { CUSTOM_MIN_CENTS, CUSTOM_MAX_CENTS } = require('./rules');
const { BillingError } = require('./checkout');

const MAX_TRIAL_DAYS = 90;
const badInput = (message) => new BillingError(400, 'BAD_INPUT', message);
const hasPlan = (message) => new BillingError(409, 'ALREADY_SUBSCRIBED', message);

/** Change one school's row, with nobody else changing it meanwhile. -> what `decide(row)` returned */
async function change(code, column, decide) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const { rows } = await client.query('SELECT 1 FROM schools WHERE school_code::text = $1 FOR NO KEY UPDATE', [code]);
    if (!rows.length) throw new BillingError(404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");
    const row = await getSchoolBilling(code, client);
    const after = decide(row);
    if (billingStateOf(row) === 'read_only' && billingStateOf({ ...row, [column]: after }) !== 'read_only') await skipStale(client, code);
    await client.query(`UPDATE schools SET ${column} = $2 WHERE school_code::text = $1`, [code, after]);
    await client.query('COMMIT');
    standing.refresh(code);
    return { before: row[column], after };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Give a school `days` more, counted from the end of its trial or from today, whichever is later. */
async function extendTrial(code, days, now = new Date()) {
  if (!Number.isInteger(days) || days < 1 || days > MAX_TRIAL_DAYS) throw badInput(`Enter a number of days from 1 to ${MAX_TRIAL_DAYS}.`);
  return change(code, 'trial_ends_at', (row) => {
    if (row.origin !== 'self_serve') throw new BillingError(409, 'BILLING_NOT_NEEDED', 'This school was made by you and has no trial.');
    if (hasLiveSubscription(row)) throw new BillingError(409, 'HAS_SUBSCRIPTION', 'This school has a subscription, so there is no trial to extend. Its first charge, or its next one, can be moved in Stripe.');
    return trialEnd(new Date(Math.max(now, row.trial_ends_at ?? 0)), days);
  });
}

/** Let a school off paying, or not any more. */
async function setExempt(code, exempt) {
  if (typeof exempt !== 'boolean') throw badInput('exempt must be true or false.');
  return change(code, 'billing_exempt', (row) => {
    if (exempt && hasLiveSubscription(row)) throw hasPlan('This school has a subscription. Cancel it in Stripe first, or its card goes on being charged.');
    return exempt;
  });
}

/** Set what a school pays a month, in cents, on a plan of its own; null takes it away. A subscription already running keeps its price. */
async function setCustomPrice(code, monthlyCents) {
  if (monthlyCents !== null && !(Number.isInteger(monthlyCents) && monthlyCents >= CUSTOM_MIN_CENTS && monthlyCents <= CUSTOM_MAX_CENTS)) {
    throw badInput('Enter a monthly price from $1 to $80,000.');
  }
  return change(code, 'custom_monthly_cents', () => monthlyCents);
}

module.exports = { extendTrial, setExempt, setCustomPrice };
