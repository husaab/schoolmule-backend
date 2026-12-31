// services/billing/rules.js
//
// Schools paying SchoolMule: the switches, the plans and their prices, and how
// long a school keeps working when it hasn't paid. (Families paying schools is
// services/payments, which has its own Stripe key and shares nothing with this.)
//
//   BILLING=on      the whole of it. Off, nothing is shown, enforced or sent.
//   BILLING_TAX=on  Stripe works out the tax at checkout.
//
// Money is always whole cents.

const { columnsMissing } = require('./columns');

const GRACE_DAYS = 7;            // after a trial ends
const PAST_DUE_GRACE_DAYS = 7;   // after a payment fails
const BANNER_FROM_DAYS_LEFT = 7; // of a trial

// The billing page on the website: where Stripe's form comes back to when a bank
// makes it leave, and where every billing email's button goes. The website has it
// at /admin-panel/billing too, but on a phone SchoolMule's app opens those
// addresses itself; it knows nothing of this one. No school can have it as its
// link name (schools/schoolCode.js).
const BILLING_PAGE_PATH = '/billing';

const CURRENCY = 'cad';
const ANNUAL_MONTHS = 10; // a year costs ten months
const INTERVALS = ['month', 'year'];

const plan = (key, name, minStudents, maxStudents, monthlyCents) => Object.freeze({
  key, name, minStudents, maxStudents, monthlyCents, annualCents: monthlyCents === null ? null : monthlyCents * ANNUAL_MONTHS,
});

/**
 * Smallest first; every number of students is in one of them. `custom` has a
 * price of each school's own (schools.custom_monthly_cents), set by the owner
 * in Observe.
 */
const PLANS = Object.freeze([
  plan('small', 'Small', 0, 49, 7_900),
  plan('medium', 'Medium', 50, 150, 17_900),
  plan('large', 'Large', 151, 300, 27_500),
  plan('custom', 'Custom', 301, null, null),
]);
const planOf = (key) => PLANS.find((p) => p.key === key) ?? null;

const CUSTOM_MIN_CENTS = 100;
// Ten of these are a year's charge. Stripe takes up to 99,999,999 (eight digits)
// for every way to pay, and more for most cards: with 15% tax on top a year of
// this still fits (docs.stripe.com/currencies, maximum charge amounts).
const CUSTOM_MAX_CENTS = 8_000_000;

// Email that waited longer than this while a school was read-only or suspended is
// not sent when it comes back (services/email/staleEmail.js).
const STALE_EMAIL_DAYS = 7;

/** Only `on` switches it on, and only where its tables are. */
const billingOn = () => process.env.BILLING === 'on' && !columnsMissing();
const billingTax = () => process.env.BILLING_TAX === 'on';

const holds = (p, students) => p.maxStudents === null || students <= p.maxStudents;
const planForStudents = (students) => PLANS.find((p) => holds(p, students));
/** Does the school have more students than its plan is for? */
const isOverPlan = (key, students) => {
  const p = planOf(key);
  return p !== null && !holds(p, students);
};

/** What a plan costs each month or year; null for a custom one without a price. */
function priceCents(key, interval, customMonthlyCents = null) {
  const monthly = key === 'custom' ? customMonthlyCents : planOf(key).monthlyCents;
  if (monthly === null || monthly === undefined) return null;
  return interval === 'year' ? monthly * ANNUAL_MONTHS : monthly;
}

/** The plan's product in Stripe. Each has its own, so that an invoice names the plan. */
const productId = (key) => `schoolmule_${key}`;
// How Stripe's prices are found: schoolmule_<plan>_<month|year>.
const lookupKey = (key, interval) => `schoolmule_${key}_${interval}`;
const STANDARD_PRICES = Object.freeze(PLANS.filter((p) => p.monthlyCents !== null).flatMap((p) => INTERVALS.map((interval) => (
  Object.freeze({ lookupKey: lookupKey(p.key, interval), plan: p.key, interval, cents: priceCents(p.key, interval) })))));
/** The plan and interval a lookup key stands for; null for one that isn't ours. */
const readLookupKey = (key) => {
  const price = STANDARD_PRICES.find((p) => p.lookupKey === key);
  return price ? { plan: price.plan, interval: price.interval } : null;
};

module.exports = {
  GRACE_DAYS, PAST_DUE_GRACE_DAYS, STALE_EMAIL_DAYS, BANNER_FROM_DAYS_LEFT, BILLING_PAGE_PATH, CURRENCY, ANNUAL_MONTHS, INTERVALS,
  PLANS, planOf, CUSTOM_MIN_CENTS, CUSTOM_MAX_CENTS, STANDARD_PRICES,
  billingOn, billingTax, planForStudents, isOverPlan, priceCents, productId, lookupKey, readLookupKey,
};
