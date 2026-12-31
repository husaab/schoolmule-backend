// services/billing/checkout.js
//
// Paying for a plan: Stripe's own payment form (Checkout), shown inside our page.
// The card is typed into Stripe's frame and never reaches SchoolMule. That the
// form is done means nothing by itself: only what Stripe says about the
// subscription counts. What comes after, with a plan, is manage.js.
//
// A school must not end up with two subscriptions, so before a payment page is
// opened Stripe is asked whether there is one already (its event may be on its
// way), and a school has one page open at a time: a second press gets the same
// page, and choosing something else closes the first. One request at a time does
// this for a school (locks.js). If two are paid all the same, subscriptions.js
// notices.

const { createHash } = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { siteUrl } = require('../../utils/siteQr');
const { getSchoolBilling } = require('./billing');
const { billingOf, hasLiveSubscription, isAgreed } = require('./state');
const { planOf, priceCents, lookupKey, productId, billingTax, INTERVALS, CURRENCY, BILLING_PAGE_PATH } = require('./rules');
const { StripeError, isMissing, isNotSetUp, publishableKey } = require('./stripe');
const { lookAt, reportWrongAccount, reportProblem } = require('./events');
const { inOurPage, labelFor } = require('./cards');
const { withSchoolLock } = require('./locks');
const { refuse } = require('./refusals');

const PAGE_MINUTES = 60;
// Stripe takes the end of a free trial only when it is this far off
// (subscription_data.trial_end). The minutes are for the request to get there.
const MIN_TRIAL_MS = 48 * 3_600_000 + 5 * 60_000;
// How long Stripe gives a first payment that is still going through.
const PENDING_SECONDS = 23 * 3_600;
const billingPage = () => `${siteUrl()}${BILLING_PAGE_PATH}`;

const busy = () => refuse('CHECKOUT_BUSY');

/** The line to pay for. The price shown on our page is the one that is charged, or nothing is. */
async function lineItem(stripe, { plan, interval, cents }) {
  if (plan === 'custom') {
    return {
      quantity: 1,
      price_data: { currency: CURRENCY, unit_amount: cents, recurring: { interval }, product: productId(plan), tax_behavior: 'exclusive' },
    };
  }
  const price = await stripe.findPrice(lookupKey(plan, interval));
  const right = price && price.unit_amount === cents && price.currency === CURRENCY
    && price.recurring?.interval === interval && price.recurring?.interval_count === 1;
  if (!right) {
    logger.error({ lookupKey: lookupKey(plan, interval), found: Boolean(price) }, "Billing: Stripe's price is missing or isn't ours; run scripts/billing/syncStripePrices.js");
    throw refuse('BILLING_NOT_READY');
  }
  return { quantity: 1, price: price.id };
}

const setCustomer = `
  UPDATE schools SET stripe_customer_id = $2
  WHERE school_code::text = $1 AND stripe_customer_id IS NOT DISTINCT FROM $3::text RETURNING stripe_customer_id`;

/**
 * Make the school's customer. The key makes a retry after a lost answer find the
 * same one, not make another. For a day, though, Stripe gives that answer also when
 * the customer was deleted since: so the key is another one after the owner made us
 * forget the last, and what was made is looked at before it goes on the row.
 */
async function makeCustomer(stripe, school, email, stillMine) {
  const before = school.stripe_customer_id;
  const who = createHash('sha256').update(JSON.stringify([school.name, email, before, school.stripe_customer_forgotten_at])).digest('hex').slice(0, 32);
  const make = async (key) => { await stillMine(); return (await stripe.createCustomer({ name: school.name, email, school: school.code }, key)).id; };
  let id = await make(`billing-customer-${school.code}-${who}`);
  const made = await stripe.findCustomer(id);
  if (!made || made.deleted) id = await make(undefined); // with a key of its own, never used before
  const { rows } = await db.query(setCustomer, [school.code, id, before]);
  if (!rows.length) throw busy();
  return id;
}

/**
 * When the card is charged first, in Stripe's seconds: when the school's free
 * trial ends, or null for at once (the trial is over, or about to be).
 */
function firstCharge(school, now = new Date()) {
  const { state, trialEndsAt } = billingOf(school, now);
  return state === 'trial' && trialEndsAt - now >= MIN_TRIAL_MS ? Math.floor(trialEndsAt / 1000) : null;
}

/** What makes two payment pages the same one. */
const labelOf = ({ plan, interval, cents, trialEnd }) => ({
  plan, interval, cents: String(cents), first_charge: trialEnd ? String(trialEnd) : 'now', tax: billingTax() ? 'on' : 'off',
});
const wanted = (session, choice) => Object.entries(labelOf(choice)).every(([key, value]) => session.metadata?.[key] === value);

/** The open page for the same thing, with time left to pay on it. */
const samePage = (pages, choice) => pages.find((session) => session.mode === 'subscription' && session.client_secret && wanted(session, choice) && session.expires_at * 1000 > Date.now() + 10 * 60_000) ?? null;

/** The one page the school may pay on: `page`, when there is one for the same thing, or a new one. The others of `pages` are closed. */
async function paymentPage(stripe, school, customer, choice, { item, pages, page, stillMine }) {
  for (const session of pages) {
    if (session === page || session.mode !== 'subscription') continue;
    try {
      await stripe.expireCheckoutSession(session.id);
    } catch (err) {
      // It can't be closed because it was just paid on.
      if (err instanceof StripeError && err.status === 400) throw busy();
      throw err;
    }
  }
  if (page) return page.client_secret;

  await stillMine();
  const params = {
    mode: 'subscription',
    customer,
    client_reference_id: school.code,
    metadata: { school: school.code, ...labelOf(choice) },
    line_items: [item],
    allow_promotion_codes: true,
    // A card is always asked for (payment_method_collection), also when nothing is charged today.
    subscription_data: { metadata: { school: school.code }, description: `${planOf(choice.plan).name} plan`, trial_end: choice.trialEnd },
    // Tax goes by the address the school types there.
    ...(billingTax() ? { automatic_tax: { enabled: true }, customer_update: { address: 'auto' }, billing_address_collection: 'required' } : {}),
    ...inOurPage(`${billingPage()}?done=1`),
    expires_at: Math.floor(Date.now() / 1000) + PAGE_MINUTES * 60,
  };
  try {
    return (await stripe.createCheckoutSession(params)).client_secret;
  } catch (err) {
    if (isNotSetUp(err)) logger.error({ err: bareError(err), tax: billingTax() }, "Billing: Stripe can't make the payment page as the account is set up; check the prices, the key's rights and, with BILLING_TAX=on, the tax settings");
    throw err;
  }
}

/**
 * The form for a founder school whose price was agreed on: it takes the card, and
 * with it the address the tax goes by, and charges nothing. The plan starts when
 * it is done (agreedPlan.js). No code can be typed into it, and what it costs is
 * on our page.
 */
async function cardPage(stripe, school, customer) {
  // Stripe dates a card by when its form was opened: one from before billing was
  // started, or the last plan ended, starts nothing (agreedPlan.js), and is closed.
  const since = Math.max(...[school.billing_started_at, school.subscription_ended_at].map((at) => Math.floor(new Date(at ?? 0).getTime() / 1000)));
  const open = (await stripe.listOpenCheckoutSessions(customer)).filter((s) => s.mode === 'setup' && s.client_secret && s.metadata?.first === 'yes');
  const good = open.find((s) => s.created >= since && s.expires_at * 1000 > Date.now() + 10 * 60_000);
  if (good) return good.client_secret;
  for (const old of open) await stripe.expireCheckoutSession(old.id).catch((err) => { if (!(err instanceof StripeError && err.status === 400)) throw err; });
  const session = await stripe.createCheckoutSession({
    mode: 'setup',
    customer,
    metadata: { ...labelFor(school.code), first: 'yes' },
    setup_intent_data: { metadata: { school: school.code } },
    ...(billingTax() ? { billing_address_collection: 'required', customer_update: { address: 'auto' } } : {}),
    ...inOurPage(`${billingPage()}?done=1`),
  });
  return session.client_secret;
}

const isGone = (err) => isMissing(err) && err.param === 'customer';

/**
 * The payment form for a plan, to show in our page. A founder school has no plan
 * to choose: `plan` and `interval` are not looked at.
 * @param {{ school: string, email: string, plan: unknown, interval: unknown, stripe: object|null }} request
 * @returns {Promise<{ clientSecret: string }>}
 */
async function startCheckout({ school: code, email, plan, interval, stripe }) {
  const chooses = !isAgreed(await getSchoolBilling(code) ?? {});
  if (chooses && (typeof plan !== 'string' || !planOf(plan) || !INTERVALS.includes(interval))) throw refuse('BAD_INPUT');
  if (!stripe || !publishableKey()) throw refuse('BILLING_NOT_READY');
  const { clientSecret, paid } = await withSchoolLock(code, busy, async (stillMine) => {
    const school = await getSchoolBilling(code);
    if (!school) throw refuse('SCHOOL_NOT_FOUND');
    if (billingOf(school).state === 'exempt') throw refuse('BILLING_NOT_NEEDED');
    if (hasLiveSubscription(school)) throw refuse('ALREADY_SUBSCRIBED');
    if (chooses === isAgreed(school)) throw refuse('CHANGED');
    if (!chooses && !school.billing_terms?.length) throw refuse('BILLING_NOT_READY');
    const cents = chooses ? priceCents(plan, interval, school.custom_monthly_cents) : 0;
    if (cents === null) throw refuse('CUSTOM_PRICE_NEEDED');
    const choice = { plan, interval, cents, trialEnd: firstCharge(school) };
    const item = chooses ? await lineItem(stripe, choice) : null;

    const open = async (customer) => {
      const subscriptions = await stripe.listSubscriptions(customer);
      const live = subscriptions.find((s) => !['incomplete', 'incomplete_expired', 'canceled'].includes(s.status));
      if (live) return { paid: live.id };
      if (!chooses) return { clientSecret: await cardPage(stripe, school, customer) };
      const pages = await stripe.listOpenCheckoutSessions(customer);
      const page = samePage(pages, choice);
      // A first payment that isn't through: the page it was tried on takes another
      // card while it is open. Without it, a second payment could go through as well.
      const pending = subscriptions.some((s) => s.status === 'incomplete' && s.created > Date.now() / 1000 - PENDING_SECONDS);
      if (pending && !page) throw refuse('CHECKOUT_BUSY', 'PAYMENT_PENDING');
      return { clientSecret: await paymentPage(stripe, school, customer, choice, { item, pages, page, stillMine }) };
    };
    // Stripe answers a repeated request with its first answer, for a day: what is
    // "made" here may be a customer that was deleted, and forgotten here, since.
    const had = school.stripe_customer_id;
    if (!had) school.stripe_customer_id = await makeCustomer(stripe, school, email, stillMine);
    try {
      return await open(school.stripe_customer_id);
    } catch (err) {
      if (!isGone(err)) throw err;
      const customer = await stripe.findCustomer(school.stripe_customer_id);
      if (!customer) {
        // Not deleted: this account never had it. The school may be paying in
        // the right one, so its customer stays on record.
        reportWrongAccount(stripe, code);
        throw refuse('BILLING_NOT_READY');
      }
      if (!customer.deleted) throw err;
      // Somebody deleted the customer in Stripe, and its subscriptions with it.
      // With an agreed plan the owner decides: a month that was paid could be charged again (agreedPlan.js).
      if (!chooses && had) {
        reportProblem('customer_deleted', { school: code, customer: school.stripe_customer_id });
        throw refuse('BILLING_NOT_READY');
      }
      return open(await makeCustomer(stripe, school, email, stillMine));
    }
  });
  if (clientSecret) return { clientSecret };
  // It has paid, and we hadn't heard yet.
  await lookAt(stripe, paid);
  throw refuse('ALREADY_SUBSCRIBED');
}

module.exports = { startCheckout, firstCharge, lineItem };
