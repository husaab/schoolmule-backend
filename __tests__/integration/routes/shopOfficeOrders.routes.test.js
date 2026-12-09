// School Shop slice 3 against the real schema: the office's Orders screen
// and what it does to an order. What is and isn't listed, the counts and
// tiles, search and paging; one order and its history; ready and back;
// handing over line by line, all at once and taking one back; two people at
// once; swapping a size; the office note; recording a payment at the
// counter; cancelling; sending an email again; bulk ready; packing slips,
// totals by item and both CSVs; the QR code; the ledger's order status;
// and the permission and school boundaries. Stripe and Resend are fakes.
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

const crypto = require('crypto');
const {
  SCHOOL, OTHER_ADMIN, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole, addRate, torontoDay,
} = require('../../helpers/shopFixtures');
const {
  ACCT, payLink, payStart, parentToken, seedSchool, connectCards, openShop, seedFamily, productWithSizes, simpleProduct, addPhoto,
} = require('../../helpers/storefrontFixtures');
const {
  orderRow, chargeOf, events, stockOf, movements, outbox, outboxKinds, job, placed, detail, list, familyPage, orderReq,
} = require('../../helpers/shopOfficeFixtures');
const { deliverQueuedEmails } = require('../../helpers/emailOutbox');
const lifecycle = require('../../../services/shop/lifecycle');
const shopEmails = require('../../../services/shop/orderEmails');
const paymentEmails = require('../../../services/payments/emails');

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

/** A card order, paid on the family's return from Stripe. */
async function paidCardOrder(items, over = {}) {
  const o = await placed(items, { method: 'card', ...over });
  const c = await chargeOf(o.order_id);
  mockClient.retrieveCheckoutSession.mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
  await expectStatus(payLink(o.public_token, `?session_id=${c.checkout_session_id}`), 200);
  return orderRow(o.order_id);
}

const ADMIN_NAME = 'Office Admin';
const texts = (d) => d.history.map((h) => h.text);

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

describe('the Orders list', () => {
  it('lists what reached the office, newest first; a card order waiting for its payment, or cancelled unpaid, is nowhere', async () => {
    await connectCards();
    const kids = await seedFamily(['Noor Khan', 'Zayd Khan']);
    await pool().query(`UPDATE students SET grade = '2' WHERE student_id = $1`, [kids['Zayd Khan']]);
    const polo = await productWithSizes('Polo navy', [{ label: 'Youth M' }, { label: 'Youth L' }], { priceCents: 2800 });
    const hoodie = await simpleProduct('Spirit hoodie', { priceCents: 4500 });
    await openShop();

    const guest = await placed([{ variantId: polo.size['Youth M'], quantity: 2 }, { variantId: hoodie.variantId, quantity: 1 }], {
      buyer: { name: 'Omar Senior', email: 'omar@example.com' }, student: { name: 'Omar Ali', grade: '5' },
    });
    const waiting = await placed([{ variantId: hoodie.variantId, quantity: 1 }], { method: 'card' });
    const paid = await paidCardOrder([{ variantId: hoodie.variantId, quantity: 1 }]);
    const expired = await placed([{ variantId: hoodie.variantId, quantity: 1 }], { method: 'card' });
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce(session({ id: (await chargeOf(expired.order_id)).checkout_session_id }));
    expect(await lifecycle.cancelUnpaid(expired.order_id, { client: mockClient })).toBe('cancelled');
    const family = await placed([
      { variantId: polo.size['Youth L'], quantity: 1, studentId: kids['Noor Khan'] },
      { variantId: hoodie.variantId, quantity: 1, studentId: kids['Zayd Khan'] },
    ], { student: undefined }, parentToken());

    const page = await list();
    expect(page.orders.map((o) => o.orderNumber)).toEqual([family.order_number, paid.order_number, guest.order_number]);
    expect(page.next).toBeNull();
    expect(page.orders[2]).toEqual({
      orderId: guest.order_id,
      orderNumber: 1001,
      placedAt: expect.any(String),
      status: 'new',
      payment: 'to_pay',
      method: 'office',
      fulfilment: 'pickup',
      buyerName: 'Omar Senior',
      guest: true,
      forWhom: 'Omar Ali, Grade 5',
      itemsSummary: 'Polo navy · Youth M × 2 · Spirit hoodie',
      itemCount: 3,
      handedOverCount: 0,
      totalCents: 10100,
      balanceCents: 10100,
      holdUntil: expect.any(String),
      channel: 'online',
      placedBy: null,
      // Slice 8: nothing came off, no code, not a staff member's own order.
      discountCents: 0,
      discountCode: null,
      staffOrder: false,
    });
    expect(page.orders[0]).toMatchObject({ guest: false, forWhom: 'Noor Khan Gr 5 · Zayd Khan Gr 2', itemsSummary: 'Polo navy · Youth L · Spirit hoodie' });
    expect(page.orders[1]).toMatchObject({ method: 'card', payment: 'paid', balanceCents: 0, holdUntil: null });
    expect(page.counts).toEqual({ new: 3, ready: 0, handed_over: 0, cancelled: 0, all: 3 });
    expect(page.tiles).toEqual({
      newOrders: 3, readyWaiting: 0, toCollectCents: 10100 + 7300, toCollectOrders: 2, soldThisMonthCents: 10100 + 4500 + 7300, soldThisMonthOrders: 3,
    });

    // The tab and the search narrow the list, never the counts or tiles.
    const ready = await list('?status=ready');
    expect(ready.orders).toEqual([]);
    expect(ready.counts).toEqual(page.counts);
    for (const [q, numbers] of [
      ['1001', [1001]], ['%231001', [1001]], ['omar%20senior', [1001]], ['OMAR%40EXAMPLE', [1001]], ['Omar%20Ali', [1001]],
      ['zayd', [family.order_number]], ['noor khan', [family.order_number]], ['Khan', [family.order_number, paid.order_number]],
      ['%25', []], ['_', []],
    ]) {
      const found = await list(`?q=${q}`);
      expect([q, found.orders.map((o) => o.orderNumber)]).toEqual([q, numbers]);
      expect(found.tiles).toEqual(page.tiles);
    }

    // Nowhere else either: not one order, not the summary's count.
    for (const o of [waiting, expired]) expect((await orderReq('get', o.order_id)).status).toBe(404);
    const summary = (await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data;
    expect(summary.newOrders).toBe(3);
  });

  it('pages 50 at a time, newest first, with a cursor for the next page', async () => {
    const { variantId } = await simpleProduct('Pin', { priceCents: 300 });
    await openShop();
    for (let i = 0; i < 52; i += 1) await placed([{ variantId, quantity: 1 }]);
    const first = await list();
    expect(first.orders).toHaveLength(50);
    expect(first.orders[0].orderNumber).toBe(1052);
    expect(first.orders[49].orderNumber).toBe(1003);
    expect(first.next).toBe('1003');
    const second = await list(`?before=${first.next}`);
    expect(second.orders.map((o) => o.orderNumber)).toEqual([1002, 1001]);
    expect(second.next).toBeNull();
    expect(second.counts.all).toBe(52);
  });
});

describe('one order', () => {
  it('who ordered, its lines, its payment and its history as sentences', async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }, { label: 'M' }], { taxRateId: hst });
    const photo = await addPhoto(polo.product.productId);
    await openShop({ pickupNote: 'Front office, 8 to 4' });
    const o = await placed([{ variantId: polo.size.S, quantity: 2 }]);
    const c = await chargeOf(o.order_id);

    const d = await detail(o.order_id);
    expect(Object.keys(d).sort()).toEqual([
      'amountPaidCents', 'amountRefundedCents', 'balanceCents', 'buyerEmail', 'buyerName', 'buyerPhone', 'can', 'cancelNote', 'cancelReason',
      'cancelledAt', 'card', 'channel', 'chargeId', 'discountCents', 'discountCode', 'discounts', 'forWhom', 'fulfilment', 'guest', 'handedOverAt',
      'handedOverCount', 'history', 'holdUntil', 'itemCount', 'itemsSummary', 'lines', 'method', 'note', 'officeNote', 'orderId', 'orderNumber',
      'orderPath', 'payment', 'pickupNote', 'placedAt', 'placedBy', 'readyAt', 'staffOrder', 'status', 'studentGrade', 'studentName', 'subtotalCents',
      'taxCents', 'taxSummary', 'totalCents',
    ]);
    expect(d).toMatchObject({
      orderId: o.order_id, orderNumber: 1001, status: 'new', payment: 'to_pay', method: 'office', fulfilment: 'pickup',
      buyerName: 'Sara Khan', buyerEmail: 'sara.khan@example.com', buyerPhone: '416-555-0100', guest: true, forWhom: 'Aisha Khan, Grade 5',
      studentName: 'Aisha Khan', studentGrade: '5', note: 'Please wrap it.', officeNote: null, pickupNote: 'Front office, 8 to 4',
      itemsSummary: 'Polo shirt · S × 2', itemCount: 2, handedOverCount: 0,
      subtotalCents: 5600, taxCents: 728, totalCents: 6328, balanceCents: 6328, amountPaidCents: 0, amountRefundedCents: 0,
      taxSummary: [{ name: 'HST', rateMilli: 13000, cents: 728, included: false }],
      card: null, chargeId: c.charge_id, orderPath: `/pay/${o.public_token}`, holdUntil: expect.any(String),
      readyAt: null, handedOverAt: null, cancelledAt: null, cancelReason: null, cancelNote: null,
      can: { ready: true, backToNew: false, handOver: true, cancel: true, recordPayment: true, resendReceived: true, resendReady: false },
    });
    expect(d.lines).toEqual([{
      lineId: expect.any(String), productId: polo.product.productId, variantId: polo.size.S, name: 'Polo shirt', sizeLabel: 'S',
      thumbUrl: expect.stringContaining(photo.thumbPath), quantity: 2, unitPriceCents: 2800, amountCents: 5600,
      studentId: null, studentName: null, studentGrade: null, handedOver: 0, handedOverAt: null, handedOverBy: null, canSwap: true,
      kind: 'item', parentLineId: null, listAmountCents: null, discountCents: 0, discountLabel: null,
    }]);
    expect(d.history).toEqual([{ kind: 'placed', text: 'Placed by Sara Khan · 2 items, $63.28 · to pay at the office', at: expect.any(String), by: null }]);

    // Once sent, the family's confirmation shows; the office's own copies don't.
    await deliverQueuedEmails(pool());
    expect(texts(await detail(o.order_id))).toEqual([
      'Placed by Sara Khan · 2 items, $63.28 · to pay at the office',
      'Order confirmation emailed to sara.khan@example.com',
    ]);
    expect((await orderReq('get', crypto.randomUUID())).body).toEqual({ status: 'failed', message: 'Order not found' });
    expect((await orderReq('get', 'nope')).status).toBe(404);
  });
});

describe('ready and back', () => {
  it('marking ready emails the family once; back to new sends nothing; each refuses the wrong status', async () => {
    const { variantId } = await simpleProduct('Scarf', { priceCents: 1500 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    await pool().query('DELETE FROM email_outbox');

    let d = (await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200)).body.data;
    expect(d).toMatchObject({ status: 'ready', readyAt: expect.any(String), can: expect.objectContaining({ ready: false, backToNew: true, resendReady: true }) });
    expect(await outbox()).toEqual([expect.objectContaining({
      kind: 'shop_order_ready', recipient_email: 'sara.khan@example.com', dedupe_key: `shop:ready:${o.order_id}`, subject_id: o.order_id,
    })]);
    expect(texts(d).pop()).toBe(`Marked ready by ${ADMIN_NAME} · family emailed`);

    let res = await orderReq('post', o.order_id, '/ready').send({});
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOT_NEW', 'Only a new order can be marked ready.']);

    d = (await expectStatus(orderReq('post', o.order_id, '/back-to-new'), 200)).body.data;
    expect(d).toMatchObject({ status: 'new', readyAt: null });
    expect(texts(d).pop()).toBe(`Moved back to new by ${ADMIN_NAME}`);
    res = await orderReq('post', o.order_id, '/back-to-new');
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOT_READY', 'Only a ready order can go back to new.']);

    // Ready again: the family was told already.
    d = (await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200)).body.data;
    expect(texts(d).pop()).toBe(`Marked ready by ${ADMIN_NAME}`);
    expect(await outboxKinds()).toEqual(['shop_order_ready']);

    // The office can choose not to send it.
    const quiet = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(orderReq('post', quiet.order_id, '/ready').send({ notify: false }), 200);
    expect(await outboxKinds()).toEqual(['shop_order_ready', 'shop_order_new', 'shop_order_received']);

    // The email: ready to pick up, what is owed, a link to the order.
    const { message } = await shopEmails.readyHandler.build(await job('shop_order_ready'));
    expect(message.subject).toBe('Your order #1001 is ready to pick up');
    expect(message.html).toContain('1 × Scarf');
    expect(message.html).toContain('$15.00, at the office');
    expect(message.html).toContain('See your order');
    expect(message.html).toContain(`/pay/${o.public_token}`);
  });

  it('two people at once: one marks it ready and the other is told; both handing over the same item count it once', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 2 }]);
    const both = await Promise.all([orderReq('post', o.order_id, '/ready').send({}), orderReq('post', o.order_id, '/ready').send({})]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409).body.code).toBe('NOT_NEW');
    expect((await outbox()).filter((e) => e.kind === 'shop_order_ready')).toHaveLength(1);
    expect((await events(o.order_id)).filter((e) => e.kind === 'ready')).toHaveLength(1);

    const lineId = (await detail(o.order_id)).lines[0].lineId;
    const handed = await Promise.all([1, 2].map(() => orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId, handedOver: 2 }] })));
    expect(handed.map((r) => r.status)).toEqual([200, 200]);
    expect((await orderRow(o.order_id)).status).toBe('handed_over');
    expect((await events(o.order_id)).filter((e) => e.kind === 'handed_over')).toHaveLength(1);
  });
});

describe('handing over', () => {
  it('line by line, all at once, and taking one back', async () => {
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }]);
    const cap = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId: polo.size.S, quantity: 2 }, { variantId: cap.variantId, quantity: 1 }]);
    const [poloLine, capLine] = (await detail(o.order_id)).lines;

    let d = (await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: poloLine.lineId, handedOver: 1 }] }), 200)).body.data;
    expect(d).toMatchObject({ status: 'new', handedOverCount: 1, itemCount: 3 });
    expect(d.lines[0]).toMatchObject({ handedOver: 1, handedOverAt: expect.any(String), handedOverBy: ADMIN_NAME, canSwap: false });
    expect(texts(d).pop()).toBe(`Handed over by ${ADMIN_NAME}: Polo shirt · S`);

    let res = await orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: poloLine.lineId, handedOver: 3 }] });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'TOO_MANY', "That's more than were ordered."]);
    for (const [body, status] of [[{}, 400], [{ lines: [] }, 400], [{ lines: [{ lineId: poloLine.lineId, handedOver: -1 }] }, 400],
      [{ lines: [{ lineId: poloLine.lineId, handedOver: 1.5 }] }, 400], [{ lines: [{ lineId: crypto.randomUUID(), handedOver: 1 }] }, 404]]) {
      res = await orderReq('put', o.order_id, '/handed-over').send(body);
      expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), status]);
    }

    // "Mark the rest handed over".
    d = (await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ all: true }), 200)).body.data;
    expect(d).toMatchObject({ status: 'handed_over', handedOverAt: expect.any(String), handedOverCount: 3 });
    expect(texts(d).pop()).toBe(`Handed over by ${ADMIN_NAME}: Polo shirt · S, Cap`);

    // A tick taken back: ready again.
    d = (await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: capLine.lineId, handedOver: 0 }] }), 200)).body.data;
    expect(d).toMatchObject({ status: 'ready', handedOverAt: null, readyAt: expect.any(String), handedOverCount: 2 });
    expect(d.lines[1]).toMatchObject({ handedOver: 0, handedOverAt: null, handedOverBy: null });
    expect(texts(d).pop()).toBe(`Taken back by ${ADMIN_NAME}: Cap`);

    // The family's page follows.
    const view = await familyPage(o.public_token);
    expect(view.order).toMatchObject({ status: 'ready', readyAt: expect.any(String), handedOverAt: null });
    expect(view.order.items.map((i) => i.handedOver)).toEqual([2, 0]);
    // Handing over changes no stock.
    expect((await movements(cap.variantId)).filter((m) => m.order_id === o.order_id)).toEqual([]);
  });
});

describe('swapping a size', () => {
  it('to another size at the same price: stock moves both ways, and the order and charge lines take the new name', async () => {
    const polo = await productWithSizes('Polo shirt', [
      { label: 'S', stockQty: 3 }, { label: 'M', stockQty: 2 }, { label: 'L', stockQty: 0 }, { label: 'XL', priceCents: 3200 },
      { label: 'Old', hidden: true },
    ]);
    await openShop();
    const o = await placed([{ variantId: polo.size.S, quantity: 2 }]);
    const line = (await detail(o.order_id)).lines[0];
    expect(await stockOf(polo.size.S)).toBe(1);

    const options = (await expectStatus(orderReq('get', o.order_id, `/swap-options/${line.lineId}`), 200)).body.data;
    expect(options).toEqual({
      options: [
        {
          variantId: polo.size.M, label: 'M', optionValues: ['M'], stock: 'low', left: 2, samePrice: true,
        },
        {
          variantId: polo.size.L, label: 'L', optionValues: ['L'], stock: 'out', left: 0, samePrice: true,
        },
        {
          variantId: polo.size.XL, label: 'XL', optionValues: ['XL'], stock: 'in', left: null, samePrice: false,
        },
      ],
    });
    expect((await orderReq('get', o.order_id, `/swap-options/${crypto.randomUUID()}`)).status).toBe(404);

    const d = (await expectStatus(orderReq('post', o.order_id, '/swap').send({ lineId: line.lineId, variantId: polo.size.M }), 200)).body.data;
    expect(d.lines[0]).toMatchObject({ variantId: polo.size.M, sizeLabel: 'M', quantity: 2, unitPriceCents: 2800, amountCents: 5600 });
    expect(d.itemsSummary).toBe('Polo shirt · M × 2');
    expect(texts(d).pop()).toBe(`Polo shirt: S swapped for M by ${ADMIN_NAME}`);
    expect([await stockOf(polo.size.S), await stockOf(polo.size.M)]).toEqual([3, 0]);
    expect((await movements(polo.size.S)).pop()).toEqual({ delta: 2, resulting_qty: 3, reason: 'swap', order_id: o.order_id });
    expect((await movements(polo.size.M)).pop()).toEqual({ delta: -2, resulting_qty: 0, reason: 'swap', order_id: o.order_id });
    const { rows: chargeLines } = await pool().query('SELECT label, amount_cents FROM charge_lines WHERE charge_id = $1', [o.charge_id]);
    expect(chargeLines).toEqual([{ label: 'Polo shirt · M', amount_cents: 5600 }]);
    expect((await familyPage(o.public_token)).order.items[0]).toMatchObject({ sizeLabel: 'M' });

    const swap = (variantId) => orderReq('post', o.order_id, '/swap').send({ lineId: line.lineId, variantId });
    for (const [variantId, status, code, message] of [
      [polo.size.XL, 409, 'DIFFERENT_PRICE', 'That size has a different price. Refund this one and place a new order.'],
      [polo.size.L, 409, 'OUT_OF_STOCK', 'That size is sold out.'],
      [polo.size.M, 409, 'SAME_SIZE', "It's already that size."],
      [polo.size.Old, 404, undefined, "That size wasn't found."],
      [crypto.randomUUID(), 404, undefined, "That size wasn't found."],
    ]) {
      const res = await swap(variantId);
      expect([res.status, res.body.code, res.body.message]).toEqual([status, code, message]);
    }
    // Nothing moved for the refusals.
    expect([await stockOf(polo.size.S), await stockOf(polo.size.M), await stockOf(polo.size.L)]).toEqual([3, 0, 0]);

    // Swapping back gives M its stock again; then one handed over can't be swapped.
    await expectStatus(swap(polo.size.S), 200);
    expect([await stockOf(polo.size.S), await stockOf(polo.size.M)]).toEqual([1, 2]);
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: line.lineId, handedOver: 1 }] }), 200);
    expect((await detail(o.order_id)).lines[0].canSwap).toBe(false);
    const res = await swap(polo.size.M);
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'HANDED_OVER', "This item has been handed over, so it can't be swapped."]);
  });

  it('a product without sizes has nothing to swap to', async () => {
    const cap = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId: cap.variantId, quantity: 1 }]);
    const line = (await detail(o.order_id)).lines[0];
    expect(line.canSwap).toBe(false);
    expect((await expectStatus(orderReq('get', o.order_id, `/swap-options/${line.lineId}`), 200)).body.data).toEqual({ options: [] });
  });
});

describe('the office note', () => {
  it('saves, clears, and is the office’s only', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    let d = (await expectStatus(orderReq('put', o.order_id, '/note').send({ officeNote: '  Grandma picks up  ' }), 200)).body.data;
    expect(d.officeNote).toBe('Grandma picks up');
    expect(texts(d).pop()).toBe(`Office note saved by ${ADMIN_NAME}`);
    // The same again writes nothing new.
    d = (await expectStatus(orderReq('put', o.order_id, '/note').send({ officeNote: 'Grandma picks up' }), 200)).body.data;
    expect(d.history.filter((h) => h.kind === 'note')).toHaveLength(1);
    const res = await orderReq('put', o.order_id, '/note').send({ officeNote: 'x'.repeat(1001) });
    expect([res.status, res.body.message]).toEqual([400, 'Keep the office note to 1,000 characters.']);
    d = (await expectStatus(orderReq('put', o.order_id, '/note').send({ officeNote: '' }), 200)).body.data;
    expect(d.officeNote).toBeNull();
    expect(texts(d).pop()).toBe(`Office note cleared by ${ADMIN_NAME}`);
    expect(JSON.stringify(await familyPage(o.public_token))).not.toMatch(/Grandma/);
  });
});

describe('recording a payment at the counter', () => {
  it('cash or a cheque through the ledger, for up to what is still owed; the ledger’s receipt goes to the family', async () => {
    const { variantId } = await simpleProduct('Hoodie', { priceCents: 3000 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    await pool().query('DELETE FROM email_outbox');

    let res = await orderReq('post', o.order_id, '/payment').send({ kind: 'cash', amountCents: 5000 });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'TOO_MUCH', "That's more than is still owed. They owe $30.00."]);
    for (const body of [{ kind: 'bitcoin' }, { kind: 'cash', amountCents: 0 }, { kind: 'cash', amountCents: 12.5 }]) {
      res = await orderReq('post', o.order_id, '/payment').send(body);
      expect([JSON.stringify(body), res.status]).toEqual([JSON.stringify(body), 400]);
    }

    let d = (await expectStatus(orderReq('post', o.order_id, '/payment').send({ kind: 'cheque', amountCents: 1000, note: 'Cheque 12' }), 200)).body.data;
    expect(d).toMatchObject({
      payment: 'part_paid', balanceCents: 2000, amountPaidCents: 1000, holdUntil: null,
      can: expect.objectContaining({ recordPayment: true, cancel: false }),
    });
    expect(texts(d).pop()).toBe(`Cheque of $10.00 recorded by ${ADMIN_NAME}`);
    expect(await outbox()).toEqual([expect.objectContaining({ kind: 'payment_receipt', recipient_email: 'sara.khan@example.com', subject_type: 'charge' })]);

    d = (await expectStatus(orderReq('post', o.order_id, '/payment').send({ kind: 'cash' }), 200)).body.data;
    expect(d).toMatchObject({ payment: 'paid', balanceCents: 0, amountPaidCents: 3000, can: expect.objectContaining({ recordPayment: false, cancel: false }) });
    expect(texts(d).pop()).toBe(`Cash payment of $20.00 recorded by ${ADMIN_NAME}`);
    res = await orderReq('post', o.order_id, '/payment').send({ kind: 'cash' });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOTHING_OWED', 'There is nothing left to pay on this order.']);

    const { rows: payments } = await pool().query('SELECT kind, amount_cents, note, recorded_by FROM charge_payments WHERE charge_id = $1 ORDER BY created_at', [o.charge_id]);
    expect(payments).toEqual([
      { kind: 'cheque', amount_cents: 1000, note: 'Cheque 12', recorded_by: '550e8400-e29b-41d4-a716-446655440000' },
      { kind: 'cash', amount_cents: 2000, note: null, recorded_by: '550e8400-e29b-41d4-a716-446655440000' },
    ]);
    expect((await chargeOf(o.order_id)).status).toBe('paid');
    expect((await orderRow(o.order_id)).status).toBe('new');
    expect((await outbox()).map((e) => e.kind)).toEqual(['payment_receipt', 'payment_receipt']);
    const receipt = await paymentEmails.receiptHandler.build(await job('payment_receipt'));
    expect(receipt.message.subject).toBe('Payment received: Al Haadi Academy Shop order #1001');
    expect(receipt.message.html).toContain('Cash');
  });
});

describe('cancelling', () => {
  async function twoItemOrder() {
    const cap = await simpleProduct('Cap', { priceCents: 1200, stockQty: 5 });
    const scarf = await simpleProduct('Scarf', { priceCents: 1500, stockQty: 5 });
    await openShop();
    const o = await placed([{ variantId: cap.variantId, quantity: 2 }, { variantId: scarf.variantId, quantity: 1 }]);
    return { cap, scarf, o };
  }

  it('an unpaid order: its stock back (not what was handed over), its charge gone, and the family emailed with the note', async () => {
    const { cap, scarf, o } = await twoItemOrder();
    const scarfLine = (await detail(o.order_id)).lines[1];
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: scarfLine.lineId, handedOver: 1 }] }), 200);
    await pool().query('DELETE FROM email_outbox');
    const chargeId = o.charge_id;

    const d = (await expectStatus(orderReq('post', o.order_id, '/cancel').send({ note: 'We ran out of caps, sorry.' }), 200)).body.data;
    expect(d).toMatchObject({
      status: 'cancelled', cancelReason: 'office', cancelNote: 'We ran out of caps, sorry.', cancelledAt: expect.any(String),
      chargeId: null, payment: 'to_pay', balanceCents: 0, holdUntil: null,
      can: { ready: false, backToNew: false, handOver: false, cancel: false, recordPayment: false, resendReceived: false, resendReady: false },
    });
    expect(d.lines.every((l) => !l.canSwap)).toBe(true);
    expect(texts(d).pop()).toBe(`Cancelled by ${ADMIN_NAME} · items put back in stock · family emailed`);
    expect([await stockOf(cap.variantId), await stockOf(scarf.variantId)]).toEqual([5, 4]);
    expect((await movements(cap.variantId)).pop()).toEqual({ delta: 2, resulting_qty: 5, reason: 'cancel', order_id: o.order_id });
    expect((await pool().query('SELECT 1 FROM charges WHERE charge_id = $1', [chargeId])).rowCount).toBe(0);
    expect(await outbox()).toEqual([expect.objectContaining({
      kind: 'shop_order_cancelled', recipient_email: 'sara.khan@example.com', dedupe_key: `shop:cancelled:${o.order_id}`,
    })]);
    expect(await orderRow(o.order_id)).toMatchObject({ cancelled_by: '550e8400-e29b-41d4-a716-446655440000', cancel_reason: 'office' });

    // Still listed (under Cancelled) and still on the family's link.
    expect((await list('?status=cancelled')).orders.map((r) => r.orderId)).toEqual([o.order_id]);
    const view = await familyPage(o.public_token);
    expect(view).toMatchObject({ status: 'cancelled', balanceCents: 0, canPayOnline: false });
    expect(view.order).toMatchObject({ status: 'cancelled', cancelReason: 'office', cancelNote: 'We ran out of caps, sorry.' });
    const start = await payStart(o.public_token);
    expect(start.body).toEqual({ status: 'failed', code: 'ORDER_CANCELLED', message: 'The school cancelled this order. Nothing was charged.' });

    // Nothing more can be done to it.
    for (const [method, path, body] of [['post', '/cancel', {}], ['post', '/ready', {}], ['put', '/handed-over', { all: true }],
      ['post', '/payment', { kind: 'cash' }], ['post', '/resend', { kind: 'received' }],
      ['post', '/swap', { lineId: scarfLine.lineId, variantId: cap.variantId }]]) {
      const res = await orderReq(method, o.order_id, path).send(body);
      expect([path, res.status, res.body.code, res.body.message]).toEqual([path, 409, 'CANCELLED', 'This order was cancelled.']);
    }

    // The email: the note, nothing charged, back to the shop.
    const { message } = await shopEmails.cancelledHandler.build(await job('shop_order_cancelled'));
    expect(message.subject).toBe('Your order #1001 was cancelled');
    expect(message.html).toContain('We ran out of caps, sorry.');
    expect(message.html).toContain('Nothing was charged.');
    expect(message.html).toContain('Back to the shop');
    expect(message.html).toContain('http://localhost:3000/maple/shop');
  });

  it('without putting the items back, and without the email', async () => {
    const { cap, o } = await twoItemOrder();
    await pool().query('DELETE FROM email_outbox');
    const d = (await expectStatus(orderReq('post', o.order_id, '/cancel').send({ restock: false, notify: false }), 200)).body.data;
    expect(d).toMatchObject({ status: 'cancelled', cancelNote: null });
    expect(texts(d).pop()).toBe(`Cancelled by ${ADMIN_NAME}`);
    expect(await stockOf(cap.variantId)).toBe(3);
    expect(await outbox()).toEqual([]);
    const res = await orderReq('post', o.order_id, '/cancel').send({ note: 'x'.repeat(501) });
    expect(res.status).toBe(400);
  });

  it('refused once money is on it; the family’s open card page is closed first, and found paid it refuses too', async () => {
    await connectCards();
    const { variantId } = await simpleProduct('Hoodie', { priceCents: 4000 });
    await openShop();

    // Part paid at the counter.
    const partPaid = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(orderReq('post', partPaid.order_id, '/payment').send({ kind: 'cash', amountCents: 500 }), 200);
    let res = await orderReq('post', partPaid.order_id, '/cancel').send({});
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'PAID', 'This order has been paid. Refund it in Finance → Payments; a full refund cancels the order.']);
    expect((await orderRow(partPaid.order_id)).status).toBe('new');

    // The family opened the card page for an office order: it is closed, then the order cancelled.
    const open = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(payStart(open.public_token), 200);
    const page = (await chargeOf(open.order_id)).checkout_session_id;
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce(session({ id: page }));
    await expectStatus(orderReq('post', open.order_id, '/cancel').send({}), 200);
    expect(mockClient.expireCheckoutSession).toHaveBeenCalledWith(ACCT, page);
    expect((await orderRow(open.order_id)).status).toBe('cancelled');

    // Paid on that page a moment ago: the payment is recorded and the cancel refused.
    const justPaid = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(payStart(justPaid.public_token), 200);
    const c = await chargeOf(justPaid.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValue(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
    res = await orderReq('post', justPaid.order_id, '/cancel').send({});
    expect([res.status, res.body.code]).toEqual([409, 'PAID']);
    expect((await chargeOf(justPaid.order_id)).status).toBe('paid');
    expect((await orderRow(justPaid.order_id)).status).toBe('new');

    // Stripe out of reach: nothing is cancelled, try again.
    const unreachable = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(payStart(unreachable.public_token), 200);
    mockClient.retrieveCheckoutSession.mockReset();
    mockClient.retrieveCheckoutSession.mockRejectedValue(Object.assign(new Error('Stripe HTTP 500'), { name: 'StripeApiError', status: 500 }));
    res = await orderReq('post', unreachable.order_id, '/cancel').send({});
    expect([res.status, res.body.code]).toEqual([502, 'STRIPE_RETRY']);
    expect((await orderRow(unreachable.order_id)).status).toBe('new');
  });
});

describe('sending an email again', () => {
  it('whatever was sent before, written to the history once', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    let res = await orderReq('post', o.order_id, '/resend').send({ kind: 'ready' });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOT_SENT_YET', "This order hasn't been marked ready yet."]);
    expect((await orderReq('post', o.order_id, '/resend').send({ kind: 'nope' })).status).toBe(400);

    res = await expectStatus(orderReq('post', o.order_id, '/resend').send({ kind: 'received' }), 200);
    expect(res.body.data).toEqual({ sent: true });
    expect((await outbox()).filter((e) => e.kind === 'shop_order_received')).toHaveLength(2);
    await expectStatus(orderReq('post', o.order_id, '/ready').send({}), 200);
    await expectStatus(orderReq('post', o.order_id, '/resend').send({ kind: 'ready' }), 200);
    expect((await outbox()).filter((e) => e.kind === 'shop_order_ready')).toHaveLength(2);

    await deliverQueuedEmails(pool());
    expect(texts(await detail(o.order_id))).toEqual([
      'Placed by Sara Khan · 1 item, $12.00 · to pay at the office',
      `Order confirmation sent again to sara.khan@example.com by ${ADMIN_NAME}`,
      `Marked ready by ${ADMIN_NAME} · family emailed`,
      `The “ready” email sent again to sara.khan@example.com by ${ADMIN_NAME}`,
      'Order confirmation emailed to sara.khan@example.com',
    ]);
  });
});

describe('bulk ready', () => {
  it('marks the new ones of up to 100 orders ready and emails each family; skips the rest', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const [a, b, c] = [await placed([{ variantId, quantity: 1 }]), await placed([{ variantId, quantity: 1 }]), await placed([{ variantId, quantity: 1 }])];
    await expectStatus(orderReq('post', b.order_id, '/ready').send({ notify: false }), 200);
    await pool().query('DELETE FROM email_outbox');
    const res = await expectStatus(admin('post', '/api/shop/orders/bulk/ready').send({ orderIds: [a.order_id, b.order_id, c.order_id, c.order_id, 'nope', crypto.randomUUID()] }), 200);
    expect(res.body.data).toEqual({ ready: 2, skipped: 3 });
    expect((await outbox()).map((e) => [e.kind, e.subject_id]).sort()).toEqual([['shop_order_ready', a.order_id], ['shop_order_ready', c.order_id]].sort());
    for (const [body, message] of [[{ orderIds: [] }, 'Choose at least one order.'], [{ orderIds: Array.from({ length: 101 }, () => crypto.randomUUID()) }, 'Choose up to 100 orders at a time.']]) {
      const refused = await admin('post', '/api/shop/orders/bulk/ready').send(body);
      expect([refused.status, refused.body.message]).toEqual([400, message]);
    }
  });
});

describe('packing slips, totals by item and the CSVs', () => {
  it('slips: one per order, by grade, then student, then order number', async () => {
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }, { label: 'M' }]);
    await openShop({ name: 'Falcons Shop' });
    const zara = await placed([{ variantId: polo.size.S, quantity: 1 }], { student: { name: 'Zara Noor', grade: '5' }, note: 'Blue bag' });
    const adam = await placed([{ variantId: polo.size.M, quantity: 2 }], { student: { name: 'Adam Lee', grade: '5' }, fulfilment: 'send_home' });
    const bea = await placed([{ variantId: polo.size.S, quantity: 1 }], { student: { name: 'Bea Park', grade: 'SK' } });
    const none = await placed([{ variantId: polo.size.S, quantity: 1 }], { student: { name: 'Cy Doe' } });
    await expectStatus(orderReq('post', adam.order_id, '/payment').send({ kind: 'cash' }), 200);

    const all = (await expectStatus(admin('get', '/api/shop/orders/slips?status=new'), 200)).body.data;
    expect(all.shopName).toBe('Falcons Shop');
    expect(all.schoolName).toBe('Al Haadi Academy');
    expect(all.slips.map((s) => s.orderNumber)).toEqual([bea.order_number, adam.order_number, zara.order_number, none.order_number]);
    expect(all.slips[1]).toEqual({
      orderId: adam.order_id, orderNumber: adam.order_number, placedAt: expect.any(String), buyerName: 'Sara Khan', forWhom: 'Adam Lee, Grade 5',
      grade: '5', fulfilment: 'send_home', payment: 'paid', balanceCents: 0, note: 'Please wrap it.', channel: 'online', placedBy: null,
      discountCents: 0, discountCode: null, staffOrder: false,
      lines: [{
        name: 'Polo shirt', sizeLabel: 'M', quantity: 2, handedOver: 0, studentName: null, kind: 'item', lineId: expect.any(String), parentLineId: null,
      }],
    });
    expect(all.slips[2]).toMatchObject({ payment: 'to_pay', balanceCents: 2800, note: 'Blue bag' });

    const two = (await expectStatus(admin('get', `/api/shop/orders/slips?ids=${zara.order_id},${bea.order_id},nope`), 200)).body.data;
    expect(two.slips.map((s) => s.orderId)).toEqual([bea.order_id, zara.order_id]);
    const res = await admin('get', '/api/shop/orders/slips');
    expect([res.status, res.body.message]).toEqual([400, 'Choose which orders to print.']);
    const tooMany = await admin('get', `/api/shop/orders/slips?ids=${Array.from({ length: 101 }, () => crypto.randomUUID()).join(',')}`);
    expect(tooMany.status).toBe(400);
  });

  it('totals by item over a date range (the last 30 days unless said), and both CSVs', async () => {
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }, { label: 'M' }]);
    const cap = await simpleProduct('=Cap', { priceCents: 1200 });
    await openShop();
    const first = await placed([{ variantId: polo.size.S, quantity: 2 }, { variantId: cap.variantId, quantity: 1 }]);
    await placed([{ variantId: polo.size.S, quantity: 1 }, { variantId: polo.size.M, quantity: 1 }], { buyer: { name: 'Lee, "Jo"', email: 'jo@example.com' } });
    const gone = await placed([{ variantId: polo.size.M, quantity: 5 }]);
    await expectStatus(orderReq('post', gone.order_id, '/cancel').send({}), 200);
    const poloLine = (await detail(first.order_id)).lines[0];
    await expectStatus(orderReq('put', first.order_id, '/handed-over').send({ lines: [{ lineId: poloLine.lineId, handedOver: 1 }] }), 200);

    const totals = (await expectStatus(admin('get', '/api/shop/reports/items'), 200)).body.data;
    expect(totals.from).toBe(torontoDay(-29));
    expect(totals.to).toBe(torontoDay(0));
    expect(totals.items).toEqual([
      { productId: cap.product.productId, variantId: cap.variantId, name: '=Cap', sizeLabel: null, ordered: 1, handedOver: 0, toHandOver: 1, amountCents: 1200 },
      { productId: polo.product.productId, variantId: polo.size.S, name: 'Polo shirt', sizeLabel: 'S', ordered: 3, handedOver: 1, toHandOver: 2, amountCents: 8400 },
      { productId: polo.product.productId, variantId: polo.size.M, name: 'Polo shirt', sizeLabel: 'M', ordered: 1, handedOver: 0, toHandOver: 1, amountCents: 2800 },
    ]);
    expect(totals.totals).toEqual({ ordered: 5, handedOver: 1, toHandOver: 4, amountCents: 12400 });
    expect((await expectStatus(admin('get', `/api/shop/reports/items?from=${torontoDay(1)}`), 400)).body.message).toBe('The end date is before the start date.');
    expect((await expectStatus(admin('get', `/api/shop/reports/items?from=${torontoDay(1)}&to=${torontoDay(3)}`), 200)).body.data.items).toEqual([]);
    expect((await admin('get', '/api/shop/reports/items?from=2026-02-30')).status).toBe(400);

    const itemsCsv = await expectStatus(admin('get', '/api/shop/reports/items.csv'), 200);
    expect(itemsCsv.headers['content-type']).toMatch(/text\/csv/);
    expect(itemsCsv.headers['content-disposition']).toBe(`attachment; filename="shop-totals-${torontoDay(-29)}-to-${torontoDay(0)}.csv"`);
    expect(itemsCsv.text.split('\r\n')).toEqual([
      'Item,Size,Ordered,Handed over,Still to hand over,Amount',
      "'=Cap,,1,0,1,$12.00",
      'Polo shirt,S,3,1,2,$84.00',
      'Polo shirt,M,1,0,1,$28.00',
      'Total,,5,1,4,$124.00',
      '',
    ]);

    const ordersCsv = await expectStatus(admin('get', '/api/shop/orders.csv'), 200);
    const rows = ordersCsv.text.trim().split('\r\n');
    expect(rows[0]).toBe('Order,Placed,Status,Payment,Buyer,Email,Phone,For,Item,Size,Quantity,Handed over,Unit price,Amount,Student,Grade,Getting it,Order total,Still owed,Family note,Office note,Placed at,Placed by,In bundle,List amount,Discount,Why,Code');
    // One row per line, newest order first: the cancelled one, the second, then the first (two lines).
    expect(rows).toHaveLength(1 + 1 + 2 + 2);
    expect(rows[2]).toBe(`#1002,${torontoDay(0)},New,To pay,"Lee, ""Jo""",jo@example.com,,"Aisha Khan, Grade 5",Polo shirt,S,1,0,$28.00,$28.00,Aisha Khan,5,Pickup,$56.00,$56.00,Please wrap it.,,Online,,,$28.00,,,`);
    expect(rows[5]).toMatch(/^#1001,.*,'=Cap,,1,0,\$12\.00,\$12\.00,/);
    const cancelledOnly = (await expectStatus(admin('get', '/api/shop/orders.csv?status=cancelled'), 200)).text.trim().split('\r\n');
    expect(cancelledOnly.slice(1).map((r) => r.split(',')[0])).toEqual(['#1003']);
    expect((await expectStatus(admin('get', '/api/shop/orders.csv?q=jo%40example'), 200)).text.trim().split('\r\n')).toHaveLength(3);
  });
});

describe('the QR code', () => {
  it('for the shop’s full link; 404 when the school has no link name', async () => {
    const res = (await expectStatus(admin('get', '/api/shop/settings/qr'), 200)).body.data;
    expect(res.url).toBe('http://localhost:3000/maple/shop');
    expect(res.svg).toMatch(/^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    await pool().query('UPDATE schools SET slug = NULL WHERE school_code = $1', [SCHOOL]);
    const none = await admin('get', '/api/shop/settings/qr');
    expect([none.status, none.body.code]).toEqual([404, 'NO_LINK']);
  });
});

describe('the ledger', () => {
  it('names a shop charge’s order status (none while a card order waits for its payment)', async () => {
    await connectCards();
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const card = await placed([{ variantId, quantity: 1 }], { method: 'card' });
    const office = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(orderReq('post', office.order_id, '/ready').send({}), 200);
    const charges = (await expectStatus(admin('get', '/api/payments/charges?source=shop'), 200)).body.data;
    const byOrder = Object.fromEntries(charges.map((c) => [c.shopOrderId, c.orderStatus]));
    expect(byOrder).toEqual({ [card.order_id]: null, [office.order_id]: 'ready' });
    const one = (await expectStatus(admin('get', `/api/payments/charges/${office.charge_id}`), 200)).body.data;
    expect(one).toMatchObject({ shopOrderId: office.order_id, orderStatus: 'ready' });
  });
});

describe('who may, and which school', () => {
  const ROUTES = (id, lineId) => [
    ['get', '/api/shop/orders'], ['get', '/api/shop/orders.csv'], ['get', '/api/shop/orders/slips?status=new'],
    ['post', '/api/shop/orders/bulk/ready'], ['get', `/api/shop/orders/${id}`], ['post', `/api/shop/orders/${id}/ready`],
    ['post', `/api/shop/orders/${id}/back-to-new`], ['put', `/api/shop/orders/${id}/handed-over`], ['post', `/api/shop/orders/${id}/swap`],
    ['get', `/api/shop/orders/${id}/swap-options/${lineId}`], ['put', `/api/shop/orders/${id}/note`], ['post', `/api/shop/orders/${id}/payment`],
    ['post', `/api/shop/orders/${id}/cancel`], ['post', `/api/shop/orders/${id}/resend`], ['get', '/api/shop/reports/items'],
    ['get', '/api/shop/reports/items.csv'], ['get', '/api/shop/settings/qr'],
  ];

  it('needs the shop permission: a teacher, or Finance alone, is refused everywhere and changes nothing', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    const lineId = (await detail(o.order_id)).lines[0].lineId;
    const financeOnly = { userId: '550e8400-e29b-41d4-a716-446655440322', email: 'bursar@example.com', role: 'TEACHER' };
    await giveRole(financeOnly, ['finance']);
    for (const who of [TEACHER, financeOnly]) {
      for (const [method, url] of ROUTES(o.order_id, lineId)) {
        const res = await as(who)(method, url).send({ notify: false, all: true, kind: 'cash', orderIds: [o.order_id] });
        expect([who.email, method, url, res.status]).toEqual([who.email, method, url, 403]);
      }
    }
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'new' });
    const clerk = { userId: '550e8400-e29b-41d4-a716-446655440321', email: 'clerk@example.com', role: 'TEACHER' };
    await giveRole(clerk, ['shop']);
    await expectStatus(as(clerk)('post', `/api/shop/orders/${o.order_id}/ready`).send({}), 200);
  });

  it('another school sees none of our orders, and can’t change one', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    const lineId = (await detail(o.order_id)).lines[0].lineId;
    await seedOtherSchool();
    const theirs = as(OTHER_ADMIN);
    expect((await expectStatus(theirs('get', '/api/shop/orders'), 200)).body.data).toMatchObject({ orders: [], counts: { all: 0 } });
    for (const [method, url] of ROUTES(o.order_id, lineId).filter(([, url]) => url.includes(o.order_id))) {
      const body = url.endsWith('/resend') ? { kind: 'received' } : { all: true, kind: 'cash', officeNote: 'Mine', lineId, variantId };
      const res = await theirs(method, url).send(body);
      expect([method, url, res.status]).toEqual([method, url, 404]);
    }
    const slips = (await expectStatus(theirs('get', `/api/shop/orders/slips?ids=${o.order_id}`), 200)).body.data;
    expect(slips.slips).toEqual([]);
    expect((await expectStatus(theirs('post', '/api/shop/orders/bulk/ready').send({ orderIds: [o.order_id] }), 200)).body.data).toEqual({ ready: 0, skipped: 1 });
    expect((await expectStatus(theirs('get', '/api/shop/reports/items'), 200)).body.data.items).toEqual([]);
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'new', office_note: null });
    expect((await expectStatus(theirs('get', '/api/shop/summary'), 200)).body.data.newOrders).toBe(0);
  });
});
