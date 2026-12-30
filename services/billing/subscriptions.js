// services/billing/subscriptions.js
//
// Keeping a school's row in step with its Stripe subscription. syncSubscription
// is the only thing that writes those columns, and it only writes what Stripe
// answers when asked: events arrive late, twice and out of order, so all an
// event is good for is saying which subscription to ask about.
//
// Whose it is: the subscription and its customer both carry the school's code
// (metadata.school), and both must name the same school, whose customer it must
// be. A school has one subscription. When a second one turns up while the first
// can still be charged for, the first is kept and the caller tells the owner:
// the school is paying twice.

const { hasLiveSubscription, COLUMNS } = require('./state');
const { planOf, readLookupKey, INTERVALS } = require('./rules');
const { StripeError } = require('./stripe');
const { isSchoolCode } = require('../schools/schoolCode');

const date = (seconds) => (typeof seconds === 'number' ? new Date(seconds * 1000) : null);

function planOfPrice(price) {
  const { interval, interval_count: count } = price?.recurring ?? {};
  const known = readLookupKey(price?.lookup_key);
  // A lookup key moves to the new price when a plan's price changes; the old
  // price keeps its label (scripts/billing/syncStripePrices.js).
  const label = planOf(price?.metadata?.plan)?.key;
  return { plan: known?.plan ?? label ?? 'custom', billing_interval: INTERVALS.includes(interval) && count === 1 ? interval : null };
}

const STOPPED = new Set(['canceled', 'unpaid', 'paused']);
const OWES = new Set(['past_due', 'unpaid']);
// The invoices that pay for a period, not for a change in the middle of one.
const PERIOD_INVOICES = new Set(['subscription_create', 'subscription_cycle']);

/**
 * When what was paid for ends. While a subscription goes on that is its
 * renewal date. Stripe moves the period on when it sends the renewal's invoice,
 * paid or not, so one that stopped with that invoice unpaid was paid for only
 * to where the period began.
 */
function paidTo(sub, item, row) {
  const end = date(item?.current_period_end);
  if (!STOPPED.has(sub.status) || !end) return end;
  const same = row.stripe_subscription_id === sub.id;
  // Already found unpaid: its periods may go on, what was paid for doesn't.
  const before = same && STOPPED.has(row.subscription_status) && row.current_period_end && new Date(row.current_period_end) < end
    ? new Date(row.current_period_end) : null;
  const invoice = sub.latest_invoice;
  const paid = PERIOD_INVOICES.has(invoice?.billing_reason)
    ? invoice.status === 'paid'
    : !before && !(same && OWES.has(row.subscription_status));
  return paid ? end : before ?? date(item.current_period_start);
}

/** What the schools row keeps of a subscription as Stripe tells it. `row`: the school's as it is. Pure. */
function columnsOf(sub, row) {
  const item = sub.items?.data?.[0];
  return {
    ...planOfPrice(item?.price),
    stripe_customer_id: sub.customer.id,
    stripe_subscription_id: sub.id,
    subscription_status: sub.status,
    current_period_end: paidTo(sub, item, row),
    // The customer portal sets cancel_at, not cancel_at_period_end.
    cancel_at_period_end: Boolean(sub.cancel_at_period_end || sub.cancel_at),
  };
}

const selectSchool = `
  SELECT s.school_code::text AS code, s.stripe_customer_id, ${COLUMNS} FROM schools s WHERE s.school_code::text = $1`;
const selectHolder = `
  SELECT 1 FROM schools WHERE (stripe_customer_id = $2 OR stripe_subscription_id = $3) AND school_code::text <> $1`;
const update = `
  UPDATE schools SET plan = $2, billing_interval = $3, stripe_customer_id = $4,
         past_due_since = CASE WHEN $6::text = 'past_due'
           THEN COALESCE(CASE WHEN stripe_subscription_id = $5 THEN past_due_since END, NOW()) END,
         stripe_subscription_id = $5, subscription_status = $6, current_period_end = $7, cancel_at_period_end = $8
  WHERE school_code::text = $1`;

/** One change at a time to a school's billing, on any server. */
const lockKey = (code) => `billing:${code}`;

/** Does this subscription belong to this school, by everything there is to tell by? */
function belongsTo(sub, row) {
  const { customer } = sub;
  if (sub.metadata?.school !== row.code || !customer?.id) return false;
  if (row.stripe_customer_id && row.stripe_customer_id !== customer.id) return false;
  // A deleted customer has lost its label; that it is the school's is on the row.
  return customer.deleted ? row.stripe_customer_id === customer.id : customer.metadata?.school === row.code;
}

/** A subscription as it is now, or null when Stripe has no such one. */
async function read(stripe, id) {
  try {
    return await stripe.retrieveSubscription(id);
  } catch (err) {
    if (err instanceof StripeError && err.code === 'resource_missing') return null;
    throw err;
  }
}

/**
 * Ask Stripe about a subscription and write down what it says.
 * @param {object} client a database connection; the school is locked until its transaction ends
 * @param {object} stripe services/billing/stripe.js
 * @param {string} id
 * @returns {Promise<{ school: string|null, problem: string|null }>} `problem`, for the owner:
 *   subscription_missing, unknown_school, customer_mismatch   nothing was written
 *   second_subscription   nothing was written: the school has another that is live
 *   not_needed            written, but the school is exempt and is being charged
 *   Throws when Stripe or the database can't be asked.
 */
async function syncSubscription(client, stripe, id) {
  const found = await read(stripe, id);
  if (!found) return { school: null, problem: 'subscription_missing' };
  const code = found.metadata?.school;
  if (!isSchoolCode(code)) return { school: null, problem: 'unknown_school' };

  await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lockKey(code)]);
  const { rows: [row] } = await client.query(selectSchool, [code]);
  if (!row) return { school: null, problem: 'unknown_school' };
  // Asked again now that nobody else is writing: the first answer may be older
  // than what another event has written since.
  const sub = await read(stripe, id);
  if (!sub) return { school: code, problem: 'subscription_missing' };
  if (!belongsTo(sub, row)) return { school: null, problem: 'customer_mismatch' };
  // Its first payment didn't go through. Checkout says so to the person paying.
  if (sub.status === 'incomplete' || sub.status === 'incomplete_expired') return { school: code, problem: null };

  if (row.stripe_subscription_id && row.stripe_subscription_id !== sub.id) {
    if (sub.status === 'canceled') return { school: code, problem: null }; // an older one, or a second one somebody has ended
    if (hasLiveSubscription(row)) {
      const kept = await read(stripe, row.stripe_subscription_id);
      if (kept && kept.status !== 'canceled') return { school: code, problem: 'second_subscription' };
    }
  }
  const { rows: held } = await client.query(selectHolder, [code, sub.customer.id, sub.id]);
  if (held.length) return { school: null, problem: 'customer_mismatch' };

  const c = columnsOf(sub, row);
  await client.query(update, [
    code, c.plan, c.billing_interval, c.stripe_customer_id, c.stripe_subscription_id, c.subscription_status, c.current_period_end, c.cancel_at_period_end,
  ]);
  const exempt = row.origin !== 'self_serve' || row.billing_exempt;
  return { school: code, problem: exempt && sub.status !== 'canceled' ? 'not_needed' : null };
}

module.exports = { syncSubscription, columnsOf, lockKey };
