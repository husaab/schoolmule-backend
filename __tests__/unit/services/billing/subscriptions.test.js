// services/billing/subscriptions.js, the pure part: what is kept of a Stripe
// subscription. The rest runs against the database in billingWebhook.routes.test.js.
const { columnsOf } = require('../../../../services/billing/subscriptions');

const sec = (iso) => Date.parse(iso) / 1000;
const START = '2027-03-01T15:00:00.000Z';
const END = '2028-03-01T15:00:00.000Z';
const NO_ROW = { stripe_subscription_id: null, subscription_status: null, current_period_end: null };

const price = (fields = {}) => ({ id: 'price_1', lookup_key: 'schoolmule_medium_year', unit_amount: 179000, metadata: {}, recurring: { interval: 'year', interval_count: 1 }, ...fields });
const invoice = (status, billing_reason = 'subscription_cycle') => ({ id: 'in_1', status, billing_reason });
const sub = (status, fields = {}) => ({
  id: 'sub_1', status, cancel_at_period_end: false, cancel_at: null, ended_at: null, trial_end: null, pause_collection: null, customer: { id: 'cus_1' }, latest_invoice: invoice('paid'),
  items: { data: [{ current_period_start: sec(START), current_period_end: sec(END), quantity: 1, price: price(fields.price) }] }, discounts: [], ...fields,
});
const paidTo = (s, row = NO_ROW) => columnsOf(s, row).current_period_end.toISOString();

describe('what is kept of a subscription', () => {
  it('its plan and interval from the price, its status, renewal date and customer', () => {
    expect(columnsOf(sub('active'), NO_ROW)).toEqual({
      plan: 'medium', billing_interval: 'year', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1',
      subscription_status: 'active', subscription_ended_at: null, current_period_end: new Date(END), cancel_at_period_end: false,
      subscription_amount_cents: 179000, subscription_interval: 'year', subscription_discount_note: null, paid: true,
      billing_paid_to: new Date(END), keepLate: false,
    });
  });

  it('a price of ours whose lookup key moved to a newer one is known by its label; any other is custom', () => {
    const planOf = (p) => { const c = columnsOf(sub('active', { price: p }), NO_ROW); return [c.plan, c.billing_interval]; };
    expect(planOf({ lookup_key: null, metadata: { plan: 'small' }, recurring: { interval: 'month', interval_count: 1 } })).toEqual(['small', 'month']);
    expect(planOf({ lookup_key: null, recurring: { interval: 'month', interval_count: 1 } })).toEqual(['custom', 'month']);
    expect(planOf({ lookup_key: 'something_else', metadata: { plan: 'huge' }, recurring: { interval: 'year', interval_count: 1 } })).toEqual(['custom', 'year']);
    expect(planOf({ lookup_key: null, recurring: { interval: 'month', interval_count: 3 } })).toEqual(['custom', null]);
    expect(planOf({ lookup_key: null, recurring: null })).toEqual(['custom', null]);
  });

  it('is set to stop either way Stripe says it', () => {
    expect(columnsOf(sub('active', { cancel_at_period_end: true }), NO_ROW).cancel_at_period_end).toBe(true);
    expect(columnsOf(sub('active', { cancel_at: sec(END) }), NO_ROW).cancel_at_period_end).toBe(true); // what the portal does
    expect(columnsOf(sub('active', { cancel_at: sec('2027-09-01T00:00:00Z') }), NO_ROW).cancel_at_period_end).toBe(true);
    // On a day before the period is over: that day, whatever is paid for after it.
    const EARLY = '2027-05-09T10:00:00.000Z';
    expect(columnsOf(sub('active', { cancel_at: sec(EARLY) }), NO_ROW)).toMatchObject({ cancel_at_period_end: true, current_period_end: new Date(EARLY) });
    // More than a period away: it renews first, and says nothing until then.
    expect(columnsOf(sub('active', { cancel_at: sec(END) + 1 }), NO_ROW).cancel_at_period_end).toBe(false);
  });

  it('something is kept even when Stripe names no item', () => {
    expect(columnsOf(sub('active', { items: { data: [] } }), NO_ROW)).toMatchObject({ plan: 'custom', billing_interval: null, current_period_end: null });
  });
});

// What the school is really charged, which our own prices can't say once they change.
describe('what it costs, as Stripe has it', () => {
  const charged = (fields, now) => { const c = columnsOf(sub('active', fields), NO_ROW, now); return [c.subscription_amount_cents, c.subscription_interval, c.subscription_discount_note]; };
  const item = (p, quantity = 1) => ({ current_period_start: sec(START), current_period_end: sec(END), quantity, price: price(p) });
  const coupon = (fields) => ({ discounts: [{ id: 'di_1', end: null, source: { type: 'coupon', coupon: { duration: 'forever', percent_off: null, amount_off: null, name: null, ...fields } } }] });

  it("the price's own amount, whatever our list says today", () => {
    expect(charged({ price: { unit_amount: 9900, recurring: { interval: 'month', interval_count: 1 } } })).toEqual([9900, 'month', null]);
    expect(charged({ price: { lookup_key: null, unit_amount: 45150, recurring: { interval: 'month', interval_count: 1 } } })).toEqual([45150, 'month', null]);
  });

  it('times how many, and all of its lines when they are charged together', () => {
    expect(charged({ items: { data: [item({}, 3)] } })).toEqual([537000, 'year', null]);
    expect(charged({ items: { data: [item({}), item({ unit_amount: 1000 }, 2)] } })).toEqual([181000, 'year', null]);
  });

  it('nothing is said that Stripe does not say in cents', () => {
    expect(charged({ price: { unit_amount: null } })).toEqual([null, 'year', null]);
    expect(charged({ items: { data: [] } })).toEqual([null, null, null]);
    expect(charged({ items: { data: [item({}), item({ recurring: { interval: 'month', interval_count: 1 } })] } })).toEqual([null, null, null]);
  });

  it('a longer cycle is not passed off as a month', () => {
    expect(charged({ price: { recurring: { interval: 'month', interval_count: 3 } } })).toEqual([179000, '3 months', null]);
  });

  it.each([
    [{ percent_off: 20 }, '20% off'],
    [{ percent_off: 12.5, duration: 'repeating', duration_in_months: 3 }, '12.5% off for 3 months'],
    [{ percent_off: 50, duration: 'repeating', duration_in_months: 1 }, '50% off for 1 month'],
    [{ amount_off: 2000, currency: 'cad' }, '$20 off'],
    [{ amount_off: 1950, currency: 'cad', duration: 'once' }, '$19.50 off the first payment'],
    [{ name: 'Founding school' }, 'Founding school'],
    [{}, null],
  ])('a coupon of %j reads "%s", and the amount stays the price before it', (fields, note) => {
    expect(charged(coupon(fields))).toEqual([179000, 'year', note]);
  });

  it('every coupon it has, and none that has run out', () => {
    const [first] = coupon({ percent_off: 20 }).discounts;
    const [second] = coupon({ amount_off: 500, currency: 'cad' }).discounts;
    const now = new Date('2027-06-01T00:00:00Z');
    expect(charged({ discounts: [first, second] }, now)[2]).toBe('20% off, $5 off');
    expect(charged({ discounts: [{ ...first, end: sec('2027-05-31T00:00:00Z') }, { ...second, end: sec('2027-06-02T00:00:00Z') }] }, now)[2]).toBe('$5 off');
    expect(charged({ discounts: ['di_not_expanded'] }, now)[2]).toBeNull();
  });
});

// Stripe moves the period on when it sends the renewal invoice, paid or not. A
// year nobody paid for must not be a free year.
describe('until when it is paid for, once it has stopped', () => {
  const PAST_DUE = { stripe_subscription_id: 'sub_1', subscription_status: 'past_due', current_period_end: new Date(END) };

  it.each(['canceled', 'unpaid', 'paused'])('%s with its period paid: the end of it', (status) => {
    expect(paidTo(sub(status))).toBe(END);
    expect(paidTo(sub(status, { latest_invoice: invoice('paid', 'subscription_create') }))).toBe(END);
  });

  it.each(['open', 'draft', 'uncollectible', 'void'])('its own invoice %s: only to where the period began', (status) => {
    for (const stopped of ['canceled', 'unpaid', 'paused']) expect(paidTo(sub(stopped, { latest_invoice: invoice(status) }), PAST_DUE)).toBe(START);
  });

  it('an unpaid extra on top of a paid period takes nothing away', () => {
    expect(paidTo(sub('canceled', { latest_invoice: invoice('open', 'subscription_update') }), { ...PAST_DUE, subscription_status: 'active' })).toBe(END);
  });

  it("changing plan while a payment is owed doesn't pay for the period", () => {
    const changed = sub('canceled', { latest_invoice: invoice('paid', 'subscription_update') });
    expect(paidTo(changed, PAST_DUE)).toBe(START);
    // And a later event about the same subscription doesn't forget it.
    expect(paidTo(changed, { ...PAST_DUE, subscription_status: 'canceled', current_period_end: new Date(START) })).toBe(START);
  });

  it('an unpaid subscription whose periods go on stays where it was last paid to', () => {
    const later = { data: [{ current_period_start: sec('2028-03-01T15:00:00Z'), current_period_end: sec('2029-03-01T15:00:00Z'), price: price() }] };
    const row = { ...PAST_DUE, subscription_status: 'unpaid', current_period_end: new Date(START) };
    expect(paidTo(sub('unpaid', { items: later, latest_invoice: invoice('draft') }), row)).toBe(START);
  });

  it('paying the old invoice after all gives the period back, while the subscription is there', () => {
    const row = { ...PAST_DUE, subscription_status: 'unpaid', current_period_end: new Date(START) };
    expect(paidTo(sub('unpaid'), row)).toBe(END);
  });

  it('cancelled at once, it ends at once, whatever was paid; at its period end, then', () => {
    const CUT = '2027-06-15T12:00:00.000Z';
    expect(paidTo(sub('canceled', { ended_at: sec(CUT) }))).toBe(CUT);
    expect(paidTo(sub('canceled', { ended_at: sec(END) }))).toBe(END);
    expect(paidTo(sub('canceled', { ended_at: sec(END) + 5 }))).toBe(END);
    // Given up on by Stripe weeks into a period nobody paid for: to where that began, not to when it gave up.
    expect(paidTo(sub('canceled', { ended_at: sec(CUT), latest_invoice: invoice('open') }), PAST_DUE)).toBe(START);
    // Only a cancelled one has ended.
    expect(paidTo(sub('unpaid', { ended_at: sec(CUT) }))).toBe(END);
  });

  it("another subscription's debts are not this one's", () => {
    expect(paidTo(sub('canceled', { latest_invoice: null }), { ...PAST_DUE, stripe_subscription_id: 'sub_0' })).toBe(END);
  });
});

describe('collection paused by hand in Stripe', () => {
  const paused = (fields) => columnsOf(sub('active', { pause_collection: { behavior: 'void', resumes_at: null }, ...fields }), NO_ROW);

  it('collects nothing, so it is kept as paused: to the end of what was paid for', () => {
    expect(paused()).toMatchObject({ subscription_status: 'paused', current_period_end: new Date(END) });
  });

  it.each(['draft', 'uncollectible', 'void'])('and no further: the next period, its invoice %s, is not paid for', (status) => {
    expect(paused({ latest_invoice: invoice(status) })).toMatchObject({ subscription_status: 'paused', current_period_end: new Date(START) });
  });

  it('says nothing about one that owes, or has not been charged yet', () => {
    for (const status of ['past_due', 'trialing']) expect(columnsOf(sub(status, { pause_collection: { behavior: 'void' } }), NO_ROW).subscription_status).toBe(status);
  });
});

// Stripe makes an invoice of $0 when a trial begins, and tries the card about
// an hour after the trial ends: neither the invoice nor "active" is a payment.
describe('whether it has been paid for', () => {
  const paid = (status, fields) => columnsOf(sub(status, fields), NO_ROW).paid;
  const TRIAL = { trial_end: sec(START) };

  it.each([
    ['chosen in the free trial', 'trialing', { ...TRIAL, latest_invoice: invoice('paid', 'subscription_create') }, false],
    ['the trial just ended, no invoice yet', 'active', { ...TRIAL, latest_invoice: invoice('paid', 'subscription_create') }, false],
    ['the first invoice is there and not charged', 'active', { ...TRIAL, latest_invoice: invoice('draft') }, false],
    ['the first charge failed', 'past_due', { ...TRIAL, latest_invoice: invoice('open') }, false],
    ['the first charge went through', 'active', { ...TRIAL, latest_invoice: invoice('paid') }, true],
    ['paid at checkout', 'active', { latest_invoice: invoice('paid', 'subscription_create') }, true],
    ['the first payment never went through', 'incomplete', { latest_invoice: invoice('open', 'subscription_create') }, false],
    ['active, and changed since', 'active', { latest_invoice: invoice('open', 'subscription_update') }, true],
    ['changed before the first charge, the change not paid', 'active', { ...TRIAL, latest_invoice: invoice('open', 'subscription_update') }, false],
    ['changed before the first charge, for nothing', 'active', { ...TRIAL, latest_invoice: { ...invoice('paid', 'subscription_update'), amount_paid: 0 } }, false],
    ['changed after its trial, and the change paid', 'active', { ...TRIAL, latest_invoice: { ...invoice('paid', 'subscription_update'), amount_paid: 4200 } }, true],
    ['changed during the trial', 'trialing', { ...TRIAL, latest_invoice: invoice('paid', 'subscription_update') }, false],
    ['a renewal that failed', 'past_due', { latest_invoice: invoice('open') }, false],
  ])('%s', (_name, status, fields, expected) => expect(paid(status, fields)).toBe(expected));
});

describe('to when it was paid for, whatever period Stripe has moved on to', () => {
  const paidUntil = (status, fields, row) => columnsOf(sub(status, fields), row).billing_paid_to?.toISOString() ?? null;
  const BEFORE = { ...NO_ROW, billing_paid_to: new Date(START) };

  it.each([
    ['paid', 'active', { latest_invoice: invoice('paid') }, NO_ROW, END],
    ['a renewal that failed: to where the last paid period ended', 'past_due', { latest_invoice: invoice('open') }, BEFORE, START],
    ['a first charge that failed: never', 'past_due', { trial_end: sec(START), latest_invoice: invoice('open') }, NO_ROW, null],
    ['chosen in the free trial: never', 'trialing', { trial_end: sec(END), latest_invoice: invoice('paid', 'subscription_create') }, NO_ROW, null],
    ['the trial just over, the card not tried yet: never', 'active', { trial_end: sec(START), latest_invoice: invoice('draft') }, NO_ROW, null],
    ['given up on after a paid period', 'canceled', { ended_at: sec(END) - 86_400, latest_invoice: invoice('open') }, BEFORE, START],
    ['a new plan, not charged yet, after an older one', 'trialing', { trial_end: sec(END) }, BEFORE, START],
  ])('%s', (_name, status, fields, row, expected) => expect(paidUntil(status, fields, row)).toBe(expected));

  it('one ended at once was paid to then, and no further', () => {
    const CUT = '2027-06-15T12:00:00.000Z';
    expect(paidUntil('canceled', { ended_at: sec(CUT) }, { ...NO_ROW, billing_paid_to: new Date(END) })).toBe(CUT);
  });
});

describe('how it ended', () => {
  const PAST_DUE = { stripe_subscription_id: 'sub_1', subscription_status: 'past_due', current_period_end: new Date(END) };
  const kept = (fields) => columnsOf(sub('canceled', fields), NO_ROW);

  it.each([
    ['at the end of its period', { ended_at: sec(END), cancel_at_period_end: true }, true],
    ['at the end of its period, a few seconds late', { ended_at: sec(END) + 40, cancel_at: sec(END) }, true],
    ['on the day that was set', { ended_at: sec('2027-05-09T10:00:00Z'), cancel_at: sec('2027-05-09T10:00:00Z') }, true],
    ['at once', { ended_at: sec('2027-05-09T10:00:00Z') }, false],
    ['at once, though it was to end later', { ended_at: sec('2027-05-09T10:00:00Z'), cancel_at_period_end: true }, false],
  ])('%s: a day was named for it, or not', (_name, fields, planned) => expect(kept(fields).cancel_at_period_end).toBe(planned));

  it("Stripe giving up on the card keeps the day the school was told to fix it by; nothing else does", () => {
    const late = (status, reason) => columnsOf(sub(status, { ended_at: status === 'canceled' ? sec(END) - 99_999 : null, cancellation_details: { reason }, latest_invoice: invoice('open') }), PAST_DUE).keepLate;
    expect([late('canceled', 'payment_failed'), late('unpaid', null)]).toEqual([true, true]);
    for (const reason of ['cancellation_requested', 'payment_disputed', null]) expect([reason, late('canceled', reason)]).toEqual([reason, false]);
    expect(columnsOf(sub('active'), PAST_DUE).keepLate).toBe(false);
  });
});
