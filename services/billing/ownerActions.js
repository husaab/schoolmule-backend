// services/billing/ownerActions.js
//
// What SchoolMule's owner decides about a school's bill in Observe → Schools:
// more trial days, letting a school off, a price of its own, and forgetting its
// customer in Stripe. None of them changes anything in Stripe, so none is allowed
// to contradict a subscription that Stripe goes on charging for.

const db = require('../../config/database');
const standing = require('../schools/standing');
const { trialEnd } = require('../schoolSignup/rules');
const { getSchoolBilling } = require('./billing');
const { billingStateOf, hasLiveSubscription } = require('./state');
const { skipStale } = require('../email/staleEmail');
const { CUSTOM_MIN_CENTS, CUSTOM_MAX_CENTS } = require('./rules');
const { BillingError, badInput } = require('./refusals');
const { isMissing } = require('./stripe');
const { KIND: UNKNOWN_CUSTOMER } = require('./unknownCustomers');

const MAX_TRIAL_DAYS = 90;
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
    if (exempt && row.billing_started_at) throw new BillingError(409, 'BILLING_STARTED', 'Billing has been started for this school. Stop billing it first.');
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

const FORGOTTEN = Object.freeze({
  stripe_customer_id: null, stripe_subscription_id: null, subscription_status: null, subscription_first_paid_at: null, subscription_ended_at: null, billing_first_paid_at: null, billing_paid_to: null,
  current_period_end: null, cancel_at_period_end: false, past_due_since: null, plan: null, billing_interval: null,
  subscription_amount_cents: null, subscription_interval: null, subscription_discount_note: null,
});
const forget = `
  UPDATE schools SET ${Object.entries(FORGOTTEN).map(([column, value]) => `${column} = ${value === null ? 'NULL' : value}`).join(', ')}, stripe_customer_forgotten_at = NOW()
  WHERE school_code::text = $1 AND stripe_customer_id IS NOT DISTINCT FROM $2 AND stripe_subscription_id IS NOT DISTINCT FROM $3`;

/** What Stripe, asked with this server's key, could still charge this school for by this customer. */
async function chargeable(stripe, customer, code) {
  try {
    const live = (await stripe.listSubscriptions(customer)).filter((s) => !['canceled', 'incomplete_expired'].includes(s.status));
    // A customer that carries another name, or none, may have plans that are none of this school's.
    const whose = live.length ? (await stripe.findCustomer(customer))?.metadata?.school : code;
    return whose === code ? live : live.filter((s) => s.metadata?.school === code);
  } catch (err) {
    if (isMissing(err)) return []; // deleted, or made with another key
    throw err;
  }
}

/**
 * Forget a school's customer in Stripe and everything that followed from it, as
 * if it had never been at checkout: for one made with a test key, or in another
 * account, which the key in use doesn't know. Its trial, its price and whether it
 * is let off stay. What it paid under that customer is forgotten too.
 * @returns {Promise<{ before: string|null, after: null }>} the customer it had, or without one its subscription
 */
async function forgetStripeCustomer(code, stripe) {
  if (!stripe) throw new BillingError(503, 'BILLING_NOT_READY', "Stripe isn't set up on this server, so it can't be asked first.");
  const row = await getSchoolBilling(code);
  if (!row) throw new BillingError(404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");
  const { stripe_customer_id: customer, stripe_subscription_id: subscription } = row;
  if (!customer && !subscription) return { before: null, after: null };
  if (customer && (await chargeable(stripe, customer, code)).length) {
    throw new BillingError(409, 'HAS_SUBSCRIPTION', 'Stripe still has a subscription for this school that can be charged. Cancel it in Stripe first.');
  }
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (billingStateOf(row) === 'read_only' && billingStateOf({ ...row, ...FORGOTTEN }) !== 'read_only') await skipStale(client, code);
    // Only what Stripe was asked about: the school may have been at checkout since.
    const { rowCount } = await client.query(forget, [code, customer, subscription]);
    if (!rowCount) throw new BillingError(409, 'CHANGED', 'This school has changed since Stripe was asked. Try again.');
    await client.query('DELETE FROM billing_notices WHERE school = $1 AND kind = $2', [code, UNKNOWN_CUSTOMER]);
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
  standing.refresh(code);
  return { before: customer ?? subscription, after: null };
}

module.exports = { extendTrial, setExempt, setCustomPrice, forgetStripeCustomer };
