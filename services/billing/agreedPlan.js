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
const { isMissing, WrongAccountError } = require('./stripe');
const { monthOf, addMonths, anchorOf, centsIn, stretches, fromNow } = require('./agreed');
const cards = require('./cards');

// Stripe takes ten phases from the one going on. Terms with more changes than
// that get the next ones as time goes by, from the daily look.
const MAX_PHASES = 10;

const idOf = (value) => (typeof value === 'string' ? value : value?.id ?? null);
const NOTHING = Object.freeze({ id: null, did: null });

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

/** Every subscription this school's customer ever had for the school, the newest first; none when the customer was deleted. */
async function subscriptionsOf(stripe, row) {
  const customer = row.stripe_customer_id;
  if (!customer) return [];
  try {
    return (await stripe.listSubscriptions(customer, { ended: true })).filter((s) => s.metadata?.school === row.code).sort((a, b) => b.created - a.created);
  } catch (err) {
    if (!isMissing(err)) throw err;
    if (!(await stripe.findCustomer(customer))) throw new WrongAccountError(row.code);
    return [];
  }
}
const isLive = (sub) => !['canceled', 'incomplete', 'incomplete_expired'].includes(sub.status);
/** The ones that can still be charged for. One, unless somebody made another in Stripe. */
const liveOnes = async (stripe, row) => (await subscriptionsOf(stripe, row)).filter(isLive);

/** The months Stripe has an invoice with money on it for, paid or not. */
async function billedMonths(stripe, customer) {
  const invoices = await stripe.listInvoices({ customer });
  return new Set(invoices.filter((i) => i.total > 0 && i.status !== 'void')
    .flatMap((i) => (i.lines?.data ?? []).map((line) => line.period?.start).filter(Boolean).map((start) => monthOf(start * 1000))));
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
 * @returns {Promise<boolean>} whether anything had to be changed
 */
async function keepToTerms(stripe, school, sub, terms) {
  const { price, current_period_start: start, current_period_end: end } = sub.items.data[0];
  const current = monthOf(start * 1000);
  const next = addMonths(current, 1);
  // Not one that `start` made: it isn't billed on our day, so its prices can't be put on it month by month.
  if (end !== anchorOf(next)) throw new Error('A subscription of an agreed plan is not billed on the 1st; it was not made here');

  const wanted = stretches(current, terms, (month) => (month === current ? price.unit_amount : centsIn(terms, month))).slice(0, MAX_PHASES);
  const known = sub.schedule ? await stripe.retrieveSchedule(idOf(sub.schedule)) : null;
  const schedule = known?.status === 'active' ? known : null;
  const has = pricesAhead(sub, schedule);
  const until = wanted.at(-1).until ? anchorOf(wanted.at(-1).until) : Infinity;
  // Two lists of steps are the same when they are at each step of either.
  const steps = [anchorOf(next), ...wanted.map((w) => anchorOf(w.from)), ...(schedule?.phases ?? []).map((p) => p.start_date)].filter((at) => at >= end && at < until);
  const wants = (at) => wanted.filter((w) => anchorOf(w.from) <= at).at(-1).cents;
  if (steps.every((at) => has(at) === wants(at))) return false;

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
  return true;
}

/** The plan, from a card that was just added, in one request: it is there whole or not at all. -> its subscription's id */
async function start(stripe, row, terms, card, now) {
  const customer = row.stripe_customer_id;
  const [first, ...later] = fromNow(terms, now, await billedMonths(stripe, customer)).slice(0, MAX_PHASES);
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
  const { address = null } = await stripe.findCustomer(customer) ?? {};
  const key = createHash('sha256').update(JSON.stringify([params, card.id, address])).digest('hex').slice(0, 32);
  const { subscription } = await stripe.createSchedule(params, `billing-agreed-${row.code}-${key}`);
  return idOf(subscription);
}

/**
 * Make Stripe what the terms say.
 * @param {object} stripe services/billing/stripe.js
 * @param {object} row billing.js's row of a school with an agreed plan
 * @param {() => Promise<void>} stillMine locks.js
 * @param {Date} [now]
 * @returns {Promise<{ id: string|null, did: 'started'|'changed'|null }>} the school's subscription, null while it has none
 * @throws {WrongAccountError} Stripe has never had the school's customer
 */
async function settle(stripe, row, stillMine, now = new Date()) {
  const terms = row.billing_terms;
  if (!row.stripe_customer_id || !terms?.length) return NOTHING;
  const all = await subscriptionsOf(stripe, row);
  const live = all.filter(isLive);
  const plan = live.find((s) => s.id === row.stripe_subscription_id) ?? live.at(-1);
  if (plan) {
    await stillMine();
    return { id: plan.id, did: await keepToTerms(stripe, row.code, plan, terms) ? 'changed' : null };
  }
  const since = Math.max(Math.floor(new Date(row.billing_started_at).getTime() / 1000), ...all.map((s) => s.ended_at ?? 0));
  const card = await cards.newestCard(stripe, row, since);
  if (!card) return NOTHING;
  await stillMine();
  return { id: await start(stripe, row, terms, card, now), did: 'started' };
}

module.exports = { settle, keepToTerms, liveOnes, billedMonths, MAX_PHASES };
