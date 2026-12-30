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
// `school` is a schools row, with at least columns.js's `state` list. The
// switch (rules.billingOn) is the caller's to check.

const clock = require('../staffCheckIn/clock');
const { torontoDay } = require('../schools/defaults');
const { GRACE_DAYS, PAST_DUE_GRACE_DAYS } = require('./rules');

const DAY_MS = 86_400_000;
const MINUTE_MS = 60_000;

const time = (value) => (value === null || value === undefined ? null : new Date(value).getTime());
const date = (ms) => (ms === null ? null : new Date(ms));

/** The same time of day in Toronto, n days later: a deadline at the end of a day stays there when the clocks change. */
function sameTimeDaysLater(from, n) {
  const ms = time(from);
  const { date: day, minute } = clock.torontoNow(new Date(ms));
  return new Date(clock.instantAt(clock.addDays(day, n), minute).getTime() + (ms % MINUTE_MS));
}

/** Whole Toronto days from now to a date: 0 on its own day. */
const daysUntil = (ms, now) => Math.round((Date.parse(torontoDay(new Date(ms))) - Date.parse(torontoDay(now))) / DAY_MS);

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

const EXEMPT = Object.freeze({ state: 'exempt', until: null, daysLeft: null, ending: false, firstChargeOn: null, trialEndsAt: null, graceEndsAt: null, readOnlyFrom: null });

/**
 * @param {object} school
 * @param {Date} [now]
 * @returns {{ state: 'exempt'|'trial'|'grace'|'read_only'|'active'|'past_due', until: Date|null, daysLeft: number|null,
 *   ending: boolean, firstChargeOn: Date|null, trialEndsAt: Date|null, graceEndsAt: Date|null, readOnlyFrom: Date|null }}
 *   `ending`: active, and the plan was cancelled: it ends at `until`.
 *   `firstChargeOn`: a plan was chosen in the free trial, and the card is charged then.
 *   `until`: when trial, grace, past_due or an ending plan is over. `readOnlyFrom`:
 *   when the school becomes read-only if nothing changes, or did; null when it won't.
 */
function billingOf(school, now = new Date()) {
  if (school.origin !== 'self_serve' || school.billing_exempt === true) return EXEMPT;

  const t = now.getTime();
  const trialEnd = time(school.trial_ends_at);
  const graceEnd = trialEnd === null ? null : sameTimeDaysLater(trialEnd, GRACE_DAYS).getTime();
  const answer = (state, { until = null, readOnlyFrom = null, ending = false, firstChargeOn = null } = {}) => ({
    state,
    until: date(until),
    daysLeft: until === null ? null : Math.max(0, daysUntil(until, now)),
    ending,
    firstChargeOn: date(firstChargeOn),
    trialEndsAt: date(trialEnd),
    graceEndsAt: date(graceEnd),
    readOnlyFrom: date(readOnlyFrom),
  });
  const onTrialClock = () => {
    if (t < trialEnd) return answer('trial', { until: trialEnd, readOnlyFrom: graceEnd });
    if (t < graceEnd) return answer('grace', { until: graceEnd, readOnlyFrom: graceEnd });
    return answer('read_only', { readOnlyFrom: graceEnd });
  };

  const status = school.subscription_status;
  if (!began(school)) {
    // Its trial was cleared by hand: on no clock, as the trial limits have always read it.
    return trialEnd === null ? EXEMPT : onTrialClock();
  }

  const paidTo = time(school.current_period_end) ?? 0;

  // Chosen in the free trial and cancelled before the first charge: nothing was
  // paid and nothing will be, so the school is back on its own trial, to its last
  // moment, and then in the days of grace. Stripe may still have the subscription
  // (`trialing`, set to stop when the trial ends) or have ended it already.
  const neverCharged = !school.subscription_first_paid_at;
  if (neverCharged && status === 'canceled') return trialEnd === null ? answer('read_only', { readOnlyFrom: Math.min(paidTo, t) }) : onTrialClock();
  if (status === 'trialing' && school.cancel_at_period_end && trialEnd !== null && trialEnd >= paidTo) return onTrialClock();

  // Trial days that run past what was paid for were given since, and count.
  const trialOutlasts = trialEnd !== null && trialEnd > paidTo;
  const endingPlan = { ending: true, until: paidTo, readOnlyFrom: trialOutlasts ? graceEnd : paidTo };

  if (status === 'past_due') {
    const since = time(school.past_due_since);
    if (since === null) return answer('past_due');
    const until = sameTimeDaysLater(since, PAST_DUE_GRACE_DAYS).getTime();
    return t <= until ? answer('past_due', { until, readOnlyFrom: until }) : answer('read_only', { readOnlyFrom: until });
  }
  if (STOPPED.has(status)) {
    if (t < paidTo) return answer('active', endingPlan);
    return trialOutlasts ? onTrialClock() : answer('read_only', { readOnlyFrom: paidTo });
  }
  // Paying, or a status this code has never heard of: a mistake must not lock out a school that pays.
  if (GOING_ON.has(status) && school.cancel_at_period_end && paidTo) return answer('active', endingPlan);
  return answer('active', { firstChargeOn: status === 'trialing' ? paidTo || null : null });
}

/** The state alone. */
const billingStateOf = (school, now = new Date()) => billingOf(school, now).state;

/**
 * Do the trial limits (services/schoolSignup/rules.js) apply? To every school
 * that made itself, also past its trial's last day, until its first payment
 * goes through, it is let off or somebody clears its trial. A plan that isn't
 * paid for lifts nothing: a card that will be refused costs nobody anything.
 */
function onTrialLimits(school, now = new Date()) {
  const state = billingStateOf(school, now);
  return state !== 'exempt' && !(state === 'active' && school.subscription_first_paid_at);
}

module.exports = { onTrialLimits, billingOf, billingStateOf, hasLiveSubscription, sameTimeDaysLater };
