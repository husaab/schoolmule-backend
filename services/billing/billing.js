// services/billing/billing.js
//
// Reading a school's bill: the row everything else in services/billing starts
// from, and how it is shown to the school (Plan and billing), to the people
// signed in (the banners) and to SchoolMule's owner (Observe → Schools).

const db = require('../../config/database');
const { WITH } = require('./columns');
const { billingOf, hasLiveSubscription, everPaid } = require('./state');
const { PLANS, planForStudents, isOverPlan, priceCents } = require('./rules');

/** How many students a school (alias `s`) has now: this year's, not the archived ones. */
const STUDENTS = `(SELECT count(*) FROM students st JOIN school_years y ON y.school_year_id = st.school_year_id
          WHERE st.school::text = s.school_code::text AND y.is_active AND NOT st.is_archived)::int`;

/** What ownerView reads, for a query with schools as `s`. `columns`: columns.js's `owner` list. */
const ownerColumns = (columns) => `${columns}, ${STUDENTS} AS billing_students`;

const selectSchool = `
  SELECT s.school_code::text AS code, s.name, s.status, s.stripe_customer_id, ${ownerColumns(WITH.owner)}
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
  };
}

/** What each signed-in person's session says, for the banners; null when there is nothing to say. */
function sessionView(row, now = new Date()) {
  const { state, daysLeft, until, lastDay, ending, firstChargeOn, readOnlyFrom, cancelledBeforeStart, chooseAgainFrom } = billingOf(row, now);
  const iso = (at) => at?.toISOString() ?? null;
  return state === 'exempt' ? null : {
    state, daysLeft, until: iso(until), lastDay, ending, firstChargeOn: iso(firstChargeOn), readOnlyFrom: iso(readOnlyFrom), cancelledBeforeStart, chooseAgainFrom,
  };
}

/**
 * What Observe → Schools shows of a school. `paidTo`: the end of the last period
 * that was paid for, null when none ever was; `currentPeriodEnd` moves on when
 * Stripe sends an invoice, paid or not.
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
  };
}

module.exports = { ownerColumns, getSchoolBilling, schoolView, sessionView, ownerView };
