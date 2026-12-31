// services/billing/state.js and rows that make no sense: put together by hand in
// the database, half filled in, or with a date that is none. Every request of
// every school asks it, so it always has an answer.
const { inspect } = require('util');
const state = require('../../../../services/billing/state');

const NOW = new Date('2027-03-10T15:00:00Z');
const DAY = 86_400_000;
let seed = 20270101;
const random = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const one = (list) => list[Math.floor(random() * list.length)];
const when = () => one([
  null, null, undefined, new Date(NOW.getTime() + (random() - 0.5) * 800 * DAY), new Date(NOW.getTime() + (random() - 0.5) * 20 * DAY), new Date(NaN), new Date(0), new Date(-1e15), new Date(8.64e15),
  new Date('9999-12-31T23:59:59Z'), Infinity, -Infinity, NaN, '', 'soon', '2027-02-30', '2027-01-05T00:00:00Z', 0, 12, true, {}, [],
]);
const flag = () => one([true, true, false, null, undefined, 'yes', 0]);
const DATES = ['trial_ends_at', 'subscription_first_paid_at', 'billing_first_paid_at', 'billing_paid_to', 'current_period_end', 'past_due_since', 'billing_started_at', 'billing_enforced_at', 'subscription_ended_at'];
const row = () => ({
  origin: one(['self_serve', 'founder', null, undefined, 'other']), billing_exempt: one([false, false, false, true, null, undefined, 'yes']), billing_enforced: flag(), cancel_at_period_end: flag(),
  stripe_subscription_id: one(['sub_1', null, undefined, '']), billing_first_month: one([null, undefined, '2027-01', '2027-13', '', 'x', '0000-00', 202701, {}]),
  subscription_status: one([null, undefined, '', 'active', 'trialing', 'past_due', 'unpaid', 'canceled', 'paused', 'incomplete', 'incomplete_expired', 'new_word', 7]),
  ...Object.fromEntries(DATES.map((name) => [name, when()])),
});
const STATES = ['exempt', 'trial', 'grace', 'read_only', 'active', 'past_due', 'invited', 'payment_failed'];
const isInstant = (value) => value === null || (value instanceof Date && !Number.isNaN(value.getTime()));
const isDay = (value) => value === null || /^\d{4}-\d\d-\d\d$/.test(value);

describe('the state of any row at all', () => {
  it('is one of the states, with days that are days', () => {
    const seen = new Set();
    for (let i = 0; i < 20_000; i += 1) {
      const school = row();
      let out;
      try { out = state.billingOf(school, NOW); } catch (err) { throw new Error(`${err.message}: ${inspect(school)}`); }
      const good = STATES.includes(out.state) && [out.until, out.firstChargeOn, out.trialEndsAt, out.graceEndsAt, out.readOnlyFrom].every(isInstant)
        && isDay(out.lastDay) && isDay(out.chooseAgainFrom) && (out.daysLeft === null || Number.isInteger(out.daysLeft));
      if (!good) throw new Error(`${inspect(out)}: ${inspect(school)}`);
      const others = [state.onTrialLimits(school, NOW), state.isAgreed(school), state.isLetOff(school), state.hasLiveSubscription(school)];
      if (!others.every((x) => typeof x === 'boolean')) throw new Error(`${inspect(others)}: ${inspect(school)}`);
      // Only a school the owner holds to it.
      if (out.state === 'read_only' && school.origin !== 'self_serve' && school.billing_enforced !== true) throw new Error(`read-only: ${inspect(school)}`);
      seen.add(out.state);
    }
    expect([...seen].sort()).toEqual([...STATES].sort());
  });

  it.each([[null], [undefined], [{}]])('is exempt for %j', (nothing) => { expect(state.billingOf(nothing, NOW).state).toBe('exempt'); });
});
