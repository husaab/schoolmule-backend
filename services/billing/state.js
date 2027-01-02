// services/billing/state.js
//
// Where a school stands with SchoolMule's bill. One pure function decides it,
// and everything that shows, enforces or emails anything asks it:
//
//   exempt     made by SchoolMule's founder, or let off: billing never touches it
//   trial      no subscription yet, and trial days left
//   grace      the trial is over; seven days to choose a plan
//   read_only  neither paying nor in one of those
//   active     has a plan: paying, still inside what it paid for, or chosen in the
//              free trial and first charged when that ends
//   past_due   a payment failed; seven days to fix the card
//
// A school of the founder's that he has started billing for (agreed.js) is
// active, or one of two states that keep it from nothing:
//
//   invited         no card on file yet
//   payment_failed  a payment failed
//
// Only where he said so for that school (billing_enforced) do these have a last
// day, and past_due and read_only take their turn.
//
// Every one of those ends with a Toronto day (namedDay.js), but for a plan ended
// at once, where nobody was told a day.
//
// `school` is a schools row, with at least columns.js's `state` list. The
// switch (rules.billingOn) is the caller's to check.

const { namedDay, atOnce, later, daysUntil, dayAfter } = require('./namedDay');
const { GRACE_DAYS, PAST_DUE_GRACE_DAYS } = require('./rules');
const { instantAt } = require('../staffCheckIn/clock');

const date = (ms) => (ms === null || ms === undefined ? null : new Date(ms));

// A date that is one: a row changed by hand can hold a word or "infinity", and
// this is asked with every request of every school.
const FURTHEST = Date.UTC(9000, 0, 1);
function instant(value) {
  const ms = value instanceof Date || (typeof value === 'string' && value) || typeof value === 'number' ? new Date(value).getTime() : NaN;
  return ms >= 0 && ms < FURTHEST ? new Date(ms) : null;
}
const DATES = ['trial_ends_at', 'subscription_first_paid_at', 'billing_first_paid_at', 'current_period_end', 'past_due_since', 'subscription_ended_at', 'billing_started_at', 'billing_enforced_at'];
const isMonth = (value) => typeof value === 'string' && /^20\d\d-(0[1-9]|1[0-2])$/.test(value);
/** The row with every date a date or null: what doesn't say a day says nothing. */
const readable = (school) => ({
  ...school, ...Object.fromEntries(DATES.map((name) => [name, instant(school[name])])),
  billing_first_month: isMonth(school.billing_first_month) ? school.billing_first_month : null,
});
/** namedDay of a column that may be empty. */
const dayOf = (value, n) => (value === null || value === undefined ? null : namedDay(value, n));

const GOING_ON = new Set(['active', 'trialing']);
// Its first payment never went through, so it never began.
const NEVER_BEGAN = new Set(['incomplete', 'incomplete_expired']);
// Not paid for past the end of the last paid period.
const STOPPED = new Set(['canceled', 'unpaid', 'paused']);

const began = (school) => Boolean(school.subscription_status) && !NEVER_BEGAN.has(school.subscription_status);

/**
 * Does the school have a subscription Stripe may still charge for? A second
 * one next to it would charge the school twice. An unpaid or paused one counts:
 * paying its invoice starts it again.
 */
const hasLiveSubscription = (school) => Boolean(school.stripe_subscription_id) && began(school) && school.subscription_status !== 'canceled';

/** Has any payment of this school's ever gone through, for the subscription it has or one before it? */
const everPaid = (school) => Boolean(school.billing_first_paid_at || school.subscription_first_paid_at);

/** Is this a school of the founder's that he has started billing for, at a price agreed with it? */
const isAgreed = (school) => school.origin !== 'self_serve' && instant(school.billing_started_at) !== null && school.billing_exempt !== true;
/** Does this school pay nothing, by the owner's word? */
const isLetOff = (school) => school.billing_exempt === true || (school.origin !== 'self_serve' && !isAgreed(school));

const NOTHING = { until: null, lastDay: null, daysLeft: null, ending: false, firstChargeOn: null, readOnlyFrom: null, cancelledBeforeStart: false, chooseAgainFrom: null };
const EXEMPT = Object.freeze({ ...NOTHING, state: 'exempt', trialEndsAt: null, graceEndsAt: null });

// What Stripe says of a subscription whose last payment didn't go through: it is
// trying again, or has given up.
const FAILED = new Set(['past_due', 'unpaid']);
/** The last of these instants; null when there is none. */
const latest = (...instants) => { const known = instants.filter(Boolean); return known.length ? new Date(Math.max(...known)) : null; };

/**
 * billingOf for a school the owner agreed a price with. No trial and no list
 * price: a card is on file and things are well, or one of two things is to be
 * put right. A month that isn't billed is a month in which things are well.
 */
function agreedOf(school, now) {
  const status = school.subscription_status;
  const failed = FAILED.has(status) || (status === 'canceled' && Boolean(school.past_due_since));
  // Ended by hand in Stripe, or never begun: there is nothing the card pays for.
  const none = !failed && (!began(school) || status === 'canceled');
  if (!failed && !none) return { ...EXEMPT, state: 'active' };
  if (school.billing_enforced !== true) return { ...EXEMPT, state: failed ? 'payment_failed' : 'invited' };

  // Nobody is surprised by a deadline that had passed when it was made.
  const from = failed ? latest(school.past_due_since, school.billing_enforced_at)
    : latest(school.billing_started_at, school.billing_enforced_at, school.billing_first_month && instantAt(`${school.billing_first_month}-01`, 0), school.subscription_ended_at);
  // Nobody ever wrote down a day to count from: nobody was told one.
  if (!from) return { ...EXEMPT, state: 'past_due' };
  const by = namedDay(from, failed ? PAST_DUE_GRACE_DAYS : GRACE_DAYS);
  if (now.getTime() >= by.over) return { ...EXEMPT, state: 'read_only', readOnlyFrom: date(by.over) };
  return {
    ...EXEMPT, state: failed ? 'past_due' : 'invited', until: date(by.last), lastDay: by.day, daysLeft: Math.max(0, daysUntil(by.day, now)), readOnlyFrom: date(by.over),
  };
}

/**
 * Always has an answer, whatever is in the row.
 * @param {object} row
 * @param {Date} [now]
 * @returns {{ state: 'exempt'|'trial'|'grace'|'read_only'|'active'|'past_due'|'invited'|'payment_failed', until: Date|null, lastDay: string|null,
 *   daysLeft: number|null, ending: boolean, firstChargeOn: Date|null, trialEndsAt: Date|null, graceEndsAt: Date|null,
 *   readOnlyFrom: Date|null, cancelledBeforeStart: boolean, chooseAgainFrom: string|null }}
 *   `lastDay`: the last day of this state, to name to a person ("by", "ends on"): 2027-01-06, a Toronto day the
 *     school works all of. `until` is its last millisecond, `daysLeft` the days to it. For a trial, the grace, a
 *     late payment and a plan that is ending.
 *   `readOnlyFrom`: the instant the school becomes read-only if nothing changes, or did: a midnight, the one after
 *     the last day it works. Null when it won't.
 *   `ending`: active, and the plan was cancelled.
 *   `firstChargeOn`: a plan was chosen in the free trial, and the card is charged then.
 *   `trialEndsAt`, `graceEndsAt`: the last millisecond of the last day of each.
 *   `cancelledBeforeStart`: a plan chosen in the free trial was cancelled before its first charge, and Stripe still has
 *     it: no other can be chosen until it is ended (checkout.js startOver) or `chooseAgainFrom`, the day after it ends.
 */
function billingOf(row, now = new Date()) {
  if (!row || isLetOff(row)) return EXEMPT;
  const school = readable(row);
  if (isAgreed(school)) return agreedOf(school, now);

  const t = now.getTime();
  const status = school.subscription_status;
  const stopped = began(school) && STOPPED.has(status);
  const neverCharged = !school.subscription_first_paid_at;
  // The day a person was told to fix the card by. It holds also when Stripe stops trying sooner.
  const fixBy = dayOf(school.past_due_since, PAST_DUE_GRACE_DAYS);

  const trial = dayOf(school.trial_ends_at);
  const grace = trial && later(namedDay(trial.last, GRACE_DAYS), stopped && neverCharged ? fixBy : null);

  const paidTo = school.current_period_end ? new Date(school.current_period_end).getTime() : null;
  const cancelledBeforeStart = status === 'trialing' && neverCharged && school.cancel_at_period_end === true && paidTo !== null;

  const answer = (state, { by = null, readOnly = null, ...more } = {}) => ({
    ...NOTHING,
    state,
    until: date(by?.last),
    lastDay: by?.day ?? null,
    daysLeft: by ? Math.max(0, daysUntil(by.day, now)) : null,
    trialEndsAt: date(trial?.last),
    graceEndsAt: date(grace?.last),
    readOnlyFrom: date(readOnly?.over),
    cancelledBeforeStart,
    chooseAgainFrom: cancelledBeforeStart ? dayAfter(namedDay(paidTo).day) : null,
    ...more,
  });
  const onTrialClock = () => {
    if (t < trial.over) return answer('trial', { by: trial, readOnly: grace });
    return t < grace.over ? answer('grace', { by: grace, readOnly: grace }) : answer('read_only', { readOnly: grace });
  };

  // Its trial was cleared by hand: on no clock, as the trial limits have always read it.
  if (!began(school)) return trial ? onTrialClock() : EXEMPT;

  // Chosen in the free trial, and nothing was paid and nothing will be: the
  // school is back on its own trial, to its last moment, and then in the days of
  // grace. Stripe may still have the subscription (`trialing`, set to stop when
  // the trial ends) or have ended it already.
  if (trial && stopped && neverCharged) return onTrialClock();
  if (trial && status === 'trialing' && school.cancel_at_period_end && trial.last >= (paidTo ?? 0)) return onTrialClock();

  if (status === 'past_due') {
    if (!fixBy) return answer('past_due');
    return t < fixBy.over ? answer('past_due', { by: fixBy, readOnly: fixBy }) : answer('read_only', { readOnly: fixBy });
  }

  // The last day of the plan, by Stripe's own time of day. One that was cancelled
  // and ended as planned was said to end on that day; one ended at once wasn't.
  const endedAtOnce = status === 'canceled' && !school.cancel_at_period_end;
  const plan = later(endedAtOnce ? atOnce(paidTo ?? 0) : namedDay(paidTo ?? 0), stopped ? fixBy : null);
  // Trial days that run past the plan were given since, and count.
  const trialOutlasts = Boolean(trial) && trial.over > plan.over;
  const endingPlan = { ending: true, by: plan, readOnly: trialOutlasts ? grace : plan };

  if (stopped) {
    if (t < plan.over) return answer('active', endingPlan);
    return trialOutlasts ? onTrialClock() : answer('read_only', { readOnly: plan });
  }
  // Paying, or a status this code has never heard of: a mistake must not lock out a school that pays.
  if (GOING_ON.has(status) && school.cancel_at_period_end && paidTo) return answer('active', endingPlan);
  return answer('active', { firstChargeOn: status === 'trialing' ? date(paidTo) : null });
}

/** The state alone. */
const billingStateOf = (school, now = new Date()) => billingOf(school, now).state;

/**
 * Do the trial limits (services/schoolSignup/rules.js) apply? To every school
 * that made itself, also past its trial's last day, until its first payment
 * goes through, it is let off or somebody clears its trial. A plan that isn't
 * paid for lifts nothing: a card that will be refused costs nobody anything.
 * Once it has paid they never come back, whatever becomes of its card or plan.
 */
const onTrialLimits = (school, now = new Date()) => school.origin === 'self_serve' && billingStateOf(school, now) !== 'exempt' && !everPaid(school);

module.exports = { onTrialLimits, everPaid, billingOf, billingStateOf, hasLiveSubscription, isAgreed, isLetOff };
