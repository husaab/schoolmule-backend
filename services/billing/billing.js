// services/billing/billing.js
//
// Reading a school's bill: the row everything else in services/billing starts
// from, and how it is shown to the school (Plan and billing), to the people
// signed in (the banners) and to SchoolMule's owner (Observe → Schools).

const db = require('../../config/database');
const { WITH } = require('./columns');
const { billingOf, hasLiveSubscription, everPaid, isAgreed } = require('./state');
const { nextCharge, anchorOf } = require('./agreed');
const { UNKNOWN: TAX_UNKNOWN } = require('./tax');
const { PLANS, planForStudents, isOverPlan, priceCents } = require('./rules');

/** How many students a school (alias `s`) has now: this year's, not the archived ones. */
const STUDENTS = `(SELECT count(*) FROM students st JOIN school_years y ON y.school_year_id = st.school_year_id
          WHERE st.school::text = s.school_code::text AND y.is_active AND NOT st.is_archived)::int`;

/** What ownerView reads, for a query with schools as `s`. `columns`: columns.js's `owner` list. */
const ownerColumns = (columns) => `${columns}, ${STUDENTS} AS billing_students`;

const selectSchool = `
  SELECT s.school_code::text AS code, s.name, s.status, s.stripe_customer_id, s.stripe_customer_forgotten_at, ${ownerColumns(WITH.owner)}
  FROM schools s WHERE s.school_code::text = $1`;

/** One school's row, or null. */
async function getSchoolBilling(code, client = db) {
  const { rows: [row] } = await client.query(selectSchool, [code]);
  return row ?? null;
}

// The plan of a subscription that has ended isn't the school's any more. So a
// school with a plan has a subscription, and changes it in Stripe's portal.
const planNow = (row) => (hasLiveSubscription(row) ? { plan: row.plan, interval: row.billing_interval } : { plan: null, interval: null });

/**
 * What Stripe charges a school with a subscription each time, before tax and
 * before the discount; null without one. Not to be mixed up with its custom
 * price, which is what the owner has set for the next time it chooses a plan.
 */
const chargedNow = (row) => (hasLiveSubscription(row) && row.subscription_amount_cents !== null
  ? { amountCents: row.subscription_amount_cents, interval: row.subscription_interval, discountNote: row.subscription_discount_note }
  : null);

const TAX_NOTE = 'Prices are in Canadian dollars, plus applicable taxes.';

/**
 * What an agreed plan (agreed.js) adds to a school's page, and what it takes
 * away: there is no plan to choose and no list price to see.
 * `terms`: the prices, each from its month, null for months that aren't billed.
 * `nextCharge`: the next 1st on which anything is charged; null when nothing is any more. `monthlyCents` is before
 *   tax; what Stripe makes of it with tax is added where Stripe is asked (tax.js).
 */
function agreedView(row, now) {
  const terms = row.billing_terms ?? [];
  const next = terms.length ? nextCharge(terms, now) : null;
  // In a month that isn't billed; in one that is, the first charge is under way.
  const waiting = hasLiveSubscription(row) && !everPaid(row) && row.subscription_status === 'active' && row.subscription_amount_cents === 0;
  return {
    ownerSet: true, terms, nextCharge: next && { ...next, ...TAX_UNKNOWN }, enforced: row.billing_enforced,
    firstChargeOn: waiting && next ? new Date(anchorOf(next.on.slice(0, 7)) * 1000) : null,
    recommendedPlan: null, overPlan: false, customMonthlyCents: null, plans: [],
  };
}
const CHOOSES = Object.freeze({ ownerSet: false, terms: null, nextCharge: null, enforced: null });

/** GET /api/billing. Its dates are state.js's: `lastDay` is the day to name to a person, `readOnlyFrom` the midnight after it. */
function schoolView(row, now = new Date()) {
  const { state, until, lastDay, daysLeft, ending, firstChargeOn, trialEndsAt, graceEndsAt, readOnlyFrom, cancelledBeforeStart, chooseAgainFrom } = billingOf(row, now);
  const { plan, interval } = planNow(row);
  const students = row.billing_students;
  const custom = row.custom_monthly_cents;
  return {
    enabled: true,
    state,
    plan,
    interval,
    charged: chargedNow(row),
    until,
    lastDay,
    daysLeft,
    trialEndsAt,
    graceEndsAt,
    readOnlyFrom,
    currentPeriodEnd: row.current_period_end,
    cancelAtPeriodEnd: row.cancel_at_period_end || row.subscription_status === 'canceled',
    ending,
    firstChargeOn,
    cancelledBeforeStart,
    chooseAgainFrom,
    pastDueSince: row.past_due_since,
    students,
    recommendedPlan: planForStudents(students).key,
    overPlan: isOverPlan(plan, students),
    customMonthlyCents: custom,
    plans: PLANS.map((p) => (p.key === 'custom' ? { ...p, monthlyCents: custom, annualCents: priceCents('custom', 'year', custom) } : p)),
    taxNote: TAX_NOTE,
    ...(isAgreed(row) ? agreedView(row, now) : CHOOSES),
  };
}

/**
 * What each signed-in person's session says, for the banners; null when there is
 * nothing to say. That a founder school has no card on file, or that a payment of
 * its failed, is between SchoolMule and its full administrators (`fullAdmin`):
 * nobody else hears of its bill, unless it is why nothing can be saved.
 */
function sessionView(row, { fullAdmin = false, now = new Date() } = {}) {
  const { state, daysLeft, until, lastDay, ending, firstChargeOn, readOnlyFrom, cancelledBeforeStart, chooseAgainFrom } = billingOf(row, now);
  const iso = (at) => at?.toISOString() ?? null;
  const ownerSet = isAgreed(row);
  if (state === 'exempt' || (ownerSet && !fullAdmin && state !== 'read_only')) return null;
  return {
    state, ownerSet, daysLeft, until: iso(until), lastDay, ending, firstChargeOn: iso(firstChargeOn), readOnlyFrom: iso(readOnlyFrom), cancelledBeforeStart, chooseAgainFrom,
  };
}

/**
 * What Observe → Schools shows of a school. `paidTo`: the end of the last period
 * that was paid for, null when none ever was; `currentPeriodEnd` moves on when
 * Stripe sends an invoice, paid or not. `startedAt`, `terms`, `nextCharge` and
 * `enforced`: of a founder school that billing was started for, null for any other.
 */
function ownerView(row, now = new Date()) {
  const { state, lastDay, firstChargeOn, readOnlyFrom } = billingOf(row, now);
  return {
    state,
    lastDay,
    readOnlyFrom,
    firstChargeOn,
    ...planNow(row),
    charged: chargedNow(row),
    everPaid: everPaid(row),
    paidTo: row.billing_paid_to,
    currentPeriodEnd: row.current_period_end,
    pastDueSince: row.past_due_since,
    trialEndsAt: row.trial_ends_at,
    customMonthlyCents: row.custom_monthly_cents,
    exempt: row.billing_exempt,
    students: row.billing_students,
    taxLabel: null,
    ...(isAgreed(row) ? ownerTerms(row, now) : { ownerSet: false, startedAt: null, terms: null, nextCharge: null, enforced: null }),
  };
}

function ownerTerms(row, now) {
  const { terms, nextCharge: next, enforced, firstChargeOn } = agreedView(row, now);
  return { ownerSet: true, startedAt: row.billing_started_at, terms, nextCharge: next, enforced, firstChargeOn };
}

module.exports = { ownerColumns, getSchoolBilling, schoolView, sessionView, ownerView };
