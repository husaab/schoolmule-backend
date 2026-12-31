// services/billing/state.js: whether a school is on its trial, paying, late or
// read-only. Everything else asks this one function, so it is tested at every
// boundary, and against a second reading of the rules over random schools.
//
// The rule for every day SchoolMule names to a person ("by January 6"): it is a
// day in Toronto, the school works to the end of it, and what follows begins at
// the midnight after. The midnights here are worked out apart from the code.
const { billingStateOf, billingOf, hasLiveSubscription, onTrialLimits } = require('../../../../services/billing/state');

const DAY = 86_400_000;
const at = (iso) => new Date(iso);
const plus = (date, ms) => new Date(date.getTime() + ms);

const inToronto = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23',
});
const wall = (date) => { const p = Object.fromEntries(inToronto.formatToParts(date).map((x) => [x.type, x.value])); return { day: `${p.year}-${p.month}-${p.day}`, time: `${p.hour}:${p.minute}:${p.second}` }; };
const dayOf = (date) => wall(date).day;
const daysAfter = (day, n) => new Date(Date.parse(`${day}T12:00:00Z`) + n * DAY).toISOString().slice(0, 10);
/** Midnight at the start of a Toronto day: 4 or 5 in the morning in UTC, whichever it is that day. */
const midnight = (day) => ['04', '05'].map((h) => at(`${day}T${h}:00:00.000Z`)).find((d) => wall(d).time === '00:00:00' && dayOf(d) === day);
const lastMomentOf = (day) => plus(midnight(daysAfter(day, 1)), -1);

// The last moment of 28 January 2027 in Toronto.
const TRIAL_END = at('2027-01-29T04:59:59.999Z');
const GRACE_END = at('2027-02-05T04:59:59.999Z'); // of 4 February
const READ_ONLY = at('2027-02-05T05:00:00.000Z');
const school = (fields = {}) => ({
  origin: 'self_serve', billing_exempt: false, trial_ends_at: TRIAL_END, stripe_subscription_id: null, subscription_status: null, billing_first_paid_at: null,
  subscription_first_paid_at: null, current_period_end: null, cancel_at_period_end: false, past_due_since: null, ...fields,
});
const PAID = at('2026-12-01T00:00:00Z');
const EVER_PAID = { subscription_first_paid_at: PAID, billing_first_paid_at: PAID };
/** A school with a subscription that has been paid for at least once. */
const subscribed = (status, fields = {}) => school({ stripe_subscription_id: 'sub_1', subscription_status: status, ...EVER_PAID, ...fields });
/** One whose first charge has not gone through. */
const unpaid = (status, fields = {}) => subscribed(status, { subscription_first_paid_at: null, billing_first_paid_at: null, ...fields });

it('the midnights of this file are midnights (both offsets, and the days the clocks change)', () => {
  expect(midnight('2027-01-06')).toEqual(at('2027-01-06T05:00:00Z'));
  expect(midnight('2027-07-06')).toEqual(at('2027-07-06T04:00:00Z'));
  // Clocks go forward on 14 March 2027 and back on 7 November 2027, at two in the morning.
  expect([midnight('2027-03-14'), midnight('2027-03-15')]).toEqual([at('2027-03-14T05:00:00Z'), at('2027-03-15T04:00:00Z')]);
  expect([midnight('2027-11-07'), midnight('2027-11-08')]).toEqual([at('2027-11-07T04:00:00Z'), at('2027-11-08T05:00:00Z')]);
});

describe('without a subscription', () => {
  it.each([
    ['long before the end', plus(TRIAL_END, -20 * DAY), 'trial'],
    ['the last moment of its last day', TRIAL_END, 'trial'],
    ['the midnight after', plus(TRIAL_END, 1), 'grace'],
    ['the last moment of the grace\'s last day', GRACE_END, 'grace'],
    ['the midnight after that', READ_ONLY, 'read_only'],
    ['a year on', plus(READ_ONLY, 365 * DAY), 'read_only'],
  ])('%s', (_name, now, state) => expect(billingStateOf(school(), now)).toBe(state));

  it('says until when, the day by name, and how many Toronto days are left', () => {
    expect(billingOf(school(), at('2027-01-21T15:00:00Z'))).toEqual({
      state: 'trial', until: TRIAL_END, lastDay: '2027-01-28', daysLeft: 7, ending: false, firstChargeOn: null,
      trialEndsAt: TRIAL_END, graceEndsAt: GRACE_END, readOnlyFrom: READ_ONLY, cancelledBeforeStart: false, chooseAgainFrom: null,
    });
    // 11 p.m. on the 21st in Toronto is the 22nd in UTC: still 7 days left.
    expect(billingOf(school(), at('2027-01-22T04:00:00Z')).daysLeft).toBe(7);
    expect(billingOf(school(), at('2027-01-28T15:00:00Z')).daysLeft).toBe(0);
    expect(billingOf(school(), at('2027-01-30T15:00:00Z'))).toMatchObject({ state: 'grace', until: GRACE_END, lastDay: '2027-02-04', daysLeft: 5 });
    expect(billingOf(school(), plus(GRACE_END, DAY))).toMatchObject({ state: 'read_only', until: null, lastDay: null, daysLeft: null, readOnlyFrom: READ_ONLY });
  });

  it('a trial somebody set to end in the middle of a day lasts to the end of it', () => {
    const s = school({ trial_ends_at: at('2027-01-28T14:30:00Z') });
    expect(billingOf(s, at('2027-01-28T20:00:00Z'))).toMatchObject({ state: 'trial', until: TRIAL_END, lastDay: '2027-01-28', readOnlyFrom: READ_ONLY });
  });

  it('a first payment that never went through is no subscription', () => {
    for (const status of ['incomplete', 'incomplete_expired']) {
      expect(billingStateOf(unpaid(status), TRIAL_END)).toBe('trial');
      expect(billingStateOf(subscribed(status), READ_ONLY)).toBe('read_only');
    }
  });

  it("a school whose trial somebody cleared is on no clock, as the trial limits have always read it", () => {
    expect(billingStateOf(school({ trial_ends_at: null }), READ_ONLY)).toBe('exempt');
  });

  it.each([
    ['forward', '2027-03-10T04:59:59.999Z', '2027-03-17T03:59:59.999Z'],
    ['back', '2027-11-05T03:59:59.999Z', '2027-11-12T04:59:59.999Z'],
  ])('the grace ends with a Toronto day when the clocks go %s', (_name, trialEnd, graceEnd) => {
    const s = school({ trial_ends_at: at(trialEnd) });
    expect(billingOf(s, at(trialEnd)).graceEndsAt).toEqual(at(graceEnd));
    expect(billingStateOf(s, at(graceEnd))).toBe('grace');
    expect(billingStateOf(s, plus(at(graceEnd), 1))).toBe('read_only');
  });
});

describe('with a subscription', () => {
  const NOW = at('2027-05-05T16:00:00Z'); // noon; the trial is long over
  const END = at('2027-05-15T09:35:00Z'); // 5:35 in the morning, Stripe's own time
  const END_DAY = { until: at('2027-05-16T03:59:59.999Z'), lastDay: '2027-05-15', readOnlyFrom: at('2027-05-16T04:00:00.000Z') };

  it.each(['active', 'trialing'])('%s is active, whatever the dates say', (status) => {
    for (const end of [END, plus(NOW, -10 * DAY), null]) {
      expect(billingOf(subscribed(status, { current_period_end: end }), NOW)).toMatchObject({ state: 'active', until: null, lastDay: null, daysLeft: null, ending: false, readOnlyFrom: null });
    }
  });

  it('active and set to stop: still active, and says when the plan ends', () => {
    const s = subscribed('active', { current_period_end: END, cancel_at_period_end: true });
    expect(billingOf(s, NOW)).toMatchObject({ state: 'active', ending: true, daysLeft: 10, ...END_DAY });
    // Until Stripe says it ended.
    expect(billingOf(s, plus(END, 2 * DAY))).toMatchObject({ state: 'active', ending: true, daysLeft: 0, ...END_DAY });
    // Ends before the trial does: the plan ends then, the school is not read-only yet.
    const trialAfter = at('2027-05-21T03:59:59.999Z');
    expect(billingOf({ ...s, trial_ends_at: trialAfter }, NOW)).toMatchObject({ ending: true, until: END_DAY.until, lastDay: '2027-05-15', readOnlyFrom: at('2027-05-28T04:00:00.000Z') });
    expect(billingOf({ ...s, current_period_end: null }, NOW)).toMatchObject({ state: 'active', ending: false, until: null });
  });

  it('"Your plan ends on May 15": it works all of May 15, though Stripe ends it that morning', () => {
    const s = subscribed('canceled', { current_period_end: END, cancel_at_period_end: true });
    for (const now of [NOW, END, plus(END, 1), END_DAY.until]) expect(billingOf(s, now)).toMatchObject({ state: 'active', ending: true, ...END_DAY });
    expect(billingOf(s, END_DAY.readOnlyFrom)).toMatchObject({ state: 'read_only', ending: false, until: null, lastDay: null, readOnlyFrom: END_DAY.readOnlyFrom });
  });

  it('cancelled at once, with no day named to anybody, it is over at once', () => {
    const s = subscribed('canceled', { current_period_end: END });
    expect(billingStateOf(s, plus(END, -1))).toBe('active');
    expect(billingOf(s, END)).toMatchObject({ state: 'read_only', readOnlyFrom: END });
  });

  it.each(['unpaid', 'paused'])('%s: to the end of the last day that was paid for', (status) => {
    const s = subscribed(status, { current_period_end: END });
    expect(billingOf(s, END_DAY.until)).toMatchObject({ state: 'active', ending: true, daysLeft: 0, ...END_DAY });
    expect(billingStateOf(s, END_DAY.readOnlyFrom)).toBe('read_only');
    expect(billingStateOf(subscribed(status), NOW)).toBe('read_only');
  });

  describe('a late payment: "Update your card by May 9"', () => {
    const LAST = at('2027-05-10T03:59:59.999Z');
    it.each([
      ['a second after midnight', '2027-05-02T04:00:01Z'],
      ['five in the morning', '2027-05-02T09:00:00Z'],
      ['a second before midnight', '2027-05-03T03:59:59Z'],
    ])('failed %s on May 2, it works all of May 9 and not a moment after', (_name, since) => {
      const s = subscribed('past_due', { past_due_since: at(since), current_period_end: plus(NOW, 300 * DAY) });
      expect(billingOf(s, NOW)).toMatchObject({ state: 'past_due', until: LAST, lastDay: '2027-05-09', daysLeft: 4, readOnlyFrom: plus(LAST, 1) });
      expect(billingStateOf(s, LAST)).toBe('past_due');
      expect(billingOf(s, plus(LAST, 1))).toMatchObject({ state: 'read_only', readOnlyFrom: plus(LAST, 1) });
    });

    it.each([
      ['forward', '2027-03-08T10:00:00Z', '2027-03-15', '2027-03-16T03:59:59.999Z'],
      ['forward, on the day itself', '2027-03-07T10:00:00Z', '2027-03-14', '2027-03-15T03:59:59.999Z'],
      ['back', '2027-11-01T10:00:00Z', '2027-11-08', '2027-11-09T04:59:59.999Z'],
      ['back, on the day itself', '2027-10-31T10:00:00Z', '2027-11-07', '2027-11-08T04:59:59.999Z'],
    ])('also when the clocks go %s', (_name, since, lastDay, last) => {
      const s = subscribed('past_due', { past_due_since: at(since) });
      expect(billingOf(s, at(since))).toMatchObject({ lastDay, until: at(last), daysLeft: 7 });
      expect([billingStateOf(s, at(last)), billingStateOf(s, plus(at(last), 1))]).toEqual(['past_due', 'read_only']);
    });

    // Stripe may stop trying the card before those days are over, and end the plan. The day was named all the same.
    it.each(['canceled', 'unpaid'])('still holds when Stripe gives up on the card sooner (%s)', (status) => {
      const s = subscribed(status, { past_due_since: at('2027-05-02T09:00:00Z'), current_period_end: at('2027-05-02T08:00:00Z') });
      expect(billingOf(s, NOW)).toMatchObject({ state: 'active', ending: true, until: LAST, lastDay: '2027-05-09', readOnlyFrom: plus(LAST, 1) });
      expect(billingStateOf(s, plus(LAST, 1))).toBe('read_only');
    });

    it('and for a first charge that failed the hour after the trial: the later of that day and the grace\'s', () => {
      // The trial ended with January 28; the card was refused at one in the morning, "by February 5".
      const s = unpaid('canceled', { past_due_since: at('2027-01-29T06:00:00Z'), current_period_end: TRIAL_END });
      expect(billingOf(s, at('2027-02-01T15:00:00Z'))).toMatchObject({ state: 'grace', lastDay: '2027-02-05', graceEndsAt: lastMomentOf('2027-02-05'), readOnlyFrom: midnight('2027-02-06') });
      expect([billingStateOf(s, lastMomentOf('2027-02-05')), billingStateOf(s, midnight('2027-02-06'))]).toEqual(['grace', 'read_only']);
    });

    it('nobody dated yet does not lock a school out', () => {
      expect(billingOf(subscribed('past_due'), NOW)).toMatchObject({ state: 'past_due', until: null, lastDay: null, readOnlyFrom: null });
    });
  });

  it('a subscription that ended does not take away trial days given since', () => {
    const s = subscribed('canceled', { current_period_end: plus(NOW, -30 * DAY), trial_ends_at: lastMomentOf('2027-05-15') });
    expect(billingOf(s, NOW)).toMatchObject({ state: 'trial', lastDay: '2027-05-15' });
    expect(billingStateOf(s, midnight('2027-05-16'))).toBe('grace');
    expect(billingStateOf(s, lastMomentOf('2027-05-22'))).toBe('grace');
    expect(billingStateOf(s, midnight('2027-05-23'))).toBe('read_only');
  });

  it('a school that paid in its trial and stopped gets no second grace', () => {
    const s = subscribed('canceled', { current_period_end: plus(TRIAL_END, 3 * DAY), cancel_at_period_end: true });
    expect(billingStateOf(s, lastMomentOf('2027-01-31'))).toBe('active');
    expect(billingStateOf(s, midnight('2027-02-01'))).toBe('read_only');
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
  const chosen = (fields = {}) => unpaid('trialing', { current_period_end: STRIPE_END, ...fields });

  it('works like a plan, says when the card is charged, and keeps the trial limits', () => {
    const now = plus(TRIAL_END, -20 * DAY);
    expect(billingOf(chosen(), now)).toMatchObject({ state: 'active', until: null, daysLeft: null, ending: false, firstChargeOn: STRIPE_END, readOnlyFrom: null, cancelledBeforeStart: false });
    expect(onTrialLimits(chosen(), now)).toBe(true);
    // Also in the hour Stripe takes to charge, and in the days a first charge fails.
    const due = unpaid('active', { current_period_end: plus(TRIAL_END, 30 * DAY) });
    expect(billingOf(due, plus(TRIAL_END, 1000))).toMatchObject({ state: 'active', firstChargeOn: null });
    expect(onTrialLimits(due, plus(TRIAL_END, 1000))).toBe(true);
    expect(onTrialLimits({ ...due, ...EVER_PAID }, plus(TRIAL_END, 3_600_000))).toBe(false);
  });

  describe.each([
    ['set to stop when the trial ends', chosen({ cancel_at_period_end: true })],
    ['stopped at once', chosen({ subscription_status: 'canceled', current_period_end: plus(TRIAL_END, -20 * DAY) })],
    ['stopped by Stripe when the trial ended', chosen({ subscription_status: 'canceled', cancel_at_period_end: true })],
    ['stopped, its end on the very second of the trial\'s', chosen({ subscription_status: 'canceled', trial_ends_at: STRIPE_END })],
  ])('and cancelled before the first charge, %s', (_name, s) => {
    it.each([
      ['long before the end', plus(TRIAL_END, -10 * DAY), 'trial'],
      ['a second before the end', plus(TRIAL_END, -1000), 'trial'],
      ['the last moment', TRIAL_END, 'trial'],
      ['the midnight after', plus(TRIAL_END, 1), 'grace'],
      ['the last moment of the grace', GRACE_END, 'grace'],
      ['the midnight after that', READ_ONLY, 'read_only'],
    ])('%s it is on its own trial again: %s', (_when, now, state) => {
      expect(billingOf(s, now)).toMatchObject({ state, ending: false, firstChargeOn: null });
      expect(onTrialLimits(s, now)).toBe(true);
    });
  });

  it('while Stripe still has that subscription it says so, and from which day a plan can be chosen again', () => {
    const now = plus(TRIAL_END, -5 * DAY);
    expect(billingOf(chosen({ cancel_at_period_end: true }), now)).toMatchObject({ state: 'trial', cancelledBeforeStart: true, chooseAgainFrom: '2027-01-29' });
    // It has none any more; it never cancelled; it has paid.
    for (const s of [chosen({ subscription_status: 'canceled', cancel_at_period_end: true }), chosen(), subscribed('active', { cancel_at_period_end: true, current_period_end: STRIPE_END }), school()]) {
      expect(billingOf(s, now)).toMatchObject({ cancelledBeforeStart: false, chooseAgainFrom: null });
    }
  });

  it('is still a subscription while Stripe has it, so a second one is refused', () => {
    expect(hasLiveSubscription(chosen({ cancel_at_period_end: true }))).toBe(true);
    expect(hasLiveSubscription(chosen({ subscription_status: 'canceled' }))).toBe(false);
  });

  it('a trial the owner gave by hand in Stripe, past the school\'s own, lasts as long as Stripe says', () => {
    const s = chosen({ current_period_end: at('2027-02-28T17:00:00Z'), cancel_at_period_end: true });
    expect(billingOf(s, at('2027-02-10T17:00:00Z'))).toMatchObject({ state: 'active', ending: true, lastDay: '2027-02-28', cancelledBeforeStart: true });
  });
});

describe('the trial limits', () => {
  it('stay until the first payment, and are lifted by it, by an exemption or by clearing the trial', () => {
    const now = plus(TRIAL_END, -DAY);
    expect(onTrialLimits(school(), now)).toBe(true);
    expect(onTrialLimits(school(), plus(GRACE_END, 300 * DAY))).toBe(true);
    expect(onTrialLimits(subscribed('active'), now)).toBe(false);
    expect(onTrialLimits(unpaid('active'), now)).toBe(true);
    expect(onTrialLimits(school({ billing_exempt: true }), now)).toBe(false);
    expect(onTrialLimits(school({ origin: 'founder' }), now)).toBe(false);
    expect(onTrialLimits(school({ trial_ends_at: null }), now)).toBe(false);
  });

  it('never come back to a school that has paid, and never leave one that has not', () => {
    const now = at('2027-05-05T16:00:00Z');
    for (const status of ['past_due', 'unpaid', 'paused', 'canceled', 'active', 'trialing']) {
      const late = { past_due_since: plus(now, -2 * DAY), current_period_end: plus(now, -DAY) };
      expect([status, onTrialLimits(subscribed(status, late), now)]).toEqual([status, false]);
      expect([status, onTrialLimits(unpaid(status, late), now)]).toEqual([status, true]);
    }
    // It paid once, stopped, and has just chosen a plan again: a new subscription, not charged yet.
    expect(onTrialLimits(unpaid('trialing', { billing_first_paid_at: PAID }), now)).toBe(false);
  });
});

describe('schools that were here before', () => {
  it('founder and exempt schools are exempt whatever else is on the row', () => {
    const everything = { trial_ends_at: at('2020-01-01T00:00:00Z'), stripe_subscription_id: 'sub_1', subscription_status: 'unpaid', past_due_since: at('2020-01-01T00:00:00Z') };
    const exempt = {
      state: 'exempt', until: null, lastDay: null, daysLeft: null, ending: false, firstChargeOn: null, trialEndsAt: null, graceEndsAt: null, readOnlyFrom: null,
      cancelledBeforeStart: false, chooseAgainFrom: null,
    };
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
  const over = (date, n = 0) => midnight(daysAfter(dayOf(date), n + 1)).getTime();

  // The table of the design (section 3) and the rule of the named day, read a second time and written the long way.
  function expected(s, now) {
    if (s.origin === 'founder' || s.billing_exempt) return 'exempt';
    const n = now.getTime();
    const status = s.subscription_status;
    const stopped = ['canceled', 'unpaid', 'paused'].includes(status);
    const fixBy = s.past_due_since ? over(s.past_due_since, 7) : 0;
    const onTrialClock = (none, alsoTo = 0) => {
      if (!s.trial_ends_at) return none;
      if (n < over(s.trial_ends_at)) return 'trial';
      return n < Math.max(over(s.trial_ends_at, 7), alsoTo) ? 'grace' : 'read_only';
    };
    if (stopped && !s.subscription_first_paid_at && s.trial_ends_at) return onTrialClock(null, fixBy);
    if (stopped) {
      const atOnce = status === 'canceled' && !s.cancel_at_period_end;
      const ends = Math.max(atOnce ? s.current_period_end.getTime() : over(s.current_period_end), fixBy);
      if (n < ends) return 'active';
      return s.trial_ends_at && over(s.trial_ends_at) > ends ? onTrialClock() : 'read_only';
    }
    if (status === 'active') return 'active';
    if (status === 'trialing') return s.cancel_at_period_end && s.trial_ends_at && over(s.trial_ends_at) > s.current_period_end.getTime() ? onTrialClock() : 'active';
    if (status === 'past_due') return n < fixBy ? 'past_due' : 'read_only';
    return onTrialClock('exempt');
  }

  // Around the days the clocks change as often as not, and around midnight as often as not.
  const dates = (next) => {
    const bases = ['2027-01-01', '2027-03-14', '2027-11-07', '2027-12-31'];
    return () => {
      const day = daysAfter(bases[Math.floor(next() * bases.length)], Math.floor(next() * 24) - 12);
      const ms = next() < 0.5 ? [-1000, -1, 0, 1, 1000][Math.floor(next() * 5)] : Math.floor(next() * DAY);
      return plus(midnight(day), ms);
    };
  };
  const anySchool = (next, anyDate) => {
    const status = STATUSES[Math.floor(next() * STATUSES.length)];
    const paid = status && status !== 'trialing' && next() < 0.7 ? anyDate() : null;
    return school({
      origin: next() < 0.05 ? 'founder' : 'self_serve', billing_exempt: next() < 0.05, trial_ends_at: next() < 0.05 ? null : anyDate(),
      subscription_status: status, stripe_subscription_id: status && 'sub_1', current_period_end: status ? anyDate() : null,
      past_due_since: status === 'past_due' || (['canceled', 'unpaid'].includes(status) && next() < 0.4) ? anyDate() : null, cancel_at_period_end: next() < 0.4,
      subscription_first_paid_at: paid, billing_first_paid_at: paid,
    });
  };

  it.each([1, 2, 3, 4, 5])('agrees with the table, near every boundary (seed %i)', (seed) => {
    const next = random(seed);
    const anyDate = dates(next);
    const pick = (list) => list[Math.floor(next() * list.length)];
    const seen = new Set();
    for (let i = 0; i < 1000; i += 1) {
      const s = anySchool(next, anyDate);
      const edges = [s.trial_ends_at, s.current_period_end, s.past_due_since].filter(Boolean).flatMap((d) => [d, new Date(over(d)), new Date(over(d, 7))]);
      const now = edges.length && next() < 0.8 ? plus(pick(edges), pick([-DAY, -3_600_000, -1, 0, 1, 3_600_000, DAY])) : anyDate();
      const b = billingOf(s, now);
      expect({ s, now, state: b.state }).toEqual({ s, now, state: expected(s, now) });
      seen.add(b.state);
      // What it says about itself holds together.
      expect([b.until === null, b.lastDay === null]).toEqual([b.daysLeft === null, b.daysLeft === null]);
      if (b.until) {
        expect(dayOf(b.until)).toBe(b.lastDay);
        expect(Number.isInteger(b.daysLeft) && b.daysLeft >= 0).toBe(true);
      } else expect(['exempt', 'read_only', 'active']).toContain(b.state);
      if (b.ending) expect(b.state).toBe('active');
      if (b.state === 'read_only') expect(b.readOnlyFrom <= now).toBe(true);
      if (b.cancelledBeforeStart) expect([s.subscription_status, s.cancel_at_period_end, b.chooseAgainFrom]).toEqual(['trialing', true, daysAfter(dayOf(s.current_period_end), 1)]);
    }
    expect([...seen].sort()).toEqual(['active', 'exempt', 'grace', 'past_due', 'read_only', 'trial']);
  });

  // The promise itself: a day that was named to somebody at any time is a day the school works, to its last
  // moment, and read-only begins at the midnight that was given. Only Stripe, or the owner, ending a plan at once
  // names no day.
  it.each([11, 12, 13])('works all of every day it names, and stops at the midnight it gave (seed %i)', (seed) => {
    const next = random(seed);
    const anyDate = dates(next);
    let named = 0;
    for (let i = 0; i < 1500; i += 1) {
      const s = anySchool(next, anyDate);
      const b = billingOf(s, anyDate());
      const atOnce = s.subscription_status === 'canceled' && !s.cancel_at_period_end;
      // (Ended at once is never still to come; here it can be.)
      if (b.lastDay && !(b.ending && atOnce && +b.until === +s.current_period_end)) {
        named += 1;
        expect(b.until).toEqual(lastMomentOf(b.lastDay));
        for (const moment of [midnight(b.lastDay), plus(midnight(b.lastDay), 12 * 3_600_000), lastMomentOf(b.lastDay)]) {
          expect({ s, moment, state: billingStateOf(s, moment) }).not.toMatchObject({ state: 'read_only' });
        }
      }
      if (b.readOnlyFrom && b.state !== 'read_only' && b.state !== 'exempt') {
        const { readOnlyFrom } = b;
        expect({ s, at: billingStateOf(s, plus(readOnlyFrom, -1)) }).not.toMatchObject({ at: 'read_only' });
        // A plan that is still going on waits for Stripe to say it has ended.
        if (!['active', 'trialing'].includes(s.subscription_status) || b.state !== 'active') expect(billingStateOf(s, readOnlyFrom)).toBe('read_only');
        if (!atOnce) expect(wall(readOnlyFrom).time).toBe('00:00:00');
      }
    }
    expect(named).toBeGreaterThan(400);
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
