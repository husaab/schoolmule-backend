// School Shop slice 3 against the real schema: what happens to an order
// without the office pressing anything, and the emails. Refunds in the
// ledger (full with and without putting the items back, partial, and one
// found in the school's Stripe Dashboard); the worker's hourly pass (the
// hold reminder and expiry of unpaid pay-at-the-office orders, and what
// they leave alone); the daily summary (sent once, skipped with no orders,
// the per-order email off); each new email queued once; and the family's
// order page for each status. Stripe and Resend are fakes.
const mockClient = {
  mode: 'test',
  livemode: false,
  createCheckoutSession: jest.fn(),
  retrieveCheckoutSession: jest.fn(),
  expireCheckoutSession: jest.fn(),
  listPaymentMethodDomains: jest.fn(),
  createPaymentMethodDomain: jest.fn(),
  retrievePaymentIntent: jest.fn(),
  createRefund: jest.fn(),
  listRefunds: jest.fn(),
  request: jest.fn(),
};
jest.mock('../../../services/payments/stripeClient', () => {
  const actual = jest.requireActual('../../../services/payments/stripeClient');
  return { ...actual, clientFromEnv: jest.fn(() => mockClient) };
});
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'email-1' }, error: null }) } })),
}));

const { pool, admin, expectStatus } = require('../../helpers/shopFixtures');
const {
  ACCT, payLink, payStart, seedSchool, connectCards, openShop, simpleProduct,
} = require('../../helpers/storefrontFixtures');
const {
  orderRow, chargeOf, events, stockOf, movements, outbox, job, placed, detail, familyPage, orderReq,
} = require('../../helpers/shopOfficeFixtures');
const { deliverQueuedEmails } = require('../../helpers/emailOutbox');
const worker = require('../../../services/payments/paymentsWorker');
const shopEmails = require('../../../services/shop/orderEmails');

let sessions = 0;
const session = (over = {}) => ({
  id: 'cs_test_1',
  url: 'https://checkout.stripe.com/c/pay/cs_test_1',
  status: 'open',
  payment_status: 'unpaid',
  expires_at: Math.floor(Date.now() / 1000) + 3600,
  ...over,
});
const paidSession = (chargeId, amount, id) => session({
  id,
  status: 'complete',
  payment_status: 'paid',
  amount_total: amount,
  client_reference_id: chargeId,
  metadata: { charge_id: chargeId },
  payment_intent: {
    id: `pi_${id}`,
    latest_charge: { id: `ch_${id}`, payment_method_details: { card: { brand: 'visa', last4: '4242', wallet: null } }, balance_transaction: { fee: 120 } },
  },
});

const ADMIN_NAME = 'Office Admin';
const texts = (d) => d.history.map((h) => h.text);
const hourly = (now) => worker.runSourceHourly({ client: mockClient, now });

beforeEach(async () => {
  sessions = 0;
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.createCheckoutSession.mockImplementation(async (account, params) => {
    sessions += 1;
    const id = `cs_test_${sessions}`;
    return session({ id, expires_at: params.expires_at, ui_mode: params.ui_mode, url: `https://checkout.stripe.com/c/pay/${id}` });
  });
  mockClient.expireCheckoutSession.mockResolvedValue({ status: 'expired' });
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  mockClient.createPaymentMethodDomain.mockResolvedValue({});
  await seedSchool();
});

describe('refunds in the ledger', () => {
  /** A card order of 2 hoodies (stock 5 → 3), paid. */
  async function paidOrder() {
    await connectCards();
    const hoodie = await simpleProduct('Hoodie', { priceCents: 4000, stockQty: 5 });
    await openShop();
    const o = await placed([{ variantId: hoodie.variantId, quantity: 2 }], { method: 'card' });
    const c = await chargeOf(o.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
    await expectStatus(payLink(o.public_token, `?session_id=${c.checkout_session_id}`), 200);
    return { ...hoodie, o, c, intent: `pi_${c.checkout_session_id}`, stripeCharge: `ch_${c.checkout_session_id}` };
  }
  const refund = (chargeId, body) => admin('post', `/api/payments/charges/${chargeId}/refund`).send(body);

  it('a full refund with "Put the items back in stock" cancels the order and returns its stock', async () => {
    const { o, c, variantId, stripeCharge } = await paidOrder();
    expect(await stockOf(variantId)).toBe(3);
    mockClient.createRefund.mockResolvedValueOnce({ id: 're_1', amount: 8000, status: 'succeeded', charge: stripeCharge });
    const res = await expectStatus(refund(c.charge_id, { restock: true }), 200);
    expect(res.body.data).toMatchObject({ status: 'refunded', shopOrderId: o.order_id, orderStatus: 'cancelled' });

    expect(await orderRow(o.order_id)).toMatchObject({ status: 'cancelled', cancel_reason: 'refunded', charge_id: c.charge_id });
    expect(await stockOf(variantId)).toBe(5);
    expect((await movements(variantId)).pop()).toEqual({ delta: 2, resulting_qty: 5, reason: 'refund', order_id: o.order_id });
    const d = await detail(o.order_id);
    expect(d).toMatchObject({ status: 'cancelled', cancelReason: 'refunded', payment: 'refunded', chargeId: c.charge_id, amountRefundedCents: 8000 });
    expect(texts(d).slice(-2)).toEqual([`Refunded: $80.00 by ${ADMIN_NAME}`, 'Cancelled: fully refunded · items put back in stock']);
    // The family gets the ledger's refund email, not a cancellation. (Paying took the hoodies to 3: the office's low-stock email.)
    expect((await outbox()).map((e) => e.kind)).toEqual(['shop_low_stock', 'shop_order_new', 'shop_order_received', 'payment_refund']);
    // Its page keeps the charge and shows the refund.
    const view = await familyPage(o.public_token);
    expect(view).toMatchObject({ status: 'refunded', amountRefundedCents: 8000 });
    expect(view.order).toMatchObject({ status: 'cancelled', cancelReason: 'refunded' });

    // Stripe's own report of the same refund changes nothing.
    mockClient.listRefunds.mockResolvedValueOnce({ data: [{ id: 're_1', amount: 8000, status: 'succeeded', charge: stripeCharge }] });
    await pool().query(`INSERT INTO stripe_events (event_id, livemode, type, stripe_account_id, object_id) VALUES ('evt_ref_1', false, 'charge.refunded', $1, $2)`, [ACCT, stripeCharge]);
    await worker.drainAll({ client: mockClient });
    expect(await stockOf(variantId)).toBe(5);
    expect((await events(o.order_id)).filter((e) => ['refunded', 'cancelled'].includes(e.kind))).toHaveLength(2);
  });

  it('a full refund without the tick cancels the order and leaves the stock; restock is ignored on a partial one', async () => {
    const { o, c, variantId, stripeCharge } = await paidOrder();
    mockClient.createRefund.mockResolvedValueOnce({ id: 're_part', amount: 1000, status: 'succeeded', charge: stripeCharge });
    await expectStatus(refund(c.charge_id, { amountCents: 1000, restock: true }), 200);
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'new', cancel_reason: null });
    expect(await stockOf(variantId)).toBe(3);
    let d = await detail(o.order_id);
    expect(d).toMatchObject({ status: 'new', payment: 'part_refunded', amountRefundedCents: 1000 });
    expect(texts(d).pop()).toBe(`Part refunded: $10.00 by ${ADMIN_NAME}`);

    mockClient.createRefund.mockResolvedValueOnce({ id: 're_rest', amount: 7000, status: 'succeeded', charge: stripeCharge });
    await expectStatus(refund(c.charge_id, {}), 200);
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'cancelled', cancel_reason: 'refunded' });
    expect(await stockOf(variantId)).toBe(3);
    d = await detail(o.order_id);
    expect(texts(d).slice(-2)).toEqual([`Refunded: $70.00 by ${ADMIN_NAME}`, 'Cancelled: fully refunded']);
  });

  it('a full refund made in the school’s Stripe Dashboard cancels the order too (its stock stays)', async () => {
    const { o, variantId, stripeCharge, intent } = await paidOrder();
    mockClient.listRefunds.mockResolvedValueOnce({ data: [{ id: 're_dash', amount: 8000, status: 'succeeded', charge: stripeCharge }] });
    await pool().query(`INSERT INTO stripe_events (event_id, livemode, type, stripe_account_id, object_id) VALUES ('evt_dash', false, 'charge.refunded', $1, $2)`, [ACCT, stripeCharge]);
    await worker.drainAll({ client: mockClient });
    expect(mockClient.listRefunds).toHaveBeenCalledWith(ACCT, intent);
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'cancelled', cancel_reason: 'refunded' });
    expect(await stockOf(variantId)).toBe(3);
    expect(texts(await detail(o.order_id)).slice(-2)).toEqual(['Refunded: $80.00', 'Cancelled: fully refunded']);
  });
});

describe('the hourly pass: unpaid pay-at-the-office orders', () => {
  /** An office order of `quantity` caps (stock 10), placed `ageDays` ago and held until `holdInHours` from now. */
  async function heldOrder({ ageDays = 6, holdInHours = 24, quantity = 2, variantId } = {}) {
    const o = await placed([{ variantId, quantity }]);
    await pool().query(
      `UPDATE shop_orders SET created_at = now() - make_interval(days => $2), hold_until = now() + make_interval(hours => $3) WHERE order_id = $1`,
      [o.order_id, ageDays, holdInHours],
    );
    return o;
  }

  it('reminds once, two days or less before the hold ends, an order at least a day old; leaves the rest alone', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200, stockQty: 10 });
    await openShop({ pickupNote: 'Front office, 8 to 4' });
    const due = await heldOrder({ variantId });
    const young = await heldOrder({ variantId, ageDays: 0, holdInHours: 20 });
    const far = await heldOrder({ variantId, holdInHours: 72 });
    const partPaid = await heldOrder({ variantId });
    await expectStatus(orderReq('post', partPaid.order_id, '/payment').send({ kind: 'cash', amountCents: 100 }), 200);
    const handed = await heldOrder({ variantId });
    await expectStatus(orderReq('put', handed.order_id, '/handed-over').send({ all: true }), 200);
    await pool().query('DELETE FROM email_outbox');

    expect(await hourly()).toEqual({ shop_order: { expired: 0, reminded: 1, summaries: 0 } });
    expect(await outbox()).toEqual([expect.objectContaining({
      kind: 'shop_order_reminder', recipient_email: 'sara.khan@example.com', dedupe_key: `shop:reminder:${due.order_id}`, subject_id: due.order_id,
    })]);
    expect((await orderRow(due.order_id)).reminded_at).toBeTruthy();
    for (const o of [young, far, partPaid, handed]) expect((await orderRow(o.order_id)).reminded_at).toBeNull();
    const day = new Date((await orderRow(due.order_id)).hold_until).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'long', month: 'long', day: 'numeric' });
    expect(texts(await detail(due.order_id)).pop()).toBe(`Reminder emailed to the family · held until ${day}`);

    // Once per order.
    expect(await hourly()).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
    expect((await outbox()).filter((e) => e.kind === 'shop_order_reminder')).toHaveLength(1);

    const { message } = await shopEmails.reminderHandler.build(await job('shop_order_reminder'));
    expect(message.subject).toBe(`Your order #${due.order_number} is waiting at the office`);
    expect(message.html).toContain('$24.00');
    expect(message.html).toContain(day);
    expect(message.html).toContain('Front office, 8 to 4');
    expect(message.html).toContain('See your order');
    expect(message.html).not.toContain('pay by card');
    // Paid since: nothing is sent.
    await expectStatus(orderReq('post', due.order_id, '/payment').send({ kind: 'cash' }), 200);
    expect(await shopEmails.reminderHandler.build(await job('shop_order_reminder'))).toEqual({ skip: 'Nothing left to pay' });
  });

  it('cancels one past its hold (stock back, charge gone, family emailed); leaves paid, handed-over and card orders', async () => {
    await connectCards();
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200, stockQty: 10 });
    await openShop();
    const over = await heldOrder({ variantId, holdInHours: -1 });
    const ready = await heldOrder({ variantId, holdInHours: -1, quantity: 1 });
    await expectStatus(orderReq('post', ready.order_id, '/ready').send({ notify: false }), 200);
    const partPaid = await heldOrder({ variantId, holdInHours: -1, quantity: 1 });
    await expectStatus(orderReq('post', partPaid.order_id, '/payment').send({ kind: 'cash', amountCents: 100 }), 200);
    const handed = await heldOrder({ variantId, holdInHours: -1 });
    const line = (await detail(handed.order_id)).lines[0];
    await expectStatus(orderReq('put', handed.order_id, '/handed-over').send({ lines: [{ lineId: line.lineId, handedOver: 1 }] }), 200);
    const card = await placed([{ variantId, quantity: 1 }], { method: 'card' });
    const c = await chargeOf(card.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
    await expectStatus(payLink(card.public_token, `?session_id=${c.checkout_session_id}`), 200);
    await pool().query(`UPDATE shop_orders SET hold_until = now() - interval '1 hour' WHERE order_id = $1`, [card.order_id]);
    expect(await stockOf(variantId)).toBe(3);
    await pool().query('DELETE FROM email_outbox');

    expect(await hourly()).toEqual({ shop_order: { expired: 2, reminded: 0, summaries: 0 } });
    for (const o of [over, ready]) {
      expect(await orderRow(o.order_id)).toMatchObject({ status: 'cancelled', cancel_reason: 'hold_expired', charge_id: null, cancelled_by: null });
      expect((await pool().query('SELECT 1 FROM charges WHERE charge_id = $1', [o.charge_id])).rowCount).toBe(0);
    }
    expect(await stockOf(variantId)).toBe(6);
    expect((await movements(variantId)).filter((m) => m.reason === 'expire').map((m) => m.order_id).sort()).toEqual([over.order_id, ready.order_id].sort());
    for (const o of [partPaid, handed, card]) expect((await orderRow(o.order_id)).status).not.toBe('cancelled');
    expect((await outbox()).map((e) => [e.kind, e.subject_id]).sort()).toEqual([
      ['shop_order_cancelled', over.order_id], ['shop_order_cancelled', ready.order_id],
    ].sort());
    expect(texts(await detail(over.order_id)).pop()).toBe('Cancelled: not paid for at the office in time · items put back in stock · family emailed');

    const { message } = await shopEmails.cancelledHandler.build(await job('shop_order_cancelled'));
    expect(message.subject).toMatch(/^Your order #\d+ was cancelled$/);
    expect(message.html).toContain("It wasn't paid for at the office in time.");
    expect(message.html).toContain('Nothing was charged.');
    const view = await familyPage(over.public_token);
    expect(view).toMatchObject({ status: 'cancelled', canPayOnline: false });
    expect(view.order).toMatchObject({ cancelReason: 'hold_expired', cancelNote: null, holdUntil: null });
    const start = await payStart(over.public_token);
    expect(start.body.message).toBe("This order was cancelled because it wasn't paid in time. Nothing was charged.");

    // Nothing more to do next hour.
    expect(await hourly()).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
  });

  it('runs at most once in each hour of school time', async () => {
    worker._resetHourly();
    const at = new Date('2026-12-01T15:05:00Z');
    expect(await worker.runHourlyIfDue({ client: mockClient, now: at })).toBe(true);
    expect(await worker.runHourlyIfDue({ client: mockClient, now: new Date('2026-12-01T15:55:00Z') })).toBe(false);
    expect(await worker.runHourlyIfDue({ client: mockClient, now: new Date('2026-12-01T16:00:01Z') })).toBe(true);
    worker._resetHourly();
  });
});

describe('the daily summary', () => {
  /** A moment today in school time ("16:30"), as Postgres reads it. */
  const today = async (time) => (await pool().query(
    `SELECT ((date_trunc('day', now() AT TIME ZONE 'America/Toronto') + $1::interval) AT TIME ZONE 'America/Toronto') AS t`, [time],
  )).rows[0].t;
  const setPlaced = async (orderId, time) => pool().query('UPDATE shop_orders SET created_at = $2 WHERE order_id = $1', [orderId, await today(time)]);

  it('is sent once at 4 p.m. to the office, listing the day’s orders; no email per order', async () => {
    await connectCards();
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop({ notifyMode: 'daily', notifyExtraEmails: ['bursar@example.com'] });
    const a = await placed([{ variantId, quantity: 2 }]);
    const b = await placed([{ variantId, quantity: 1 }], { buyer: { name: 'Omar Ali', email: 'omar@example.com' }, student: { name: 'Zayd Ali', grade: '2' } });
    // A card order counts from when it was paid; one still waiting doesn't.
    const card = await placed([{ variantId, quantity: 1 }], { method: 'card' });
    const c = await chargeOf(card.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
    await expectStatus(payLink(card.public_token, `?session_id=${c.checkout_session_id}`), 200);
    await placed([{ variantId, quantity: 1 }], { method: 'card' });
    // Only the family's email went for each.
    expect((await outbox()).map((e) => e.kind)).toEqual(['shop_order_received', 'shop_order_received', 'shop_order_received']);

    // The day: the summary started yesterday at 4; the orders came this morning.
    await pool().query(`UPDATE shop_settings SET last_summary_at = $1::timestamptz - interval '1 day'`, [await today('16 hours')]);
    for (const o of [a, b]) await setPlaced(o.order_id, '9 hours');
    await pool().query(`UPDATE shop_order_events SET created_at = $2 WHERE order_id = $1 AND kind = 'paid'`, [card.order_id, await today('10 hours')]);

    // Before 4 p.m.: not yet.
    expect(await hourly(await today('15 hours 30 minutes'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
    expect(await hourly(await today('16 hours 5 minutes'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 1 } });
    const summaries = (await outbox()).filter((e) => e.kind === 'shop_daily_summary');
    expect(summaries.map((e) => e.recipient_email)).toEqual(['admin@test.com', 'bursar@example.com']);
    expect(summaries[0]).toMatchObject({ subject_type: 'shop_summary', subject_id: null });
    expect(summaries[0].payload.orderIds).toEqual([a.order_id, b.order_id, card.order_id]);
    expect((await pool().query('SELECT last_summary_at FROM shop_settings')).rows[0].last_summary_at).toEqual(await today('16 hours'));

    // Once a day.
    expect(await hourly(await today('17 hours 5 minutes'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
    expect((await outbox()).filter((e) => e.kind === 'shop_daily_summary')).toHaveLength(2);

    const { message } = await shopEmails.summaryHandler.build(await job('shop_daily_summary', 'admin@test.com'));
    expect(message.subject).toBe('3 new orders today: $48.00');
    expect(message.to).toEqual(['admin@test.com']);
    expect(message.html).toContain(`http://localhost:3000/admin-panel/shop/orders/${a.order_id}`);
    expect(message.html).toContain('#1002');
    expect(message.html).toContain('Omar Ali · for Zayd Ali, Grade 2 · Cap · To pay $12.00');
    expect(message.html).toContain('· Paid');
    expect(message.html).toContain('Open orders');
    expect(message.html).toContain('http://localhost:3000/admin-panel/shop/orders"');

    // An order cancelled since is left out; with none left, nothing is sent.
    await expectStatus(orderReq('post', b.order_id, '/cancel').send({ notify: false }), 200);
    expect((await shopEmails.summaryHandler.build(await job('shop_daily_summary', 'admin@test.com'))).message.subject).toBe('2 new orders today: $36.00');
    await expectStatus(orderReq('post', a.order_id, '/cancel').send({ notify: false }), 200);
    await pool().query(`UPDATE shop_orders SET status = 'cancelled', cancel_reason = 'refunded' WHERE order_id = $1`, [card.order_id]);
    expect(await shopEmails.summaryHandler.build(await job('shop_daily_summary', 'admin@test.com'))).toEqual({ skip: 'No orders left to tell about' });
  });

  it('sends nothing on a day without new orders, and the next one still starts from the last summary', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop({ notifyMode: 'daily' });
    const since = await today('-8 hours'); // yesterday at 4 p.m.
    await pool().query('UPDATE shop_settings SET last_summary_at = $1', [since]);
    expect(await hourly(await today('16 hours 10 minutes'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
    expect((await pool().query('SELECT last_summary_at FROM shop_settings')).rows[0].last_summary_at).toEqual(since);
    // An order after 4 p.m. waits for tomorrow's.
    const late = await placed([{ variantId, quantity: 1 }]);
    await setPlaced(late.order_id, '17 hours');
    expect(await hourly(await today('18 hours'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });
    expect((await outbox()).filter((e) => e.kind === 'shop_daily_summary')).toEqual([]);
  });

  it('choosing the summary starts it from that moment; a school on "each" gets no summary', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    expect((await outbox()).map((e) => e.kind)).toEqual(['shop_order_new', 'shop_order_received']);
    const { message } = await shopEmails.placedHandler.build(await job('shop_order_new'));
    expect(message.html).toContain('Open the order');
    expect(message.html).toContain(`http://localhost:3000/admin-panel/shop/orders/${o.order_id}`);
    await setPlaced(o.order_id, '9 hours');
    expect(await hourly(await today('16 hours 5 minutes'))).toEqual({ shop_order: { expired: 0, reminded: 0, summaries: 0 } });

    expect((await pool().query('SELECT last_summary_at FROM shop_settings')).rows[0].last_summary_at).toBeNull();
    await expectStatus(admin('put', '/api/shop/settings').send({ notifyMode: 'daily' }), 200);
    const started = (await pool().query('SELECT last_summary_at FROM shop_settings')).rows[0].last_summary_at;
    expect(Date.now() - new Date(started).getTime()).toBeLessThan(60000);
    // Saving again doesn't move it.
    await expectStatus(admin('put', '/api/shop/settings').send({ notifyMode: 'daily', holdDays: 5 }), 200);
    expect((await pool().query('SELECT last_summary_at FROM shop_settings')).rows[0].last_summary_at).toEqual(started);
  });
});

describe('the emails, once each', () => {
  it('ready and cancelled are queued once per event; nothing but the cancellation goes once an order is cancelled', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200, stockQty: 5 });
    await openShop({ offerPickup: false, offerSendHome: true });
    const o = await placed([{ variantId, quantity: 1 }], { fulfilment: 'send_home' });
    await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200);
    await expectStatus(orderReq('post', o.order_id, '/back-to-new'), 200);
    await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200);
    const readyJob = await job('shop_order_ready');
    const { message } = await shopEmails.readyHandler.build(readyJob);
    expect(message.subject).toBe('Your order #1001 is on its way home');
    expect(message.html).toContain('It will be sent home with Aisha Khan.');

    await expectStatus(orderReq('post', o.order_id, '/cancel').send({}), 200);
    // A ready email still waiting isn't sent once the order is cancelled; the cancellation is.
    expect(await shopEmails.readyHandler.build(readyJob)).toEqual({ skip: 'Order cancelled' });
    await deliverQueuedEmails(pool());
    const rows = await outbox();
    expect(rows.filter((e) => e.kind === 'shop_order_ready').map((e) => e.status)).toEqual(['skipped']);
    expect(rows.filter((e) => e.kind === 'shop_order_cancelled').map((e) => e.status)).toEqual(['sent']);
    // So are the confirmation and the office's email that were still waiting.
    expect(rows.filter((e) => ['shop_order_received', 'shop_order_new'].includes(e.kind)).map((e) => e.status)).toEqual(['skipped', 'skipped']);
    const sent = (await events(o.order_id)).filter((e) => e.kind === 'email_sent').map((e) => e.detail);
    expect(sent).toEqual([{ kind: 'shop_order_cancelled', to: 'sara.khan@example.com' }]);
  });
});

describe('the family’s order page, at each step', () => {
  it('received, ready, part handed over, handed over', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 3 }]);
    let view = await familyPage(o.public_token);
    expect(view.order).toMatchObject({
      status: 'new', readyAt: null, handedOverAt: null, cancelReason: null, cancelNote: null, items: [expect.objectContaining({ quantity: 3, handedOver: 0 })],
    });
    await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200);
    view = await familyPage(o.public_token);
    expect(view.order).toMatchObject({ status: 'ready', readyAt: expect.any(String) });
    const lineId = (await detail(o.order_id)).lines[0].lineId;
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId, handedOver: 2 }] }), 200);
    view = await familyPage(o.public_token);
    expect(view.order).toMatchObject({ status: 'ready', handedOverAt: null, items: [expect.objectContaining({ handedOver: 2 })] });
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ all: true }), 200);
    view = await familyPage(o.public_token);
    expect(view.order).toMatchObject({ status: 'handed_over', handedOverAt: expect.any(String), items: [expect.objectContaining({ handedOver: 3 })] });
    // The office's note is never on it.
    await expectStatus(orderReq('put', o.order_id, '/note').send({ officeNote: 'Paid late, fine' }), 200);
    expect(JSON.stringify(await familyPage(o.public_token))).not.toContain('Paid late');
  });
});
