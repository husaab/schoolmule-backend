// services/billing/agreedPlan.js
//
// An agreed plan (agreed.js) in Stripe: a Subscription Schedule, which is a
// subscription together with every price it will have and from when. Stripe
// changes the price by itself on the day, so what is charged follows the terms
// though nothing of ours runs that day; a month that isn't billed is a price of
// $0, for which Stripe takes nothing and sends nothing. (Pausing collection
// instead would need somebody to end the pause and change the price on time.)
// https://docs.stripe.com/billing/subscriptions/subscription-schedules
//
// The terms in our table are what counts. `settle` makes Stripe the same: it is
// asked when a card was added, by the daily look, and by Refresh, and does
// nothing when all is well. A plan starts only with a card typed in since billing
// started and since the last plan ended, and only when Stripe has none: one at a
// time for a school, under its lock (the caller's).

const { createHash } = require('crypto');
const { productId, billingTax, CURRENCY } = require('./rules');
const { StripeError, isMissing, WrongAccountError } = require('./stripe');
const { monthOf, addMonths, anchorOf, centsIn, stretches, fromNow } = require('./agreed');
const cards = require('./cards');

// Stripe takes ten phases from the one going on. Terms with more changes than
// that get the next ones as time goes by, from the daily look.
const MAX_PHASES = 10;

const idOf = (value) => (typeof value === 'string' ? value : value?.id ?? null);
const NOTHING = Object.freeze({ id: null, did: null, problem: null });

/** Somebody deleted the school's customer in Stripe, and with it its card and its plan. */
class CustomerDeletedError extends Error {
  constructor() { super("The school's customer was deleted in Stripe"); this.name = 'CustomerDeletedError'; }
}

// The school's code is on each phase: Stripe puts it on the subscription.
const phaseOf = (school, { cents, until }, more = {}) => ({
  items: [{
    quantity: 1,
    price_data: { currency: CURRENCY, unit_amount: cents, recurring: { interval: 'month' }, product: productId('custom'), tax_behavior: 'exclusive' },
  }],
  // After the last one the subscription goes on at that price.
  ...(until ? { end_date: anchorOf(until) } : { duration: { interval: 'month', interval_count: 1 } }),
  proration_behavior: 'none',
  metadata: { school },
  ...more,
});

/** Every subscription this school's customer ever had for the school, the newest first. @throws {CustomerDeletedError} */
async function subscriptionsOf(stripe, row) {
  const customer = row.stripe_customer_id;
  if (!customer) return [];
  try {
    return (await stripe.listSubscriptions(customer, { ended: true })).filter((s) => s.metadata?.school === row.code).sort((a, b) => b.created - a.created);
  } catch (err) {
    if (!isMissing(err)) throw err;
    const known = await stripe.findCustomer(customer);
    if (!known) throw new WrongAccountError(row.code);
    if (known.deleted) throw new CustomerDeletedError();
    throw err;
  }
}
const isLive = (sub) => !['canceled', 'incomplete', 'incomplete_expired'].includes(sub.status);
/** The ones that can still be charged for. One, unless somebody made another in Stripe; none when the customer was deleted. */
async function liveOnes(stripe, row) {
  try {
    return (await subscriptionsOf(stripe, row)).filter(isLive);
  } catch (err) {
    if (err instanceof CustomerDeletedError) return [];
    throw err;
  }
}

/** The months Stripe has an invoice with money on it for, paid or not. */
async function billedMonths(stripe, customer) {
  const invoices = await stripe.listInvoices({ customer });
  return new Set(invoices.filter((i) => i.total > 0 && i.status !== 'void')
    .flatMap((i) => (i.lines?.data ?? []).map((line) => line.period?.start).filter(Boolean).map((start) => monthOf(start * 1000))));
}

/**
 * What somebody did to the plan in Stripe that the terms don't say: more than one
 * of it, something beside it, or a discount. `ahead`: its phases from now on.
 * @returns {'plan_changed_by_hand'|'discount_by_hand'|null}
 */
function byHand(sub, ahead) {
  const plain = (items) => items.length === 1 && (items[0].quantity ?? 1) === 1;
  if (!plain(sub.items.data) || !ahead.every((p) => plain(p.items))) return 'plan_changed_by_hand';
  return sub.discounts?.length || ahead.some((p) => p.discounts?.length) ? 'discount_by_hand' : null;
}

/** What Stripe charges for the month that starts at a second, as things stand there. */
function pricesAhead(sub, schedule) {
  const phases = schedule?.phases ?? [];
  const price = (phase) => phase.items?.[0]?.price?.unit_amount;
  return (at) => (phases.length ? price(phases.find((p) => at >= p.start_date && at < p.end_date) ?? phases.at(-1)) : sub.items.data[0].price.unit_amount);
}

/**
 * Make the prices Stripe has for the months ahead those of the terms. The month
 * that is going on keeps the price it was billed at.
 * @returns {Promise<{ changed: boolean, problem: string|null }>} whether anything had to be changed, and what the
 *   owner has to hear of (emails.js PROBLEMS): `plan_by_hand` is a subscription these prices can't be put on, and
 *   nothing was done to it; a discount is left, for he may have meant it
 */
async function keepToTerms(stripe, school, sub, terms) {
  const { price, current_period_start: start, current_period_end: end } = sub.items.data[0];
  const current = monthOf(start * 1000);
  const next = addMonths(current, 1);
  // Not one that `start` made: it isn't billed on our day, so prices can't be put on it month by month.
  if (end !== anchorOf(next)) return { changed: false, problem: 'plan_by_hand' };

  const wanted = stretches(current, terms, (month) => (month === current ? price.unit_amount : centsIn(terms, month))).slice(0, MAX_PHASES);
  const known = sub.schedule ? await stripe.retrieveSchedule(idOf(sub.schedule)) : null;
  const schedule = known?.status === 'active' ? known : null;
  const has = pricesAhead(sub, schedule);
  const until = wanted.at(-1).until ? anchorOf(wanted.at(-1).until) : Infinity;
  // Two lists of steps are the same when they are at each step of either.
  const steps = [anchorOf(next), ...wanted.map((w) => anchorOf(w.from)), ...(schedule?.phases ?? []).map((p) => p.start_date)].filter((at) => at >= end && at < until);
  const wants = (at) => wanted.filter((w) => anchorOf(w.from) <= at).at(-1).cents;
  const problem = byHand(sub, (schedule?.phases ?? []).filter((p) => p.end_date > start));
  if (problem !== 'plan_changed_by_hand' && steps.every((at) => has(at) === wants(at))) return { changed: false, problem };

  // After its last step a schedule lets go of its subscription; a new one takes it up.
  const holder = schedule ?? await stripe.scheduleOf(sub.id);
  const now = holder.phases.find((p) => p.start_date === holder.current_phase?.start_date) ?? holder.phases.at(-1);
  const [first, ...later] = wanted;
  await stripe.updateSchedule(holder.id, {
    end_behavior: 'release',
    proration_behavior: 'none',
    phases: [
      { items: [{ quantity: 1, price: price.id }], start_date: now.start_date, end_date: first.until ? anchorOf(first.until) : end, proration_behavior: 'none', metadata: { school } },
      ...later.map((stretch) => phaseOf(school, stretch)),
    ],
  });
  return { changed: true, problem };
}

/** The plan, from a card that was just added, in one request: it is there whole or not at all. -> its subscription's id */
async function start(stripe, row, terms, card) {
  const billed = await billedMonths(stripe, row.stripe_customer_id);
  const { address = null } = await stripe.findCustomer(row.stripe_customer_id) ?? {};
  for (let last = false; ; last = true) {
    // Now, and not when Stripe was first asked: on a 1st, the hour at which the month is billed may have come since.
    const stretches = fromNow(terms, new Date(), billed).slice(0, MAX_PHASES);
    try {
      return await create(stripe, row, stretches, card, address);
    } catch (err) {
      // Or while this was on its way. Stripe takes no plan whose first stretch is over: that month would be free.
      const over = stretches[0].until && anchorOf(stretches[0].until) * 1000 <= Date.now();
      if (last || !over || !(err instanceof StripeError && err.status === 400)) throw err;
    }
  }
}

async function create(stripe, row, [first, ...later], card, address) {
  const customer = row.stripe_customer_id;
  const params = {
    customer,
    start_date: anchorOf(first.from), // the 1st of this month: that is the day of every month's bill
    end_behavior: 'release',
    metadata: { school: row.code },
    default_settings: { default_payment_method: card.id, automatic_tax: billingTax() ? { enabled: true } : undefined },
    phases: [
      // Begun in the past, a month is charged only this way: once, whole, and with its own dates on the invoice.
      phaseOf(row.code, first, first.cents ? { proration_behavior: 'create_prorations' } : {}),
      ...later.map((stretch) => phaseOf(row.code, stretch)),
    ],
  };
  // Asked again after a lost answer, Stripe answers the same. With an address put right since, it is another question.
  const key = createHash('sha256').update(JSON.stringify([params, card.id, address])).digest('hex').slice(0, 32);
  const { subscription } = await stripe.createSchedule(params, `billing-agreed-${row.code}-${key}`);
  return idOf(subscription);
}

/**
 * Make Stripe what the terms say.
 * @param {object} stripe services/billing/stripe.js
 * @param {object} row billing.js's row of a school with an agreed plan
 * @param {() => Promise<void>} stillMine locks.js
 * @returns {Promise<{ id: string|null, did: 'started'|'changed'|null, problem: string|null }>} the school's
 *   subscription, null while it has none, and what the owner has to hear of
 * @throws {WrongAccountError} Stripe has never had the school's customer
 */
async function settle(stripe, row, stillMine) {
  const terms = row.billing_terms;
  if (!row.stripe_customer_id || !terms?.length) return NOTHING;
  let all;
  try {
    all = await subscriptionsOf(stripe, row);
  } catch (err) {
    // No other customer is made for it by itself: a month the school has paid for could be charged again.
    if (err instanceof CustomerDeletedError) return { ...NOTHING, problem: 'customer_deleted' };
    throw err;
  }
  const live = all.filter(isLive);
  const plan = live.find((s) => s.id === row.stripe_subscription_id) ?? live.at(-1);
  if (plan) {
    await stillMine();
    const { changed, problem } = await keepToTerms(stripe, row.code, plan, terms);
    return { id: plan.id, did: changed ? 'changed' : null, problem };
  }
  const since = Math.max(Math.floor(new Date(row.billing_started_at).getTime() / 1000), ...all.map((s) => s.ended_at ?? 0));
  const card = await cards.newestCard(stripe, row, since);
  if (!card) return NOTHING;
  await stillMine();
  return { id: await start(stripe, row, terms, card), did: 'started', problem: null };
}

module.exports = { settle, keepToTerms, liveOnes, billedMonths, MAX_PHASES };
