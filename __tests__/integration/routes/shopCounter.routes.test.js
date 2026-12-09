// School Shop slice 5 against the real schema: selling at the counter. The
// counter's quote (open or closed, families only, a passed order-by date and
// most per order ignored, stock still counts), a counter order placed in the
// same one transaction as an online order with each way of paying (cash in
// full or in part, a cheque, other, too much refused, card on their phone,
// later at the office), taking it now, a student found by name (with their
// guardians) or a typed person, no email meaning no family email, stock
// refused, the same key twice, the emails (no new-order email to the office,
// the family's confirmation, low stock), the office's list and detail saying
// counter and by whom, the pay link and its QR code, and who may use them.
// Stripe and Resend are fakes.
const mockClient = {
  mode: 'test',
  livemode: false,
  createCheckoutSession: jest.fn(),
  retrieveCheckoutSession: jest.fn(),
  expireCheckoutSession: jest.fn(),
  listPaymentMethodDomains: jest.fn(),
  createPaymentMethodDomain: jest.fn(),
  retrievePaymentIntent: jest.fn(),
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
  SCHOOL, OTHER_SCHOOL, OTHER_ADMIN, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole, newProduct, patchProduct, addRate,
  torontoDay,
} = require('../../helpers/shopFixtures');
const {
  quote: publicQuote, seedSchool, connectCards, openShop, seedFamily, addStudent, productWithSizes, simpleProduct,
} = require('../../helpers/storefrontFixtures');
const {
  orderRow, chargeOf, stockOf, outbox, job, placed, detail, list, familyPage, orderReq,
} = require('../../helpers/shopOfficeFixtures');
const officeQ = require('../../../queries/shopOffice.queries');
const shopEmails = require('../../../services/shop/orderEmails');

const ADMIN_NAME = 'Office Admin';
const ADMIN_EMAIL = 'admin@test.com';
const texts = (d) => d.history.map((h) => h.text);
const kinds = async () => (await outbox()).map((e) => `${e.kind} ${e.recipient_email}`);

const counterQuote = (items, who = admin) => who('post', '/api/shop/orders/quote').send({ items });
const counterBody = (over = {}) => ({
  clientKey: crypto.randomUUID(),
  buyer: { name: 'Dana Walk-in', email: 'dana@example.com', phone: '416-555-0199' },
  handover: 'pickup',
  payment: { method: 'later' },
  ...over,
});
/** The counter's quote, then the order at its total; answers the response. */
async function counter(items, over = {}, who = admin) {
  const q = await expectStatus(counterQuote(items.map(({ variantId, quantity }) => ({ variantId, quantity })), who), 200);
  return who('post', '/api/shop/orders').send(counterBody({ items, expectedTotalCents: q.body.data.totalCents, ...over }));
}
const counterOrder = async (items, over = {}, who = admin) => (await expectStatus(counter(items, over, who), 201)).body.data;
const countOrders = async () => (await pool().query('SELECT count(*)::int AS n FROM shop_orders')).rows[0].n;

beforeEach(async () => {
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  await seedSchool();
});

describe('the counter’s quote', () => {
  it('ignores the shop being closed, families only, a passed order-by date and most per order; stock still counts', async () => {
    const gala = await simpleProduct('Gala ticket', { priceCents: 2000, whoCanOrder: 'families', maxPerOrder: 2, orderBy: torontoDay(-1) });
    const polo = await productWithSizes('Polo', [{ label: 'S', stockQty: 3 }, { label: 'M', stockQty: 0 }, { label: 'L', stockQty: 60 }, { label: 'Old', stockQty: 4, hidden: true }]);
    await openShop({ whoCanOrder: 'families' });
    await expectStatus(admin('put', '/api/shop/settings').send({ isOpen: false }), 200);
    // Families can't even quote now.
    expect((await publicQuote([{ variantId: gala.variantId, quantity: 1 }])).status).toBe(403);

    const q = (await expectStatus(counterQuote([
      { variantId: gala.variantId, quantity: 5 },
      { variantId: polo.size.S, quantity: 5 },
      { variantId: polo.size.M, quantity: 1 },
      { variantId: polo.size.L, quantity: 40 },
      { variantId: polo.size.Old, quantity: 1 },
    ]), 200)).body.data;
    expect(q.lines.map((l) => l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity])).toEqual([
      null, ['LIMITED', 'Only 3 left.', 3], ['SOLD_OUT', 'Sold out.', undefined], null, null,
    ]);
    expect(q.lines.map((l) => l.maxQuantity)).toEqual([99, 3, 0, 60, 4]);
    expect([q.canOrder, q.subtotalCents]).toEqual([false, 5 * 2000 + 40 * 2800 + 2800]);
  });

  it('a draft with a price sells; one without a price, an archived product or another school’s size is gone', async () => {
    await seedOtherSchool();
    const draft = await newProduct('Draft scarf');
    await patchProduct(draft.productId, { priceCents: 900 });
    const bare = await newProduct('No price yet');
    const old = await simpleProduct('Old cap', { priceCents: 1000 });
    await expectStatus(admin('post', `/api/shop/products/${old.product.productId}/status`).send({ status: 'archived' }), 200);
    const theirs = await as(OTHER_ADMIN)('post', '/api/shop/products').send({ name: 'Their cap' });
    const q = (await expectStatus(counterQuote([
      { variantId: draft.variants[0].variantId, quantity: 1 },
      { variantId: bare.variants[0].variantId, quantity: 1 },
      { variantId: old.variantId, quantity: 1 },
      { variantId: theirs.body.data.variants[0].variantId, quantity: 1 },
    ]), 200)).body.data;
    expect(q.lines.map((l) => l.problem && l.problem.code)).toEqual([null, 'GONE', 'GONE', 'GONE']);
    expect(q.lines[0]).toMatchObject({ name: 'Draft scarf', unitPriceCents: 900, amountCents: 900 });
  });

  it('a line is at most 99, and the same size twice is one line', async () => {
    const { variantId } = await simpleProduct('Pencil', { priceCents: 100 });
    const res = await counterQuote([{ variantId, quantity: 100 }]);
    expect([res.status, res.body.message]).toEqual([400, 'An order can have up to 99 of one item.']);
    const merged = (await expectStatus(counterQuote([{ variantId, quantity: 50 }, { variantId, quantity: 40 }]), 200)).body.data;
    expect(merged.lines.map((l) => l.quantity)).toEqual([90]);
    expect((await counterQuote([{ variantId, quantity: 50 }, { variantId, quantity: 50 }])).status).toBe(400);
  });
});

describe('a counter order', () => {
  it('cash in full, taken now: one transaction with the order (made at the counter, by whom), its stock, the ledger’s payment and every item handed over', async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await productWithSizes('Polo', [{ label: 'S', stockQty: 10 }, { label: 'M' }], { taxRateId: hst });
    const d = await counterOrder(
      [{ variantId: polo.size.S, quantity: 2 }, { variantId: polo.size.M, quantity: 1 }],
      { handover: 'now', payment: { method: 'cash', note: 'Exact change' }, note: 'Paid at the fair' },
    );
    expect(d).toMatchObject({
      channel: 'counter', placedBy: ADMIN_NAME, method: 'office', fulfilment: 'pickup', status: 'handed_over', payment: 'paid',
      buyerName: 'Dana Walk-in', buyerEmail: 'dana@example.com', buyerPhone: '416-555-0199', note: null, officeNote: 'Paid at the fair',
      itemCount: 3, handedOverCount: 3, subtotalCents: 8400, taxCents: 1092, totalCents: 9492, balanceCents: 0, amountPaidCents: 9492, holdUntil: null,
    });
    expect(d.lines.map((l) => [l.sizeLabel, l.quantity, l.handedOver, l.handedOverBy])).toEqual([['S', 2, 2, ADMIN_NAME], ['M', 1, 1, ADMIN_NAME]]);
    expect(texts(d)).toEqual([
      `Made at the counter by ${ADMIN_NAME} · 3 items, $94.92`,
      `Cash payment of $94.92 recorded by ${ADMIN_NAME}`,
      `Handed over by ${ADMIN_NAME}: Polo · S × 2, Polo · M`,
    ]);
    const o = await orderRow(d.orderId);
    expect(o).toMatchObject({ channel: 'counter', placed_by: '550e8400-e29b-41d4-a716-446655440000', status: 'handed_over', hold_until: expect.any(Date) });
    expect(await stockOf(polo.size.S)).toBe(8);
    expect((await pool().query('SELECT reason, delta, user_id FROM shop_stock_movements WHERE order_id = $1', [d.orderId])).rows)
      .toEqual([{ reason: 'order', delta: -2, user_id: '550e8400-e29b-41d4-a716-446655440000' }]);
    const c = await chargeOf(d.orderId);
    expect(c).toMatchObject({ status: 'paid', chosen_method: 'offline', payer_email: 'dana@example.com', amount_paid_cents: 9492 });
    const pays = (await pool().query('SELECT kind, amount_cents, note, status FROM charge_payments WHERE charge_id = $1', [c.charge_id])).rows;
    expect(pays).toEqual([{ kind: 'cash', amount_cents: 9492, note: 'Exact change', status: 'succeeded' }]);
    // The family's confirmation and the ledger's receipt; no new-order email to the office (it made it).
    expect(await kinds()).toEqual(['payment_receipt dana@example.com', 'shop_order_received dana@example.com']);

    const { message } = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(message.html).toContain('Thank you for your order at the office.');
    expect(message.html).toContain('Handed over at the office.');
    expect(message.html).toContain('Paid in cash');
  });

  it('part cash leaves the rest owed at the office; a cheque and other; more than the total is refused with nothing saved', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 2800, stockQty: 10 });
    const part = await counterOrder([{ variantId, quantity: 1 }], { payment: { method: 'cash', amountCents: 1000 } });
    expect(part).toMatchObject({ status: 'new', payment: 'part_paid', balanceCents: 1800, amountPaidCents: 1000, can: expect.objectContaining({ recordPayment: true }) });
    expect((await orderRow(part.orderId)).hold_until).toBeTruthy();
    const cheque = await counterOrder([{ variantId, quantity: 1 }], { payment: { method: 'cheque' } });
    expect(texts(cheque)[1]).toBe(`Cheque of $28.00 recorded by ${ADMIN_NAME}`);
    const other = await counterOrder([{ variantId, quantity: 1 }], { payment: { method: 'other', amountCents: 2800, note: 'Gift card' } });
    expect([other.payment, texts(other)[1]]).toEqual(['paid', `Payment of $28.00 recorded by ${ADMIN_NAME}`]);

    const before = [await countOrders(), await stockOf(variantId)];
    const much = await counter([{ variantId, quantity: 1 }], { payment: { method: 'cash', amountCents: 2801 } });
    expect([much.status, much.body.code, much.body.message, much.body.data]).toEqual([409, 'TOO_MUCH', "That's more than the total. It comes to $28.00.", { owedCents: 2800 }]);
    expect([await countOrders(), await stockOf(variantId)]).toEqual(before);
    for (const bad of [0, -5, 1.5, '10']) {
      const res = await counter([{ variantId, quantity: 1 }], { payment: { method: 'cash', amountCents: bad } });
      expect([res.status, res.body.message]).toEqual([400, 'Enter an amount of $0.01 or more.']);
    }
    const how = await counter([{ variantId, quantity: 1 }], { payment: { method: 'bitcoin' } });
    expect([how.status, how.body.message]).toEqual([400, "Choose how they're paying."]);
    const handover = await counter([{ variantId, quantity: 1 }], { handover: 'drone' });
    expect([handover.status, handover.body.message]).toEqual([400, 'Choose how they get it: now, picked up later, or sent home.']);
  });

  it('card on their phone: saved unpaid and held; its pay link and QR code; the confirmation says it can be paid by card; refused without cards', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 2800, stockQty: 10 });
    const refused = await counter([{ variantId, quantity: 1 }], { payment: { method: 'card_link' } });
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([409, 'PAYMENTS_UNAVAILABLE', "Your school isn't taking card payments right now."]);
    expect(await countOrders()).toBe(0);

    await connectCards();
    await openShop({ holdDays: 5 });
    const d = await counterOrder([{ variantId, quantity: 1 }], { payment: { method: 'card_link' }, handover: 'now' });
    expect(d).toMatchObject({ method: 'office', payment: 'to_pay', balanceCents: 2800, status: 'handed_over', can: expect.objectContaining({ payByCard: true }) });
    const o = await orderRow(d.orderId);
    expect(Math.abs(new Date(o.hold_until) - Date.now() - 5 * 86400000)).toBeLessThan(120000);
    const link = (await expectStatus(orderReq('get', d.orderId, '/pay-link'), 200)).body.data;
    expect(link.url).toBe(`http://localhost:3000/pay/${o.public_token}`);
    expect(link.svg).toMatch(/^<svg[^>]*xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
    expect((await familyPage(o.public_token)).canPayOnline).toBe(true);
    const { message } = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(message.html).toContain('You can pay by card on your order page.');
    expect(message.html).toContain('See your order and pay');
    expect(await kinds()).toEqual(['shop_order_received dana@example.com']);
  });

  it('pay later at the office: saved unpaid and held like any office order; sent home', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 2800 });
    const d = await counterOrder([{ variantId, quantity: 2 }], { handover: 'send_home' });
    expect(d).toMatchObject({ status: 'new', fulfilment: 'send_home', payment: 'to_pay', holdUntil: expect.any(String), can: expect.objectContaining({ payByCard: false }) });
    expect(texts(d)).toEqual([`Made at the counter by ${ADMIN_NAME} · 2 items, $56.00`]);
  });

  it('a student found by name: the search offers their guardians; the lines are theirs; a guardian buys', async () => {
    const kids = await seedFamily(['Aisha Khan']);
    await pool().query(`UPDATE students_all SET mother_name = 'Mona Khan', mother_email = 'Mona@Example.com', father_email = 'not an email' WHERE student_id = $1`, [kids['Aisha Khan']]);
    await addStudent('Aisha Brown', '3');
    await seedOtherSchool();
    await addStudent('Aisha Other', '4', OTHER_SCHOOL);

    const found = (await expectStatus(admin('get', '/api/shop/counter/people?q=aish'), 200)).body.data;
    expect(found.students.map((s) => s.name)).toEqual(['Aisha Brown', 'Aisha Khan']);
    expect(found.students[1]).toEqual({
      studentId: kids['Aisha Khan'], name: 'Aisha Khan', grade: '5',
      guardians: [{ name: 'Sara Khan', email: 'sara.khan@example.com' }, { name: 'Mona Khan', email: 'mona@example.com' }],
    });
    expect(found.students[0].guardians).toEqual([]);
    expect((await expectStatus(admin('get', '/api/shop/counter/people?q=a'), 200)).body.data).toEqual({ students: [] });
    expect((await expectStatus(admin('get', '/api/shop/counter/people'), 200)).body.data).toEqual({ students: [] });

    const { variantId } = await simpleProduct('Agenda', { priceCents: 1200 });
    const cap = await simpleProduct('Cap', { priceCents: 1000 });
    const d = await counterOrder(
      [{ variantId, quantity: 1, studentId: kids['Aisha Khan'] }, { variantId: cap.variantId, quantity: 1 }],
      { buyer: { name: 'Mona Khan', email: 'mona@example.com' }, student: { name: 'Ignored' } },
    );
    expect(d).toMatchObject({ buyerName: 'Mona Khan', forWhom: 'Aisha Khan Gr 5', studentName: null });
    expect(d.lines.map((l) => [l.studentName, l.studentGrade])).toEqual([['Aisha Khan', '5'], ['Aisha Khan', '5']]);
    expect((await chargeOf(d.orderId)).student_id).toBe(kids['Aisha Khan']);

    // No buyer named: the student is.
    const own = await counterOrder([{ variantId, quantity: 1, studentId: kids['Aisha Khan'] }], { buyer: { name: '', email: null } });
    expect([own.buyerName, own.buyerEmail]).toEqual(['Aisha Khan', null]);

    // Another school's student, or one that doesn't exist.
    const other = (await pool().query('SELECT student_id FROM students WHERE school = $1', [OTHER_SCHOOL])).rows[0].student_id;
    for (const studentId of [other, crypto.randomUUID(), 'nope']) {
      const res = await counter([{ variantId, quantity: 1, studentId }]);
      expect([res.status, res.body.message]).toEqual([404, "That student wasn't found."]);
    }
  });

  it('someone who isn’t a student: a name is enough; no email means no email to the family, now or later', async () => {
    const { variantId } = await simpleProduct('Mug', { priceCents: 1500 });
    const d = await counterOrder([{ variantId, quantity: 1 }], { buyer: { name: 'Mr Lee' }, payment: { method: 'cash', amountCents: 500 } });
    expect(d).toMatchObject({ buyerName: 'Mr Lee', buyerEmail: null, buyerPhone: null, forWhom: '', payment: 'part_paid' });
    expect(d.can).toMatchObject({ resendReceived: false, resendReady: false });
    expect(await outbox()).toEqual([]);
    // The rest at the office later: still no receipt to anyone.
    await expectStatus(orderReq('post', d.orderId, '/payment').send({ kind: 'cash' }), 200);
    await expectStatus(orderReq('post', d.orderId, '/ready').send({ notify: true }), 200);
    expect(await outbox()).toEqual([]);
    const resend = await orderReq('post', d.orderId, '/resend').send({ kind: 'received' });
    expect([resend.status, resend.body.code, resend.body.message]).toEqual([409, 'NO_EMAIL', "There's no email address on this order."]);
    await expectStatus(admin('post', `/api/shop/orders/${(await counterOrder([{ variantId, quantity: 1 }], { buyer: { name: 'Ms Ray' } })).orderId}/cancel`).send({ notify: true }), 200);
    expect(await outbox()).toEqual([]);

    // A typed student, with nobody else named.
    const typed = await counterOrder([{ variantId, quantity: 1 }], { buyer: { name: null }, student: { name: 'Omar Ali', grade: '6' } });
    expect(typed).toMatchObject({ buyerName: 'Omar Ali', studentName: 'Omar Ali', studentGrade: '6', forWhom: 'Omar Ali, Grade 6' });

    const nobody = await counter([{ variantId, quantity: 1 }], { buyer: { name: ' ', email: null } });
    expect([nobody.status, nobody.body.message]).toEqual([400, "Add who it's for."]);
    const email = await counter([{ variantId, quantity: 1 }], { buyer: { name: 'X', email: 'not an email' } });
    expect([email.status, email.body.message]).toEqual([400, 'Check the email address, or leave it empty.']);
    const empty = await admin('post', '/api/shop/orders').send(counterBody({ items: [], expectedTotalCents: 0 }));
    expect([empty.status, empty.body.message]).toEqual([400, 'Add something to the order.']);
  });

  it('works with the shop closed, for families-only and order-by products, past their most per order', async () => {
    const gala = await simpleProduct('Gala ticket', { priceCents: 2000, whoCanOrder: 'families', maxPerOrder: 2, orderBy: torontoDay(-3) });
    await openShop({ whoCanOrder: 'families' });
    await expectStatus(admin('put', '/api/shop/settings').send({ isOpen: false, allowOffline: false }), 200);
    const d = await counterOrder([{ variantId: gala.variantId, quantity: 6 }]);
    expect([d.itemCount, d.totalCents, d.method]).toEqual([6, 12000, 'office']);
  });

  it('stock is refused as online: CART_CHANGED and OUT_OF_STOCK with the counter’s quote, nothing saved', async () => {
    const bottle = await simpleProduct('Bottle', { priceCents: 1000, stockQty: 2 });
    const q = (await expectStatus(counterQuote([{ variantId: bottle.variantId, quantity: 2 }]), 200)).body.data;
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: bottle.variantId, mode: 'set', quantity: 1, reason: 'count' }), 200);
    const changed = await admin('post', '/api/shop/orders').send(counterBody({ items: [{ variantId: bottle.variantId, quantity: 2 }], expectedTotalCents: q.totalCents }));
    expect([changed.status, changed.body.code]).toEqual([409, 'CART_CHANGED']);
    expect(changed.body.data.quote.lines[0].problem).toEqual({ code: 'LIMITED', message: 'Only 1 left.', availableQuantity: 1 });

    // Two at once for the last one: one wins.
    const body = () => counterBody({ items: [{ variantId: bottle.variantId, quantity: 1 }], expectedTotalCents: 1000 });
    const both = await Promise.all([admin('post', '/api/shop/orders').send(body()), admin('post', '/api/shop/orders').send(body())]);
    expect(both.map((r) => r.status).sort()).toEqual([201, 409]);
    const lost = both.find((r) => r.status === 409);
    expect(['OUT_OF_STOCK', 'CART_CHANGED']).toContain(lost.body.code);
    expect(lost.body.data.quote.lines[0].problem.code).toBe('SOLD_OUT');
    expect([await countOrders(), await stockOf(bottle.variantId)]).toEqual([1, 0]);
  });

  it('the same clientKey twice answers the first order (200), and saves one', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000, stockQty: 5 });
    const body = counterBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1000, payment: { method: 'cash' } });
    const first = await expectStatus(admin('post', '/api/shop/orders').send(body), 201);
    const again = await expectStatus(admin('post', '/api/shop/orders').send(body), 200);
    expect(again.body.data.orderId).toBe(first.body.data.orderId);
    const both = await Promise.all([1, 2].map(() => admin('post', '/api/shop/orders').send(body)));
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect([await countOrders(), await stockOf(variantId)]).toEqual([1, 4]);
    expect((await pool().query("SELECT count(*)::int AS n FROM charge_payments WHERE kind = 'cash'")).rows[0].n).toBe(1);
    const bad = await admin('post', '/api/shop/orders').send({ ...body, clientKey: 'nope' });
    expect(bad.status).toBe(400);
  });

  it('sends the low-stock email when it takes a size to the mark', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000, stockQty: 4 });
    await counterOrder([{ variantId, quantity: 2 }], { buyer: { name: 'Mr Lee' } });
    expect(await kinds()).toEqual([`shop_low_stock ${ADMIN_EMAIL}`]);
  });
});

describe('the office sees counter orders as such', () => {
  it('in the list (a Counter filter) and one order, with who made it; the daily summary leaves them out', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000 });
    await openShop({ notifyMode: 'daily' });
    const online = await placed([{ variantId, quantity: 1 }]);
    const made = await counterOrder([{ variantId, quantity: 1 }]);
    const all = await list();
    expect(all.orders.map((o) => [o.orderNumber, o.channel, o.placedBy])).toEqual([[made.orderNumber, 'counter', ADMIN_NAME], [online.order_number, 'online', null]]);
    expect((await list('?channel=counter')).orders.map((o) => o.orderId)).toEqual([made.orderId]);
    expect((await list('?channel=online')).orders.map((o) => o.orderId)).toEqual([online.order_id]);
    expect((await list('?channel=sideways')).orders).toHaveLength(2);
    expect((await detail(online.order_id))).toMatchObject({ channel: 'online', placedBy: null });

    const { rows } = await pool().query(officeQ.selectSummaryOrders, [SCHOOL, false, new Date(Date.now() - 3600000), new Date(Date.now() + 3600000)]);
    expect(rows.map((r) => r.order_id)).toEqual([online.order_id]);

    const slips = (await expectStatus(admin('get', `/api/shop/orders/slips?ids=${made.orderId},${online.order_id}`), 200)).body.data.slips;
    expect(slips.map((x) => [x.channel, x.placedBy])).toEqual(expect.arrayContaining([['counter', ADMIN_NAME], ['online', null]]));

    const csv = (await expectStatus(admin('get', '/api/shop/orders.csv'), 200)).text.trim().split('\r\n');
    // "In bundle" (slice 7), then "List amount", "Discount", "Why" and "Code" (slice 8): only the list amount for these.
    expect(csv[1]).toMatch(new RegExp(`,Counter,${ADMIN_NAME},,\\$\\d+\\.\\d\\d,,,$`));
    expect(csv[2]).toMatch(/,Online,,,\$\d+\.\d\d,,,$/);
  });
});

describe('the pay link', () => {
  it('for any unpaid order the family can pay by card now, online orders too; refused otherwise', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000 });
    await openShop();
    const online = await placed([{ variantId, quantity: 1 }]);
    const off = await orderReq('get', online.order_id, '/pay-link');
    expect([off.status, off.body.code, off.body.message]).toEqual([409, 'PAYMENTS_UNAVAILABLE', "Your school isn't taking card payments right now."]);
    expect((await detail(online.order_id)).can.payByCard).toBe(false);

    await connectCards();
    const link = (await expectStatus(orderReq('get', online.order_id, '/pay-link'), 200)).body.data;
    expect(link.url).toBe(`http://localhost:3000/pay/${online.public_token}`);
    expect((await detail(online.order_id)).can.payByCard).toBe(true);

    await expectStatus(orderReq('post', online.order_id, '/payment').send({ kind: 'cash', amountCents: 980 }), 200);
    const little = await orderReq('get', online.order_id, '/pay-link');
    expect([little.status, little.body.code]).toEqual([409, 'TOO_LITTLE']);
    await expectStatus(orderReq('post', online.order_id, '/payment').send({ kind: 'cash' }), 200);
    const paid = await orderReq('get', online.order_id, '/pay-link');
    expect([paid.status, paid.body.code, paid.body.message]).toEqual([409, 'NOTHING_OWED', 'There is nothing left to pay on this order.']);

    const gone = await placed([{ variantId, quantity: 1 }]);
    await expectStatus(orderReq('post', gone.order_id, '/cancel').send({}), 200);
    expect((await orderReq('get', gone.order_id, '/pay-link')).body.code).toBe('CANCELLED');

    await seedOtherSchool();
    const theirs = await as(OTHER_ADMIN)('get', `/api/shop/orders/${gone.order_id}/pay-link`);
    expect([theirs.status, theirs.body.message]).toEqual([404, 'Order not found']);
    expect((await orderReq('get', crypto.randomUUID(), '/pay-link')).status).toBe(404);
  });
});

describe('who may sell at the counter', () => {
  it('only holders of shop: not a teacher, nor someone who only hands out', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1000 });
    await openShop();
    const o = await placed([{ variantId, quantity: 1 }]);
    const handout = { userId: '550e8400-e29b-41d4-a716-446655440077', email: 'door@example.com', role: 'TEACHER' };
    await giveRole(handout, ['shop.handout']);
    for (const who of [as(TEACHER), as(handout)]) {
      expect((await who('post', '/api/shop/orders/quote').send({ items: [{ variantId, quantity: 1 }] })).status).toBe(403);
      expect((await who('post', '/api/shop/orders').send(counterBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1000 }))).status).toBe(403);
      expect((await who('get', '/api/shop/counter/people?q=ai')).status).toBe(403);
      expect((await who('get', `/api/shop/orders/${o.order_id}/pay-link`)).status).toBe(403);
    }
    expect(await countOrders()).toBe(1);
  });
});
