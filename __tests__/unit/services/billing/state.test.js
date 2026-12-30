// services/billing/state.js: whether a school is on its trial, paying, late or
// read-only. Everything else asks this one function, so it is tested at every
// boundary, and against a second reading of the rules over random schools.
const { billingStateOf, billingOf, hasLiveSubscription, onTrialLimits, sameTimeDaysLater } = require('../../../../services/billing/state');

const DAY = 86_400_000;
const at = (iso) => new Date(iso);
const plus = (date, ms) => new Date(date.getTime() + ms);

// The last moment of 28 January 2027 in Toronto.
const TRIAL_END = at('2027-01-29T04:59:59.999Z');
const GRACE_END = plus(TRIAL_END, 7 * DAY);
const school = (fields = {}) => ({
  origin: 'self_serve', billing_exempt: false, trial_ends_at: TRIAL_END, stripe_subscription_id: null, subscription_status: null,
  subscription_first_paid_at: null, current_period_end: null, cancel_at_period_end: false, past_due_since: null, ...fields,
});
const PAID = at('2026-12-01T00:00:00Z');
/** A school with a subscription that has been paid for at least once. */
const subscribed = (status, fields = {}) => school({ stripe_subscription_id: 'sub_1', subscription_status: status, subscription_first_paid_at: PAID, ...fields });

describe('without a subscription', () => {
  it.each([
    ['long before the end', plus(TRIAL_END, -20 * DAY), 'trial'],
    ['a millisecond before the end', plus(TRIAL_END, -1), 'trial'],
    ['at the end', TRIAL_END, 'grace'],
    ['a millisecond before the grace is over', plus(GRACE_END, -1), 'grace'],
    ['when the grace is over', GRACE_END, 'read_only'],
    ['a year on', plus(GRACE_END, 365 * DAY), 'read_only'],
  ])('%s', (_name, now, state) => expect(billingStateOf(school(), now)).toBe(state));

  it('says until when, and how many Toronto days are left', () => {
    expect(billingOf(school(), at('2027-01-21T15:00:00Z'))).toEqual({
      state: 'trial', until: TRIAL_END, daysLeft: 7, ending: false, firstChargeOn: null, trialEndsAt: TRIAL_END, graceEndsAt: GRACE_END, readOnlyFrom: GRACE_END,
    });
    // 11 p.m. on the 21st in Toronto is the 22nd in UTC: still 7 days left.
    expect(billingOf(school(), at('2027-01-22T04:00:00Z')).daysLeft).toBe(7);
    expect(billingOf(school(), at('2027-01-28T15:00:00Z')).daysLeft).toBe(0);
    expect(billingOf(school(), at('2027-01-30T15:00:00Z'))).toMatchObject({ state: 'grace', until: GRACE_END, daysLeft: 5 });
    expect(billingOf(school(), plus(GRACE_END, DAY))).toMatchObject({ state: 'read_only', until: null, daysLeft: null, readOnlyFrom: GRACE_END });
  });

  it('a first payment that never went through is no subscription', () => {
    for (const status of ['incomplete', 'incomplete_expired']) {
      expect(billingStateOf(subscribed(status, { subscription_first_paid_at: null }), plus(TRIAL_END, -1))).toBe('trial');
      expect(billingStateOf(subscribed(status), GRACE_END)).toBe('read_only');
    }
  });

  it("a school whose trial somebody cleared is on no clock, as the trial limits have always read it", () => {
    expect(billingStateOf(school({ trial_ends_at: null }), GRACE_END)).toBe('exempt');
  });

  // Clocks go forward on 14 March 2027 and back on 7 November 2027.
  it.each([
    ['forward', '2027-03-10T04:59:59.999Z', '2027-03-17T03:59:59.999Z'],
    ['back', '2027-11-05T03:59:59.999Z', '2027-11-12T04:59:59.999Z'],
  ])('the grace ends with a Toronto day when the clocks go %s', (_name, trialEnd, graceEnd) => {
    const s = school({ trial_ends_at: at(trialEnd) });
    expect(billingOf(s, at(trialEnd)).graceEndsAt).toEqual(at(graceEnd));
    expect(billingStateOf(s, plus(at(graceEnd), -1))).toBe('grace');
    expect(billingStateOf(s, at(graceEnd))).toBe('read_only');
  });
});

describe('with a subscription', () => {
  const NOW = plus(GRACE_END, 90 * DAY); // the trial is long over
  const END = plus(NOW, 10 * DAY);

  it.each(['active', 'trialing'])('%s is active, whatever the dates say', (status) => {
    for (const end of [END, plus(NOW, -10 * DAY), null]) {
      expect(billingOf(subscribed(status, { current_period_end: end }), NOW)).toMatchObject({ state: 'active', until: null, daysLeft: null, ending: false, readOnlyFrom: null });
    }
  });

  it('active and set to stop: still active, and says when the plan ends', () => {
    const s = subscribed('active', { current_period_end: END, cancel_at_period_end: true });
    expect(billingOf(s, NOW)).toMatchObject({ state: 'active', ending: true, until: END, daysLeft: 10, readOnlyFrom: END });
    // Until Stripe says it ended.
    expect(billingOf(s, plus(END, DAY))).toMatchObject({ state: 'active', ending: true, until: END, daysLeft: 0 });
    // Ends before the trial does: the plan ends then, the school is not read-only yet.
    const trialAfter = plus(END, 5 * DAY);
    expect(billingOf({ ...s, trial_ends_at: trialAfter }, NOW)).toMatchObject({ ending: true, until: END, readOnlyFrom: sameTimeDaysLater(trialAfter, 7) });
    expect(billingOf({ ...s, current_period_end: null }, NOW)).toMatchObject({ state: 'active', ending: false, until: null });
  });

  it('a late payment: seven days, the seventh included', () => {
    const since = plus(NOW, -3 * DAY);
    const s = subscribed('past_due', { past_due_since: since, current_period_end: plus(NOW, 300 * DAY) });
    const until = plus(since, 7 * DAY);
    expect(billingOf(s, NOW)).toMatchObject({ state: 'past_due', until, readOnlyFrom: until, daysLeft: 4 });
    expect(billingStateOf(s, until)).toBe('past_due');
    expect(billingStateOf(s, plus(until, 1))).toBe('read_only');
  });

  it('a late payment nobody dated yet does not lock a school out', () => {
    expect(billingOf(subscribed('past_due'), NOW)).toMatchObject({ state: 'past_due', until: null, readOnlyFrom: null });
  });

  it.each(['canceled', 'unpaid', 'paused'])('%s: until the end of what was paid for', (status) => {
    const s = subscribed(status, { current_period_end: END });
    expect(billingOf(s, plus(END, -1))).toMatchObject({ state: 'active', ending: true, until: END, daysLeft: 0, readOnlyFrom: END });
    expect(billingOf(s, END)).toMatchObject({ state: 'read_only', ending: false, until: null, readOnlyFrom: END });
    expect(billingStateOf(subscribed(status), NOW)).toBe('read_only');
  });

  it('a subscription that ended does not take away trial days given since', () => {
    const s = subscribed('canceled', { current_period_end: plus(NOW, -30 * DAY), trial_ends_at: END });
    expect(billingOf(s, NOW)).toMatchObject({ state: 'trial', until: END });
    expect(billingStateOf(s, plus(END, DAY))).toBe('grace');
    expect(billingStateOf(s, plus(END, 8 * DAY))).toBe('read_only');
  });

  it('a school that subscribed in its trial and stopped gets no second grace', () => {
    const paidTo = plus(TRIAL_END, 3 * DAY);
    const s = subscribed('canceled', { current_period_end: paidTo });
    expect(billingStateOf(s, plus(paidTo, -1))).toBe('active');
    expect(billingStateOf(s, paidTo)).toBe('read_only');
  });

  it("a status Stripe adds one day doesn't lock a paying school out", () => {
    expect(billingStateOf(subscribed('something_new'), NOW)).toBe('active');
  });

  it('live means Stripe can still charge for it', () => {
    const live = ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'something_new'];
    for (const status of live) expect([status, hasLiveSubscription(subscribed(status))]).toEqual([status, true]);
    for (const status of ['canceled', 'incomplete', 'incomplete_expired', null]) expect([status, hasLiveSubscription(subscribed(status))]).toEqual([status, false]);
    expect(hasLiveSubscription(school())).toBe(false);
  });
});

// Choosing a plan in the free trial charges nothing until the trial ends: Stripe
// calls that `trialing`, and counts in whole seconds, our trials end a
// millisecond before midnight.
describe('a plan chosen during the free trial', () => {
  const STRIPE_END = new Date(Math.floor(TRIAL_END.getTime() / 1000) * 1000);
  const chosen = (fields = {}) => subscribed('trialing', { subscription_first_paid_at: null, current_period_end: STRIPE_END, ...fields });

  it('works like a plan, says when the card is charged, and keeps the trial limits', () => {
    const now = plus(TRIAL_END, -20 * DAY);
    expect(billingOf(chosen(), now)).toMatchObject({ state: 'active', until: null, daysLeft: null, ending: false, firstChargeOn: STRIPE_END, readOnlyFrom: null });
    expect(onTrialLimits(chosen(), now)).toBe(true);
    // Also in the hour Stripe takes to charge, and in the days a first charge fails.
    const due = subscribed('active', { subscription_first_paid_at: null, current_period_end: plus(TRIAL_END, 30 * DAY) });
    expect(billingOf(due, plus(TRIAL_END, 1000))).toMatchObject({ state: 'active', firstChargeOn: null });
    expect(onTrialLimits(due, plus(TRIAL_END, 1000))).toBe(true);
    expect(onTrialLimits({ ...due, subscription_first_paid_at: PAID }, plus(TRIAL_END, 3_600_000))).toBe(false);
  });

  describe.each([
    ['set to stop when the trial ends', chosen({ cancel_at_period_end: true })],
    ['stopped at once', chosen({ subscription_status: 'canceled', current_period_end: plus(TRIAL_END, -20 * DAY) })],
    ['stopped by Stripe when the trial ended', chosen({ subscription_status: 'canceled', current_period_end: STRIPE_END })],
    ['stopped, its end on the very second of the trial\'s', chosen({ subscription_status: 'canceled', trial_ends_at: STRIPE_END, current_period_end: STRIPE_END })],
  ])('and cancelled before the first charge, %s', (_name, s) => {
    const ends = s.trial_ends_at;
    it.each([
      ['long before the end', plus(ends, -10 * DAY), 'trial'],
      ['a second before the end', plus(ends, -1000), 'trial'],
      ['a millisecond before the end', plus(ends, -1), 'trial'],
      ['at the end', ends, 'grace'],
      ['a second after the end', plus(ends, 1000), 'grace'],
      ['a second before the grace is over', plus(sameTimeDaysLater(ends, 7), -1000), 'grace'],
      ['when the grace is over', sameTimeDaysLater(ends, 7), 'read_only'],
      ['a second later', plus(sameTimeDaysLater(ends, 7), 1000), 'read_only'],
    ])('%s it is on its own trial again: %s', (_when, now, state) => {
      expect(billingOf(s, now)).toMatchObject({ state, ending: false, firstChargeOn: null });
      expect(onTrialLimits(s, now)).toBe(true);
    });
  });

  it('is still a subscription while Stripe has it, so a second one is refused', () => {
    expect(hasLiveSubscription(chosen({ cancel_at_period_end: true }))).toBe(true);
    expect(hasLiveSubscription(chosen({ subscription_status: 'canceled' }))).toBe(false);
  });

  it('a trial the owner gave by hand in Stripe, past the school\'s own, lasts as long as Stripe says', () => {
    const longer = plus(TRIAL_END, 30 * DAY);
    const s = chosen({ current_period_end: longer, cancel_at_period_end: true });
    expect(billingOf(s, plus(TRIAL_END, 10 * DAY))).toMatchObject({ state: 'active', ending: true, until: longer });
  });
});

describe('the trial limits', () => {
  it('stay until the first payment, and are lifted by it, by an exemption or by clearing the trial', () => {
    const now = plus(TRIAL_END, -DAY);
    expect(onTrialLimits(school(), now)).toBe(true);
    expect(onTrialLimits(school(), plus(GRACE_END, 300 * DAY))).toBe(true);
    expect(onTrialLimits(subscribed('active'), now)).toBe(false);
    expect(onTrialLimits(subscribed('active', { subscription_first_paid_at: null }), now)).toBe(true);
    expect(onTrialLimits(school({ billing_exempt: true }), now)).toBe(false);
    expect(onTrialLimits(school({ origin: 'founder' }), now)).toBe(false);
    expect(onTrialLimits(school({ trial_ends_at: null }), now)).toBe(false);
  });
});

describe('schools that were here before', () => {
  it('founder and exempt schools are exempt whatever else is on the row', () => {
    const everything = { trial_ends_at: at('2020-01-01T00:00:00Z'), stripe_subscription_id: 'sub_1', subscription_status: 'unpaid', past_due_since: at('2020-01-01T00:00:00Z') };
    const exempt = { state: 'exempt', until: null, daysLeft: null, ending: false, firstChargeOn: null, trialEndsAt: null, graceEndsAt: null, readOnlyFrom: null };
    expect(billingOf(school({ ...everything, origin: 'founder' }), new Date())).toEqual(exempt);
    expect(billingOf(school({ ...everything, billing_exempt: true }), new Date())).toEqual(exempt);
  });

  it('a row nobody can place is treated as one of them', () => {
    expect(billingStateOf({}, new Date())).toBe('exempt');
    expect(billingStateOf({ origin: null, subscription_status: 'canceled' }, new Date())).toBe('exempt');
  });
});

describe('over random schools', () => {
  // A small seeded generator (mulberry32), so a failure can be run again.
  const random = (seed) => () => {
    let t = (seed += 0x6D2B79F5);
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const STATUSES = [null, 'incomplete', 'incomplete_expired', 'trialing', 'active', 'past_due', 'canceled', 'unpaid', 'paused'];

  // The table of the design (section 3), read a second time and written the long way.
  function expected(s, now) {
    if (s.origin === 'founder' || s.billing_exempt) return 'exempt';
    const n = now.getTime();
    const trial = s.trial_ends_at && s.trial_ends_at.getTime();
    const onTrialClock = (none = 'exempt') => {
      if (!trial) return none;
      if (n < trial) return 'trial';
      return n < sameTimeDaysLater(s.trial_ends_at, 7).getTime() ? 'grace' : 'read_only';
    };
    switch (s.subscription_status) {
      case 'active': return 'active';
      case 'trialing': return s.cancel_at_period_end && trial && trial >= s.current_period_end.getTime() ? onTrialClock() : 'active';
      case 'past_due': return n <= sameTimeDaysLater(s.past_due_since, 7).getTime() ? 'past_due' : 'read_only';
      case 'canceled': case 'unpaid': case 'paused': {
        const paid = s.current_period_end.getTime();
        if (s.subscription_status === 'canceled' && !s.subscription_first_paid_at) return onTrialClock('read_only');
        if (n < paid) return 'active';
        return trial > paid ? onTrialClock() : 'read_only';
      }
      default: return onTrialClock();
    }
  }

  it.each([1, 2, 3, 4, 5])('agrees with the table, near every boundary (seed %i)', (seed) => {
    const next = random(seed);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const base = at('2027-01-01T00:00:00Z').getTime();
    const anyDate = () => new Date(base + Math.floor(next() * 400 * DAY));
    const seen = new Set();
    for (let i = 0; i < 1000; i += 1) {
      const status = pick(STATUSES);
      const s = school({
        origin: next() < 0.1 ? 'founder' : 'self_serve', billing_exempt: next() < 0.1, trial_ends_at: next() < 0.05 ? null : anyDate(),
        subscription_status: status, stripe_subscription_id: status && 'sub_1', current_period_end: status ? anyDate() : null,
        past_due_since: status === 'past_due' ? anyDate() : null, cancel_at_period_end: next() < 0.3,
        subscription_first_paid_at: status && status !== 'trialing' && next() < 0.8 ? anyDate() : null,
      });
      const edges = [s.trial_ends_at, s.current_period_end, s.past_due_since].filter(Boolean)
        .flatMap((d) => [d, sameTimeDaysLater(d, 7)]);
      const now = edges.length && next() < 0.8 ? plus(pick(edges), pick([-DAY, -3_600_000, -1, 0, 1, 3_600_000, DAY])) : anyDate();
      const b = billingOf(s, now);
      expect({ s, now, state: b.state }).toEqual({ s, now, state: expected(s, now) });
      seen.add(b.state);
      // What it says about itself holds together.
      if (['trial', 'grace', 'past_due'].includes(b.state)) {
        expect(b.until >= now).toBe(true);
        expect(Number.isInteger(b.daysLeft) && b.daysLeft >= 0).toBe(true);
        expect(b.ending).toBe(false);
      } else if (b.ending) {
        expect([b.state, b.until, b.daysLeft >= 0]).toEqual(['active', s.current_period_end, true]);
        expect(b.readOnlyFrom >= b.until).toBe(true);
      } else expect([b.until, b.daysLeft]).toEqual([null, null]);
      if (b.state === 'read_only') expect(b.readOnlyFrom <= now).toBe(true);
      else if (b.readOnlyFrom && !(b.state === 'active' && ['active', 'trialing'].includes(status))) expect(b.readOnlyFrom >= now).toBe(true);
    }
    expect([...seen].sort()).toEqual(['active', 'exempt', 'grace', 'past_due', 'read_only', 'trial']);
  });

  it('a school left alone only ever moves trial, grace, read-only, and never back', () => {
    const next = random(9);
    for (let i = 0; i < 40; i += 1) {
      const s = school({ trial_ends_at: new Date(at('2027-01-01T00:00:00Z').getTime() + Math.floor(next() * 400 * DAY)) });
      const order = ['trial', 'grace', 'read_only'];
      let was = 0;
      for (let h = -48; h < 24 * 10; h += 1) {
        const is = order.indexOf(billingStateOf(s, plus(s.trial_ends_at, h * 3_600_000)));
        expect(is).toBeGreaterThanOrEqual(was);
        was = is;
      }
      expect(was).toBe(2);
    }
  });
});
