// services/billing/checkout.js firstCharge: on which second the card of a school
// that chooses a plan is charged first. Stripe refuses the end of a free trial
// that is less than 48 hours off, so in the last two days it is charged at once.
const { firstCharge } = require('../../../../services/billing/checkout');

const TRIAL_END = new Date('2027-01-29T04:59:59.999Z'); // the end of January 28 in Toronto
const school = (fields = {}) => ({ origin: 'self_serve', billing_exempt: false, trial_ends_at: TRIAL_END, subscription_status: null, ...fields });
const left = (ms) => new Date(TRIAL_END.getTime() - ms);
const [MINUTE, HOUR] = [60_000, 3_600_000];

it.each([
  ['twenty days', 480 * HOUR, true],
  ['two days and what the request takes', 48 * HOUR + 5 * MINUTE, true],
  ['a millisecond less than that', 48 * HOUR + 5 * MINUTE - 1, false],
  ['two days, to the millisecond', 48 * HOUR, false],
  ['an hour', HOUR, false],
  ['nothing', 0, false],
  ['less than nothing', -HOUR, false],
])('%s left', (_name, ms, waits) => {
  expect(firstCharge(school(), left(ms))).toBe(waits ? Math.floor(TRIAL_END.getTime() / 1000) : null);
});

it('a school that is past its trial, or has paid before it was over, is charged at once', () => {
  expect(firstCharge(school({ trial_ends_at: new Date('2026-01-01T04:59:59.999Z') }), left(0))).toBeNull();
  const again = school({ stripe_subscription_id: 'sub_1', subscription_status: 'canceled', subscription_first_paid_at: new Date(), cancel_at_period_end: true, current_period_end: left(100 * HOUR) });
  expect(firstCharge(again, left(120 * HOUR))).toBeNull(); // still inside what it paid for
});
