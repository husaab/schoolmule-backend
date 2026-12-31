// services/billing/state.js for the schools that were here before sign-up opened
// (founder schools): touched by nothing until the owner starts billing for one,
// and then never kept from working for not paying, unless the owner says so.
const { billingOf, billingStateOf, onTrialLimits, isAgreed, isLetOff } = require('../../../../services/billing/state');

const DAY = 86_400_000;
const NOW = new Date('2027-03-10T15:00:00Z');
const days = (n) => new Date(NOW.getTime() + n * DAY);
const school = (fields = {}) => ({
  subscription_ended_at: null,
  origin: 'founder', trial_ends_at: null, billing_exempt: false, stripe_subscription_id: null, subscription_status: null, subscription_first_paid_at: null, billing_first_paid_at: null, billing_paid_to: null,
  current_period_end: null, cancel_at_period_end: false, past_due_since: null, billing_started_at: null, billing_enforced: false, billing_enforced_at: null, billing_first_month: null, ...fields,
});
const started = (fields = {}) => school({ billing_started_at: days(-60), billing_first_month: '2027-02', ...fields });
const withPlan = (status, fields = {}) => started({ stripe_subscription_id: 'sub_1', subscription_status: status, current_period_end: days(20), ...fields });
const enforced = (since = days(-90)) => ({ billing_enforced: true, billing_enforced_at: since });

describe('a founder school', () => {
  // Whatever else its row says.
  it.each([
    ['as every one is today', {}],
    ['with a price list, and billing not started', { billing_first_month: '2027-01' }],
    ['with the switch on, and billing not started', enforced()],
    ['with days of a trial by some mistake', { trial_ends_at: days(-30) }],
    ['stopped, its subscription ended', { stripe_subscription_id: 'sub_1', subscription_status: 'canceled', current_period_end: days(-3), subscription_first_paid_at: days(-60) }],
    ['with a subscription made by hand in Stripe', { stripe_subscription_id: 'sub_1', subscription_status: 'past_due', past_due_since: days(-30) }],
    ['marked as never billed, though somebody started it', { billing_exempt: true, billing_started_at: days(-60), ...enforced() }],
  ])('%s: billing never touches it', (_name, fields) => {
    const row = school(fields);
    expect(billingOf(row, NOW)).toEqual(billingOf(school(), NOW));
    expect(billingOf(row, NOW)).toMatchObject({ state: 'exempt', until: null, lastDay: null, readOnlyFrom: null, ending: false });
    expect([onTrialLimits(row, NOW), isAgreed(row), isLetOff(row)]).toEqual([false, false, true]);
  });

  describe('that the owner started billing for', () => {
    const NEVER = { lastDay: null, until: null, readOnlyFrom: null, daysLeft: null, trialEndsAt: null, graceEndsAt: null, ending: false };

    it.each([
      ['no card yet', {}, 'invited'], ['no card for a year', { billing_started_at: days(-400), billing_first_month: '2026-02' }, 'invited'],
      ['a first payment that never went through', { stripe_subscription_id: 'sub_1', subscription_status: 'incomplete' }, 'invited'],
      ['its plan ended by hand in Stripe', { stripe_subscription_id: 'sub_1', subscription_status: 'canceled', current_period_end: days(-3) }, 'invited'],
    ])('%s: %j is "%s", and it works as before', (_name, fields, state) => {
      expect(billingOf(started(fields), NOW)).toMatchObject({ ...NEVER, state });
    });

    it.each([
      ['paying', 'active', { subscription_first_paid_at: days(-30) }, 'active'],
      ['its card on file, and nothing charged yet', 'active', {}, 'active'],
      ['in a stretch that is not billed', 'active', { subscription_first_paid_at: days(-90), billing_paid_to: days(-20) }, 'active'],
      ['collection paused by hand', 'paused', { subscription_first_paid_at: days(-30) }, 'active'],
      ['a payment failed', 'past_due', { past_due_since: days(-1) }, 'payment_failed'],
      ['a payment failed long ago', 'past_due', { past_due_since: days(-100) }, 'payment_failed'],
      ['marked unpaid by Stripe', 'unpaid', { past_due_since: days(-30) }, 'payment_failed'],
      ['given up by Stripe', 'canceled', { past_due_since: days(-30), current_period_end: days(-30) }, 'payment_failed'],
      ['a word of Stripe that is new to us', 'on_holiday', {}, 'active'],
    ])('%s: it works as before', (_name, status, fields, state) => {
      const row = withPlan(status, fields);
      expect(billingOf(row, NOW)).toMatchObject({ ...NEVER, state });
      expect([onTrialLimits(row, NOW), isAgreed(row), isLetOff(row)]).toEqual([false, true, false]);
    });

    // Every state it can be in, whatever the dates: never read-only by itself.
    it('is never read-only by itself', () => {
      for (const status of [null, 'incomplete', 'active', 'trialing', 'past_due', 'unpaid', 'paused', 'canceled', 'incomplete_expired']) {
        for (const since of [null, days(-1), days(-300)]) {
          for (const ends of [null, days(-300), days(30)]) {
            for (const stops of [false, true]) {
              const row = withPlan(status, { past_due_since: since, current_period_end: ends, cancel_at_period_end: stops, trial_ends_at: since });
              expect(['invited', 'active', 'payment_failed']).toContain(billingStateOf(row, NOW));
              expect(billingOf(row, NOW).readOnlyFrom).toBeNull();
            }
          }
        }
      }
    });
  });

  describe('that the owner holds to it', () => {
    it('has seven days from the first billed month, the start, or the day it was said, whichever is last', () => {
      const by = (fields) => { const { state, lastDay, readOnlyFrom } = billingOf(started({ ...enforced(), ...fields }), NOW); return [state, lastDay, readOnlyFrom?.toISOString() ?? null]; };
      expect(by({ billing_started_at: days(-60), billing_first_month: '2027-04' })).toEqual(['invited', '2027-04-08', '2027-04-09T04:00:00.000Z']);
      expect(by({ billing_started_at: days(-2), billing_first_month: '2027-03' })).toEqual(['invited', '2027-03-15', '2027-03-16T04:00:00.000Z']);
      expect(by({ billing_first_month: '2027-01', ...enforced(days(0)) })).toEqual(['invited', '2027-03-17', '2027-03-18T04:00:00.000Z']);
      expect(by({ billing_first_month: '2027-01' })[0]).toBe('read_only');
    });

    it('has the ordinary days to fix a card, from the day it was said at the earliest', () => {
      const late = (since, said) => billingOf(withPlan('past_due', { past_due_since: since, ...enforced(said) }), NOW);
      expect(late(days(-1))).toMatchObject({ state: 'past_due', lastDay: '2027-03-16' });
      expect(late(days(-30))).toMatchObject({ state: 'read_only' });
      expect(late(days(-30), days(0))).toMatchObject({ state: 'past_due', lastDay: '2027-03-17', daysLeft: 7 });
    });

    it('works while it pays, and in a stretch that is not billed', () => {
      expect(billingOf(withPlan('active', { ...enforced(), billing_paid_to: days(-60) }), NOW)).toMatchObject({ state: 'active', readOnlyFrom: null });
    });
  });

  // A row put together by hand in the database.
  it('has no deadline where no day was ever written down to count from', () => {
    const row = withPlan('past_due', { billing_enforced: true, billing_enforced_at: null, past_due_since: null });
    expect(billingOf(row, NOW)).toMatchObject({ state: 'past_due', lastDay: null, readOnlyFrom: null });
    expect(billingOf(withPlan('unpaid', { billing_enforced: true }), NOW).state).toBe('past_due');
  });

  it('held to it, and its plan ended by hand in Stripe: seven days from then, not from the start', () => {
    const ended = (when) => billingOf(withPlan('canceled', { ...enforced(), billing_first_month: '2026-09', billing_started_at: days(-180), current_period_end: days(-20), subscription_ended_at: when }), NOW);
    expect(ended(days(-1))).toMatchObject({ state: 'invited', lastDay: '2027-03-16' });
    expect(ended(days(-9))).toMatchObject({ state: 'read_only' });
  });

  it('a school that made itself is none of this, whatever is on its row', () => {
    const row = { ...started(enforced()), origin: 'self_serve', trial_ends_at: days(5) };
    expect([isAgreed(row), isLetOff(row), billingStateOf(row, NOW), onTrialLimits(row, NOW)]).toEqual([false, false, 'trial', true]);
  });
});
