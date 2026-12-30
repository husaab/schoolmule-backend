// services/billing/checkout.js
//
// Sending a school's administrator to Stripe's own pages: to pay for a plan
// (Checkout) and to change the card, see invoices or cancel (the Customer
// Portal). Card details never reach SchoolMule. Coming back from Stripe means
// nothing by itself: only what Stripe says about the subscription counts.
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
const { siteUrl } = require('../../utils/siteQr');
const { getSchoolBilling } = require('./billing');
const { billingOf, hasLiveSubscription } = require('./state');
const { planOf, priceCents, lookupKey, productId, billingTax, INTERVALS, CURRENCY } = require('./rules');
const { StripeError, WrongAccountError, isMissing } = require('./stripe');
const { lookAt, reportWrongAccount } = require('./events');
const { withSchoolLock } = require('./locks');

const PAGE_MINUTES = 60;
// Stripe takes the end of a free trial only when it is this far off
// (subscription_data.trial_end). The minutes are for the request to get there.
const MIN_TRIAL_MS = 48 * 3_600_000 + 5 * 60_000;
// How long Stripe gives a first payment that is still going through.
const PENDING_SECONDS = 23 * 3_600;
const billingPage = () => `${siteUrl()}/admin-panel/billing`;

/** Why a school can't be sent to Stripe, as the API answers it. */
class BillingError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'BillingError';
    this.status = status;
    this.code = code;
  }
}

const REFUSALS = {
  BAD_INPUT: [400, 'Choose a plan, paid monthly or yearly.'],
  SCHOOL_NOT_FOUND: [404, "That school doesn't exist."],
  BILLING_NOT_NEEDED: [409, "Your school doesn't need a plan."],
  ALREADY_SUBSCRIBED: [409, 'Your school already has a plan. Open "Manage billing" to change it.'],
  CUSTOM_PRICE_NEEDED: [400, 'Contact SchoolMule for a price for your school.'],
  CHECKOUT_BUSY: [409, 'Someone at your school is paying right now. Wait a minute and try again.'],
  PAYMENT_PENDING: [409, 'A payment for your school is still going through. Try again later today, or contact SchoolMule.'],
  NOT_CANCELLED: [409, 'Your school has no cancelled plan to clear. Reload the page to see where it stands.'],
  NO_CUSTOMER: [409, 'There is nothing to manage yet. Choose a plan first.'],
  BILLING_NOT_READY: [503, "Paying online isn't ready yet. Contact SchoolMule."],
};
const refuse = (code, why = code) => new BillingError(REFUSALS[why][0], code, REFUSALS[why][1]);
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

/** Make the school's customer. The key makes a retry after a lost answer find the same one, not make another. */
async function makeCustomer(stripe, school, email, stillMine) {
  const before = school.stripe_customer_id;
  const who = createHash('sha256').update(JSON.stringify([school.name, email, before])).digest('hex').slice(0, 32);
  await stillMine();
  const { id } = await stripe.createCustomer({ name: school.name, email, school: school.code }, `billing-customer-${school.code}-${who}`);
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
const labelOf = ({ plan, interval, cents, trialEnd }) => ({ plan, interval, cents: String(cents), first_charge: trialEnd ? String(trialEnd) : 'now' });
const wanted = (session, choice) => Object.entries(labelOf(choice)).every(([key, value]) => session.metadata?.[key] === value);

/** The open page for the same thing, with time left to pay on it. */
const samePage = (pages, choice) => pages.find((session) => session.url && wanted(session, choice) && session.expires_at * 1000 > Date.now() + 10 * 60_000) ?? null;

/** The one page the school may pay on: `page`, when there is one for the same thing, or a new one. The others of `pages` are closed. */
async function paymentPage(stripe, school, customer, choice, { item, pages, page, stillMine }) {
  for (const session of pages) {
    if (session === page) continue;
    try {
      await stripe.expireCheckoutSession(session.id);
    } catch (err) {
      // It can't be closed because it was just paid on.
      if (err instanceof StripeError && err.status === 400) throw busy();
      throw err;
    }
  }
  if (page) return page.url;

  await stillMine();
  const session = await stripe.createCheckoutSession({
    mode: 'subscription',
    customer,
    client_reference_id: school.code,
    metadata: { school: school.code, ...labelOf(choice) },
    line_items: [item],
    allowed_payment_method_types: ['card'],
    allow_promotion_codes: true,
    // A card is always asked for (payment_method_collection), also when nothing is charged today.
    subscription_data: { metadata: { school: school.code }, description: `${planOf(choice.plan).name} plan`, trial_end: choice.trialEnd },
    // Tax goes by the address the school types there.
    ...(billingTax() ? { automatic_tax: { enabled: true }, customer_update: { address: 'auto' }, billing_address_collection: 'required' } : {}),
    success_url: `${billingPage()}?done=1`,
    cancel_url: billingPage(),
    expires_at: Math.floor(Date.now() / 1000) + PAGE_MINUTES * 60,
  });
  return session.url;
}

const isGone = (err) => isMissing(err) && err.param === 'customer';

/**
 * Where to send this administrator to pay.
 * @param {{ school: string, email: string, plan: unknown, interval: unknown, stripe: object|null }} request
 * @returns {Promise<{ url: string }>}
 */
async function startCheckout({ school: code, email, plan, interval, stripe }) {
  if (typeof plan !== 'string' || !planOf(plan) || !INTERVALS.includes(interval)) throw refuse('BAD_INPUT');
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const { url, paid } = await withSchoolLock(code, busy, async (stillMine) => {
    const school = await getSchoolBilling(code);
    if (!school) throw refuse('SCHOOL_NOT_FOUND');
    if (billingOf(school).state === 'exempt') throw refuse('BILLING_NOT_NEEDED');
    if (hasLiveSubscription(school)) throw refuse('ALREADY_SUBSCRIBED');
    const cents = priceCents(plan, interval, school.custom_monthly_cents);
    if (cents === null) throw refuse('CUSTOM_PRICE_NEEDED');
    const choice = { plan, interval, cents, trialEnd: firstCharge(school) };
    const item = await lineItem(stripe, choice);

    const open = async (customer) => {
      const subscriptions = await stripe.listSubscriptions(customer);
      const live = subscriptions.find((s) => !['incomplete', 'incomplete_expired', 'canceled'].includes(s.status));
      if (live) return { paid: live.id };
      const pages = await stripe.listOpenCheckoutSessions(customer);
      const page = samePage(pages, choice);
      // A first payment that isn't through: the page it was tried on takes another
      // card while it is open. Without it, a second payment could go through as well.
      const pending = subscriptions.some((s) => s.status === 'incomplete' && s.created > Date.now() / 1000 - PENDING_SECONDS);
      if (pending && !page) throw refuse('CHECKOUT_BUSY', 'PAYMENT_PENDING');
      return { url: await paymentPage(stripe, school, customer, choice, { item, pages, page, stillMine }) };
    };
    // Stripe answers a repeated request with its first answer, for a day: what is
    // "made" here may be a customer that was deleted, and forgotten here, since.
    if (!school.stripe_customer_id) school.stripe_customer_id = await makeCustomer(stripe, school, email, stillMine);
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
      return open(await makeCustomer(stripe, school, email, stillMine));
    }
  });
  if (url) return { url };
  // It has paid, and we hadn't heard yet.
  await lookAt(stripe, paid);
  throw refuse('ALREADY_SUBSCRIBED');
}

/** A subscription as Stripe has it; null when it says there is none (lookAt finds out what that means). */
async function asItIsNow(stripe, id) {
  try {
    return await stripe.retrieveSubscription(id);
  } catch (err) {
    if (isMissing(err)) return null;
    throw err;
  }
}

/**
 * End, now, a plan that was cancelled before its first charge. Stripe would keep
 * it to the end of the free trial, and no other can be chosen next to it. The
 * school goes on with its own trial. Nothing was paid, so nothing is given back.
 * @param {{ school: string, stripe: object|null }} request
 */
async function startOver({ school: code, stripe }) {
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const { id, ended } = await withSchoolLock(code, busy, async (stillMine) => {
    const school = await getSchoolBilling(code);
    if (!school) throw refuse('SCHOOL_NOT_FOUND');
    if (!billingOf(school).cancelledBeforeStart) throw refuse('NOT_CANCELLED');
    const sub = await asItIsNow(stripe, school.stripe_subscription_id);
    // Not as it was last heard of: the cancellation may have been taken back, or
    // the trial be over and the card about to be charged.
    const cancelled = sub?.status === 'trialing' && (sub.cancel_at_period_end || sub.cancel_at) && sub.customer?.id === school.stripe_customer_id;
    if (cancelled) {
      await stillMine();
      await stripe.cancelSubscription(sub.id);
    }
    return { id: school.stripe_subscription_id, ended: cancelled };
  });
  try {
    await lookAt(stripe, id);
  } catch (err) {
    if (!(err instanceof WrongAccountError)) throw err;
    reportWrongAccount(stripe, code);
    throw refuse('BILLING_NOT_READY');
  }
  if (!ended) throw refuse('NOT_CANCELLED');
}

/** Where to send this administrator to change the card, see invoices or cancel. */
async function openPortal({ school: code, stripe }) {
  if (!stripe) throw refuse('BILLING_NOT_READY');
  const school = await getSchoolBilling(code);
  if (!school) throw refuse('SCHOOL_NOT_FOUND');
  if (!school.stripe_customer_id) throw refuse('NO_CUSTOMER');
  const { url } = await stripe.createPortalSession({ customer: school.stripe_customer_id, returnUrl: billingPage() });
  return { url };
}

module.exports = { startCheckout, startOver, openPortal, firstCharge, BillingError };
