// services/billing/subscriptions.js
//
// Keeping a school's row in step with its Stripe subscription. syncSubscription
// is the only thing that writes those columns, and it only writes what Stripe
// answers when asked: events arrive late, twice and out of order, so all an
// event is good for is saying which subscription to ask about. An answer that
// was slow to come is never written over a newer one: the row must still be the
// one that was read before asking.
//
// Whose it is: the subscription and its customer both carry the school's code
// (metadata.school), and both must name the same school, whose customer it must
// be. A school has one subscription. When a second one turns up while the first
// can still be charged for, the first is kept and the caller tells the owner:
// the school is paying twice.

const db = require('../../config/database');
const { WITH } = require('./columns');
const { skipStale } = require('../email/staleEmail');
const { billingStateOf, hasLiveSubscription } = require('./state');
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

// Collection paused by hand in Stripe leaves a subscription `active` for good, collecting nothing.
const statusOf = (sub) => (sub.status === 'active' && sub.pause_collection ? 'paused' : sub.status);

/**
 * When what was paid for ends. While a subscription goes on that is its
 * renewal date. Stripe moves the period on when it sends the renewal's invoice,
 * paid or not, so one that stopped with that invoice unpaid was paid for only
 * to where the period began. One cancelled at once ends at once, whatever was
 * paid: the money may have been given back, and Stripe doesn't say so here.
 */
function paidTo(sub, item, row) {
  const end = date(item?.current_period_end);
  if (!STOPPED.has(statusOf(sub)) || !end) return end;
  const same = row.stripe_subscription_id === sub.id;
  // Already found unpaid: its periods may go on, what was paid for doesn't.
  const before = same && STOPPED.has(row.subscription_status) && row.current_period_end && new Date(row.current_period_end) < end
    ? new Date(row.current_period_end) : null;
  const invoice = sub.latest_invoice;
  const paid = PERIOD_INVOICES.has(invoice?.billing_reason)
    ? invoice.status === 'paid'
    : !before && !(same && OWES.has(row.subscription_status));
  const to = paid ? end : before ?? date(item.current_period_start);
  const ended = sub.status === 'canceled' ? date(sub.ended_at) : null;
  return ended && ended < to ? ended : to;
}

/**
 * Has it ever been paid for? A free trial begins with an invoice of $0, and
 * when it ends the subscription is `active` for about an hour before the card
 * is tried, so neither says so: a paid invoice for a period after the trial does.
 */
function hasBeenPaid(sub) {
  const { status, billing_reason: reason } = sub.latest_invoice ?? {};
  if (sub.status === 'trialing') return false;
  if (PERIOD_INVOICES.has(reason)) return status === 'paid' && !(sub.trial_end && reason === 'subscription_create');
  // The last invoice was for a change: it can only go on because the ones before were paid.
  return sub.status === 'active' && Boolean(reason);
}

const dollars = (cents) => `$${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`;
const months = (n) => (n === 1 ? '1 month' : `${n} months`);

/** A coupon in words, from its own fields: "20% off", "$20 off the first payment". */
function couponNote(coupon) {
  const off = coupon?.percent_off ? `${coupon.percent_off}% off` : coupon?.amount_off ? `${dollars(coupon.amount_off)} off` : null;
  if (!off) return coupon?.name || null; // worked out by a script of its own: only its name says anything
  if (coupon.duration === 'once') return `${off} the first payment`;
  return coupon.duration === 'repeating' && coupon.duration_in_months ? `${off} for ${months(coupon.duration_in_months)}` : off;
}

/**
 * What the school is charged each time, before tax and before any discount, as
 * Stripe has it: our own prices may have changed since. No amount when Stripe
 * gives none in whole cents, or its lines aren't charged together.
 */
function chargedOf(sub, now) {
  const items = sub.items?.data ?? [];
  const cycles = new Set(items.map(({ price }) => {
    const { interval, interval_count: count = 1 } = price?.recurring ?? {};
    return interval && count !== 1 ? `${count} ${interval}s` : interval ?? null;
  }));
  const together = cycles.size === 1;
  const inCents = together && items.every(({ price }) => Number.isInteger(price?.unit_amount));
  const notes = (sub.discounts ?? [])
    .filter((d) => !d?.end || date(d.end) > now)
    .map((d) => couponNote(d?.source?.coupon)).filter(Boolean);
  return {
    subscription_amount_cents: inCents ? items.reduce((sum, { price, quantity = 1 }) => sum + price.unit_amount * quantity, 0) : null,
    subscription_interval: together ? [...cycles][0] : null,
    subscription_discount_note: notes.join(', ') || null,
  };
}

/**
 * What the schools row keeps of a subscription as Stripe tells it, and whether
 * it has been `paid` for. `row`: the school's as it is. Pure.
 */
function columnsOf(sub, row, now = new Date()) {
  const item = sub.items?.data?.[0];
  // The customer portal sets cancel_at, not cancel_at_period_end. A date further
  // off than this period says nothing yet: it renews first.
  const stopsNow = sub.cancel_at_period_end || (sub.cancel_at && item && sub.cancel_at <= item.current_period_end);
  return {
    ...planOfPrice(item?.price),
    stripe_customer_id: sub.customer.id,
    stripe_subscription_id: sub.id,
    subscription_status: statusOf(sub),
    current_period_end: paidTo(sub, item, row),
    cancel_at_period_end: Boolean(stopsNow),
    ...chargedOf(sub, now),
    paid: hasBeenPaid(sub),
  };
}

// `version` is another one after any change to the row.
const selectSchool = (where) => `
  SELECT s.school_code::text AS code, s.xmin::text AS version, s.stripe_customer_id, ${WITH.state} FROM schools s WHERE ${where}`;
const byCode = selectSchool('s.school_code::text = $1');
const bySubscription = selectSchool('s.stripe_subscription_id = $1');
const selectHolder = `
  SELECT 1 FROM schools WHERE (stripe_customer_id = $2 OR stripe_subscription_id = $3) AND school_code::text <> $1`;
const update = `
  UPDATE schools SET plan = $2, billing_interval = $3, stripe_customer_id = $4,
         past_due_since = CASE WHEN $6::text = 'past_due'
           THEN COALESCE(CASE WHEN stripe_subscription_id = $5 THEN past_due_since END, NOW()) END,
         subscription_first_paid_at = COALESCE(
           CASE WHEN stripe_subscription_id = $5 THEN subscription_first_paid_at END, CASE WHEN $12::boolean THEN NOW() END),
         stripe_subscription_id = $5, subscription_status = $6, current_period_end = $7, cancel_at_period_end = $8,
         subscription_amount_cents = $9, subscription_interval = $10, subscription_discount_note = $11
  WHERE school_code::text = $1`;
// Whatever it was paid to, or was to be charged: over now.
const updateGone = `
  UPDATE schools SET subscription_status = 'canceled', current_period_end = NOW(), cancel_at_period_end = FALSE, past_due_since = NULL
  WHERE school_code::text = $1`;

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
 * Everything there is to ask before writing: the school as it was, and then
 * what Stripe says. In that order: an answer is only as new as the row it is
 * read after. Holds no database connection while Stripe is asked.
 * @returns {{ sub: object|null, row: object|null, kept: object|null }} `kept`: the subscription the school
 *   has, when this is another one and that may still be charged for
 */
async function look(stripe, id) {
  const { rows: [known] } = await db.query(bySubscription, [id]);
  let row = known ?? null;
  let sub = await read(stripe, id);
  const code = sub?.metadata?.school;
  if (sub && row?.code !== code) {
    row = isSchoolCode(code) ? (await db.query(byCode, [code])).rows[0] ?? null : null;
    if (row) sub = await read(stripe, id);
  }
  const other = row?.stripe_subscription_id;
  const kept = sub && row && other !== sub.id && hasLiveSubscription(row) ? await read(stripe, other) : null;
  return { sub, row, kept };
}

const CHANGED = Symbol('the row changed since Stripe was asked');

/** Write down what `look` found. In a transaction; CHANGED when somebody wrote to the school since. */
async function write(client, id, { sub, row, kept }) {
  if (!row) return { school: null, problem: sub ? 'unknown_school' : 'subscription_missing' };
  const { rows: [now] } = await client.query(`${byCode} FOR NO KEY UPDATE`, [row.code]);
  if (now?.version !== row.version) return CHANGED;
  const { code } = row;

  if (!sub) {
    if (row.stripe_subscription_id !== id || row.subscription_status === 'canceled') return { school: code, problem: 'subscription_missing' };
    await client.query(updateGone, [code]);
    return { school: code, problem: 'subscription_gone' };
  }
  if (!belongsTo(sub, row)) return { school: null, problem: 'customer_mismatch' };
  // Its first payment didn't go through. Checkout says so to the person paying.
  if (sub.status === 'incomplete' || sub.status === 'incomplete_expired') return { school: code, problem: null };
  if (row.stripe_subscription_id && row.stripe_subscription_id !== sub.id) {
    if (sub.status === 'canceled') return { school: code, problem: null }; // an older one, or a second one somebody has ended
    if (kept && kept.status !== 'canceled') return { school: code, problem: 'second_subscription' };
  }
  const { rows: held } = await client.query(selectHolder, [code, sub.customer.id, sub.id]);
  if (held.length) return { school: null, problem: 'customer_mismatch' };

  const c = columnsOf(sub, row);
  const sameSub = row.stripe_subscription_id === sub.id;
  const after = { ...row, ...c, subscription_first_paid_at: (sameSub && row.subscription_first_paid_at) || (c.paid ? new Date() : null) };
  if (billingStateOf(row) === 'read_only' && billingStateOf(after) !== 'read_only') await skipStale(client, code);
  await client.query(update, [
    code, c.plan, c.billing_interval, c.stripe_customer_id, c.stripe_subscription_id, c.subscription_status, c.current_period_end, c.cancel_at_period_end,
    c.subscription_amount_cents, c.subscription_interval, c.subscription_discount_note, c.paid,
  ]);
  const exempt = row.origin !== 'self_serve' || row.billing_exempt;
  return { school: code, problem: exempt && sub.status !== 'canceled' ? 'not_needed' : null };
}

const TRIES = 5;

/**
 * Ask Stripe about a subscription and write down what it says.
 * @param {object} stripe services/billing/stripe.js
 * @param {string} id
 * @param {(work: (client) => Promise<T>) => Promise<T>} inTransaction runs the write, and nothing else:
 *   Stripe has answered by then
 * @returns {Promise<{ school: string|null, problem: string|null }>} `problem`, for the owner:
 *   subscription_missing      nothing was written: Stripe has no such subscription, and no school here had it
 *   subscription_gone         Stripe no longer has the school's subscription; it is written down as ended
 *   unknown_school, customer_mismatch   nothing was written
 *   second_subscription       nothing was written: the school has another that is live
 *   not_needed                written, but the school is exempt and is being charged
 *   Throws when Stripe or the database can't be asked.
 */
async function syncSubscription(stripe, id, inTransaction) {
  for (let i = 0; i < TRIES; i += 1) {
    const found = await look(stripe, id);
    // Written by somebody else meanwhile, who may have had a newer answer: asked again.
    const result = await inTransaction(async (client) => write(client, id, found));
    if (result !== CHANGED) return result;
  }
  throw new Error('The school kept changing while Stripe was asked about its subscription');
}

module.exports = { syncSubscription, columnsOf, CHANGED };
