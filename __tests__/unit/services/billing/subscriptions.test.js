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
  id: 'sub_1', status, cancel_at_period_end: false, cancel_at: null, customer: { id: 'cus_1' }, latest_invoice: invoice('paid'),
  items: { data: [{ current_period_start: sec(START), current_period_end: sec(END), price: price(fields.price) }] }, ...fields,
});
const paidTo = (s, row = NO_ROW) => columnsOf(s, row).current_period_end.toISOString();

describe('what is kept of a subscription', () => {
  it('its plan and interval from the price, its status, renewal date and customer', () => {
    expect(columnsOf(sub('active'), NO_ROW)).toEqual({
      plan: 'medium', billing_interval: 'year', stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1',
      subscription_status: 'active', current_period_end: new Date(END), cancel_at_period_end: false,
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
  });

  it('something is kept even when Stripe names no item', () => {
    expect(columnsOf(sub('active', { items: { data: [] } }), NO_ROW)).toMatchObject({ plan: 'custom', billing_interval: null, current_period_end: null });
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

  it('paying the old invoice after all gives the period back', () => {
    const row = { ...PAST_DUE, subscription_status: 'canceled', current_period_end: new Date(START) };
    expect(paidTo(sub('canceled'), row)).toBe(END);
  });

  it("another subscription's debts are not this one's", () => {
    expect(paidTo(sub('canceled', { latest_invoice: null }), { ...PAST_DUE, stripe_subscription_id: 'sub_0' })).toBe(END);
  });
});
