// School Shop orders against the real schema (slice 2): placing an order
// (by card and at the office, tax added and included, lines copied, stock
// taken, the number sequence, the charge and its lines), CART_CHANGED, two
// orders racing for the last one, the same clientKey twice, paying through
// the ledger (the order becomes new, its emails once, no ledger receipt),
// running out of time (Stripe's expiry, the sweep, the family's link), the
// office's ledger and catalogue, and the two emails. Stripe and Resend are
// fakes.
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
  SCHOOL, OTHER_SCHOOL, OTHER_ADMIN, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole, addRate, saveSizes,
} = require('../../helpers/shopFixtures');
const {
  ACCT, ADMIN_ID, PARENT_ID, quote, order, payLink, payStart, parentToken, seedSchool, connectCards, openShop, seedFamily,
  productWithSizes, simpleProduct, addPhoto, orderBody, publicReq,
} = require('../../helpers/storefrontFixtures');
const { deliverQueuedEmails } = require('../../helpers/emailOutbox');
const worker = require('../../../services/payments/paymentsWorker');
const charges = require('../../../services/payments/charges');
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
/** Stripe's copy of a paid page for a charge, its payment expanded. */
const paidSession = (chargeId, amount, id = 'cs_test_1') => session({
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

const lastOrder = async () => (await pool().query('SELECT * FROM shop_orders ORDER BY created_at DESC LIMIT 1')).rows[0];
const chargeOf = async (orderId) => (await pool().query('SELECT * FROM charges WHERE shop_order_id = $1', [orderId])).rows[0];
const outbox = async () => (await pool().query('SELECT kind, recipient_email, dedupe_key, subject_type, subject_id, status FROM email_outbox ORDER BY kind, recipient_email')).rows;
const events = async (orderId) => (await pool().query('SELECT kind, detail FROM shop_order_events WHERE order_id = $1 ORDER BY created_at', [orderId])).rows;
const stockOf = async (variantId) => (await pool().query('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [variantId])).rows[0].stock_qty;
const movements = async (variantId) => (await pool().query(
  'SELECT delta, resulting_qty, reason, order_id FROM shop_stock_movements WHERE variant_id = $1 ORDER BY created_at', [variantId],
)).rows;

/** The quote's total, then the order with it; answers the order's response. */
async function place(items, over = {}, token = undefined) {
  const priced = await expectStatus(quote(items.map(({ variantId, quantity }) => ({ variantId, quantity })), token), 200);
  return order(orderBody({ items, expectedTotalCents: priced.body.data.totalCents, ...over }), token);
}

const job = async (kind, to) => (await pool().query(
  'SELECT * FROM email_outbox WHERE kind = $1 AND ($2::text IS NULL OR recipient_email = $2) ORDER BY created_at LIMIT 1', [kind, to || null],
)).rows[0];

beforeEach(async () => {
  sessions = 0;
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.createCheckoutSession.mockImplementation(async (account, params) => {
    sessions += 1;
    const id = `cs_test_${sessions}`;
    const embedded = params.ui_mode === 'embedded_page';
    return session({
      id, expires_at: params.expires_at, ui_mode: params.ui_mode, url: embedded ? null : `https://checkout.stripe.com/c/pay/${id}`,
      client_secret: embedded ? `${id}_secret` : undefined,
    });
  });
  mockClient.expireCheckoutSession.mockResolvedValue({ status: 'expired' });
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  mockClient.createPaymentMethodDomain.mockResolvedValue({});
  await seedSchool();
});

describe('placing an order', () => {
  it('by card: the order, its lines and history, stock taken, then Stripe’s page with each line’s price and quantity', async () => {
    await connectCards();
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await productWithSizes('Polo shirt', [{ label: 'S', stockQty: 5 }, { label: 'M' }], { taxRateId: hst });
    const photo = await addPhoto(polo.product.productId);
    await openShop({ pickupNote: 'Front office, 8 to 4' });

    const res = await place([{ variantId: polo.size.S, quantity: 2 }, { variantId: polo.size.M, quantity: 1 }], { method: 'card', ui: 'embedded' });
    expect(res.status).toBe(201);
    const o = await lastOrder();
    expect(res.body.data).toEqual({
      orderNumber: 1001, token: o.public_token, payPath: `/pay/${o.public_token}`, method: 'card',
      payment: { clientSecret: 'cs_test_1_secret', stripeAccountId: ACCT, url: null },
    });
    expect(o).toMatchObject({
      school: SCHOOL, livemode: false, order_number: 1001, status: 'awaiting_payment', method: 'card', fulfilment: 'pickup',
      buyer_name: 'Sara Khan', buyer_email: 'sara.khan@example.com', buyer_phone: '416-555-0100', parent_user_id: null,
      student_name: 'Aisha Khan', student_grade: '5', note: 'Please wrap it.', tax_mode: 'added',
      subtotal_cents: 8400, tax_cents: 1092, total_cents: 9492, hold_until: null,
    });
    const holdMinutes = (new Date(o.pay_by) - new Date(o.created_at)) / 60000;
    expect(holdMinutes).toBeCloseTo(60, 0);

    const { rows: lines } = await pool().query('SELECT * FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [o.order_id]);
    expect(lines.map((l) => [l.product_name, l.variant_label, l.unit_price_cents, l.quantity, l.amount_cents, l.tax_cents, l.tax_name, l.tax_rate_milli, l.tax_included])).toEqual([
      ['Polo shirt', 'S', 2800, 2, 5600, 728, 'HST', 13000, false],
      ['Polo shirt', 'M', 2800, 1, 2800, 364, 'HST', 13000, false],
    ]);
    expect(lines[0].image_path).toBe(photo.thumbPath);
    // S went from 5 to 3 (the low mark): kept for the office's low-stock email, which goes once it is paid.
    expect(await events(o.order_id)).toEqual([{
      kind: 'placed',
      detail: {
        method: 'card', totalCents: 9492, items: 3,
        lowStock: [{ variantId: polo.size.S, productId: polo.product.productId, name: 'Polo shirt', sizeLabel: 'S', left: 3 }],
      },
    }]);

    // A counted size gives its stock to the order; an uncounted one stays uncounted.
    expect(await stockOf(polo.size.S)).toBe(3);
    expect((await movements(polo.size.S)).pop()).toEqual({ delta: -2, resulting_qty: 3, reason: 'order', order_id: o.order_id });
    expect(await stockOf(polo.size.M)).toBeNull();
    expect((await movements(polo.size.M)).filter((m) => m.reason === 'order')).toEqual([]);

    const c = await chargeOf(o.order_id);
    expect(c).toMatchObject({
      source_type: 'shop_order', public_token: o.public_token, description: 'Al Haadi Academy Shop order #1001', amount_cents: 9492,
      tax_cents: 1092, chosen_method: 'card', payer_email: 'sara.khan@example.com', status: 'unpaid', checkout_session_id: 'cs_test_1',
      student_id: null, submission_id: null, form_id: null, request_id: null,
    });
    expect(o.charge_id).toBe(c.charge_id);
    const { rows: chargeLines } = await pool().query('SELECT label, amount_cents, quantity, unit_amount_cents, image_path, tax_cents FROM charge_lines WHERE charge_id = $1 ORDER BY sort_order', [c.charge_id]);
    expect(chargeLines).toEqual([
      { label: 'Polo shirt · S', amount_cents: 5600, quantity: 2, unit_amount_cents: 2800, image_path: photo.thumbPath, tax_cents: 728 },
      { label: 'Polo shirt · M', amount_cents: 2800, quantity: 1, unit_amount_cents: 2800, image_path: photo.thumbPath, tax_cents: 364 },
    ]);

    const [account, params] = mockClient.createCheckoutSession.mock.calls[0];
    expect(account).toBe(ACCT);
    expect(params.line_items).toEqual([
      { price_data: { currency: 'cad', unit_amount: 2800, product_data: { name: 'Polo shirt · S' } }, quantity: 2 },
      { price_data: { currency: 'cad', unit_amount: 2800, product_data: { name: 'Polo shirt · M' } }, quantity: 1 },
      { price_data: { currency: 'cad', unit_amount: 1092, product_data: { name: 'HST (13%)' } }, quantity: 1 },
    ]);
    expect(params).toMatchObject({ ui_mode: 'embedded_page', customer_email: 'sara.khan@example.com', metadata: { charge_id: c.charge_id, source: 'schoolmule_shop' } });
    // The page closes when the hold ends; nothing about the student goes to Stripe.
    expect(params.expires_at).toBe(Math.floor(new Date(o.pay_by).getTime() / 1000));
    expect(JSON.stringify(params)).not.toMatch(/Aisha/);
    // Nothing is emailed until it is paid.
    expect(await outbox()).toEqual([]);

    // The family's order page.
    const view = (await expectStatus(payLink(o.public_token), 200)).body.data;
    expect(view).toMatchObject({
      sourceType: 'shop_order', formTitle: 'Al Haadi Academy Shop order #1001', formPath: '/maple/shop', amountCents: 9492,
      subtotalCents: 8400, taxCents: 1092, status: 'unpaid', canPayOnline: true, studentName: 'Aisha Khan',
      order: {
        orderNumber: 1001, status: 'awaiting_payment', shopName: 'Al Haadi Academy Shop', shopPath: '/maple/shop', method: 'card',
        fulfilment: 'pickup', pickupNote: 'Front office, 8 to 4', buyerName: 'Sara Khan', studentName: 'Aisha Khan',
        holdUntil: null, cancelReason: null,
      },
    });
    expect(new Date(view.order.payBy).getTime()).toBe(new Date(o.pay_by).getTime());
    expect(view.order.items[0]).toEqual({
      name: 'Polo shirt', sizeLabel: 'S', quantity: 2, unitPriceCents: 2800, amountCents: 5600, thumbUrl: expect.stringContaining(photo.thumbPath), studentName: null,
      handedOver: 0, kind: 'item', listAmountCents: null, discountCents: 0, discountLabel: null,
    });
    expect(view.lines[0]).toMatchObject({ label: 'Polo shirt · S', quantity: 2, unitAmountCents: 2800, imageUrl: expect.stringContaining(photo.thumbPath) });
  });

  it('at the office: new at once, held for the hold days, both emails queued; the numbers go up', async () => {
    const { variantId } = await simpleProduct('Spirit scarf', { priceCents: 1500 });
    await openShop({ holdDays: 5, notifyExtraEmails: ['bursar@example.com'] });
    await giveRole({ userId: '550e8400-e29b-41d4-a716-446655440321', email: 'clerk@example.com', role: 'TEACHER' }, ['shop']);
    await giveRole({ ...TEACHER }, ['finance']);

    const res = await place([{ variantId, quantity: 2 }]);
    expect(res.status).toBe(201);
    expect(res.body.data).toMatchObject({ orderNumber: 1001, method: 'office', payment: null });
    const o = await lastOrder();
    expect(o).toMatchObject({ status: 'new', method: 'office', pay_by: null, total_cents: 3000, subtotal_cents: 3000, tax_cents: 0 });
    expect((new Date(o.hold_until) - new Date(o.created_at)) / 86400000).toBeCloseTo(5, 3);
    expect(await chargeOf(o.order_id)).toMatchObject({ chosen_method: 'offline', amount_cents: 3000, status: 'unpaid', checkout_session_id: null });
    expect(mockClient.createCheckoutSession).not.toHaveBeenCalled();
    expect(await outbox()).toEqual([
      { kind: 'shop_order_new', recipient_email: 'admin@test.com', dedupe_key: `shop:new:${o.order_id}`, subject_type: 'shop_order', subject_id: o.order_id, status: 'pending' },
      { kind: 'shop_order_new', recipient_email: 'bursar@example.com', dedupe_key: `shop:new:${o.order_id}`, subject_type: 'shop_order', subject_id: o.order_id, status: 'pending' },
      { kind: 'shop_order_new', recipient_email: 'clerk@example.com', dedupe_key: `shop:new:${o.order_id}`, subject_type: 'shop_order', subject_id: o.order_id, status: 'pending' },
      { kind: 'shop_order_received', recipient_email: 'sara.khan@example.com', dedupe_key: `shop:received:${o.order_id}`, subject_type: 'shop_order', subject_id: o.order_id, status: 'pending' },
    ]);

    const second = await place([{ variantId, quantity: 1 }]);
    expect(second.body.data.orderNumber).toBe(1002);
    const view = (await expectStatus(payLink(second.body.data.token), 200)).body.data;
    expect(view.order).toMatchObject({ status: 'new', method: 'office', payBy: null, holdUntil: expect.any(String) });
    expect(view).toMatchObject({ allowOffline: true, chosenMethod: 'offline', balanceCents: 1500 });
  });

  it('copies tax included in the prices onto the order and its lines', async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const { variantId } = await simpleProduct('Hoodie', { priceCents: 4500, taxRateId: hst });
    await openShop({ taxMode: 'included' });
    await expectStatus(place([{ variantId, quantity: 2 }]), 201);
    const o = await lastOrder();
    // 9000 − round(9000 / 1.13) = 1035, inside the price.
    expect(o).toMatchObject({ tax_mode: 'included', subtotal_cents: 9000, tax_cents: 1035, total_cents: 9000 });
    const { rows: [line] } = await pool().query('SELECT tax_cents, tax_included FROM shop_order_lines WHERE order_id = $1', [o.order_id]);
    expect(line).toEqual({ tax_cents: 1035, tax_included: true });
    expect(await chargeOf(o.order_id)).toMatchObject({ amount_cents: 9000, tax_cents: 1035 });
  });

  it('CART_CHANGED: a total that isn’t the server’s, or a line with a problem; nothing is saved', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200, stockQty: 4 });
    const gala = await simpleProduct('Gala ticket', { whoCanOrder: 'families' });
    await openShop();
    let res = await order(orderBody({ items: [{ variantId, quantity: 2 }], expectedTotalCents: 2000 }));
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({
      status: 'failed', code: 'CART_CHANGED', message: 'Something in your cart changed. Check it and place your order again.',
      data: { quote: { totalCents: 2400, canOrder: true } },
    });
    res = await place([{ variantId, quantity: 1 }, { variantId: gala.variantId, quantity: 1 }]);
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('CART_CHANGED');
    expect(res.body.data.quote.lines[1].problem.code).toBe('SIGN_IN');
    expect((await pool().query('SELECT 1 FROM shop_orders')).rowCount).toBe(0);
    expect((await pool().query('SELECT 1 FROM charges')).rowCount).toBe(0);
    expect(await stockOf(variantId)).toBe(4);
  });

  it('two orders racing for the last one: exactly one wins, and the other is told before paying', async () => {
    const { variantId } = await simpleProduct('Signed ball', { priceCents: 5000, stockQty: 1 });
    await openShop();
    const body = () => orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 5000 });
    const results = await Promise.all([order(body()), order(body()), order(body())]);
    const statuses = results.map((r) => r.status).sort();
    expect(statuses).toEqual([201, 409, 409]);
    for (const lost of results.filter((r) => r.status === 409)) {
      expect(lost.body.code).toBe('OUT_OF_STOCK');
      expect(lost.body.message).toBe('Someone just bought the last of something in your cart.');
      expect(lost.body.data.quote.lines[0].problem.code).toBe('SOLD_OUT');
    }
    expect(await stockOf(variantId)).toBe(0);
    expect((await pool().query('SELECT 1 FROM shop_orders')).rowCount).toBe(1);
    expect((await pool().query('SELECT 1 FROM charges')).rowCount).toBe(1);
    expect((await movements(variantId)).filter((m) => m.reason === 'order')).toHaveLength(1);
  });

  it('the same clientKey twice answers with the first order instead of making a second', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const body = orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1200 });
    const first = await order(body);
    const again = await order(body);
    expect([first.status, again.status]).toEqual([201, 200]);
    expect(again.body.data).toEqual(first.body.data);
    // At the same moment, too.
    const other = orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1200 });
    const both = await Promise.all([order(other), order(other)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(both[0].body.data.orderNumber).toBe(both[1].body.data.orderNumber);
    expect((await pool().query('SELECT 1 FROM shop_orders')).rowCount).toBe(2);
    expect((await outbox()).filter((e) => e.kind === 'shop_order_received')).toHaveLength(2);
  });

  it('refuses what it can’t take, each with its own sentence, and saves nothing', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop({ offerSendHome: false });
    const items = [{ variantId, quantity: 1 }];
    const base = { items, expectedTotalCents: 1200 };
    const cases = [
      [orderBody({ ...base, student: { name: '  ' } }), 400, "Add the student's name so the school knows who it's for."],
      [orderBody({ ...base, student: { name: 'Aisha', grade: 'x'.repeat(21) } }), 400, 'Keep the grade to 20 characters.'],
      [orderBody({ ...base, fulfilment: 'send_home' }), 400, "Choose how you'd like to get your order."],
      [orderBody({ ...base, method: 'cheque' }), 400, "Choose how you'd like to pay."],
      [orderBody({ ...base, method: 'card' }), 409, "That way of paying isn't available. Choose another."],
      [orderBody({ ...base, buyer: { name: 'Sara', email: 'not-an-email' } }), 400, 'Add your email address so the school can send your receipt.'],
      [orderBody({ ...base, buyer: { name: '', email: 'a@example.com' } }), 400, 'Add your name.'],
      [orderBody({ ...base, note: 'x'.repeat(501) }), 400, 'Keep the note to 500 characters.'],
      [orderBody({ ...base, items: [] }), 400, 'Your cart is empty.'],
      [orderBody({ ...base, clientKey: 'again' }), 400, 'Something went wrong with this order. Reload the page and try again.'],
      [orderBody({ ...base, items: [{ variantId, quantity: 1, studentId: crypto.randomUUID() }] }), 401, 'Sign in again to say which child this is for.'],
    ];
    for (const [body, status, message] of cases) {
      const res = await order(body);
      expect([res.status, res.body.message]).toEqual([status, message]);
    }
    expect((await order(orderBody({ ...base, method: 'card' }))).body.code).toBe('PAYMENTS_UNAVAILABLE');
    expect((await order(orderBody({ ...base, items: [{ variantId, quantity: 1, studentId: crypto.randomUUID() }] }))).body.code).toBe('SIGN_IN_AGAIN');
    // A child that isn't this parent's.
    const res = await order(orderBody({ ...base, items: [{ variantId, quantity: 1, studentId: crypto.randomUUID() }] }), parentToken());
    expect([res.status, res.body.message]).toEqual([403, "That child isn't linked to your account at this school."]);

    await expectStatus(admin('put', '/api/shop/settings').send({ isOpen: false }), 200);
    const closed = await order(orderBody(base));
    expect(closed.status).toBe(403);
    expect(closed.body).toEqual({ status: 'failed', code: 'SHOP_CLOSED', message: "The shop isn't taking orders right now." });
    expect((await pool().query('SELECT 1 FROM shop_orders')).rowCount).toBe(0);
  });

  it('a signed-in parent says which child each line is for; with one child, it is that child', async () => {
    const kids = await seedFamily(['Aisha Khan', 'Bilal Khan']);
    const cap = await simpleProduct('Cap', { priceCents: 1200 });
    const pin = await simpleProduct('Pin', { priceCents: 300 });
    await openShop();
    const res = await place([
      { variantId: cap.variantId, quantity: 1, studentId: kids['Aisha Khan'] },
      { variantId: pin.variantId, quantity: 2, studentId: kids['Bilal Khan'] },
    ], { student: { name: 'Ignored' } }, parentToken());
    expect(res.status).toBe(201);
    let o = await lastOrder();
    expect(o).toMatchObject({ parent_user_id: PARENT_ID, student_name: null, student_grade: null });
    const { rows: lines } = await pool().query('SELECT student_id, student_name FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [o.order_id]);
    expect(lines).toEqual([{ student_id: kids['Aisha Khan'], student_name: 'Aisha Khan' }, { student_id: kids['Bilal Khan'], student_name: 'Bilal Khan' }]);
    expect((await chargeOf(o.order_id)).student_id).toBeNull();

    await pool().query('DELETE FROM parent_students WHERE student_id = $1', [kids['Bilal Khan']]);
    await expectStatus(place([{ variantId: cap.variantId, quantity: 1 }], { student: undefined }, parentToken()), 201);
    o = await lastOrder();
    expect((await chargeOf(o.order_id)).student_id).toBe(kids['Aisha Khan']);
    const view = (await expectStatus(payLink(o.public_token), 200)).body.data;
    expect(view.order).toMatchObject({ studentName: 'Aisha Khan', items: [expect.objectContaining({ studentName: 'Aisha Khan' })] });
  });

  it('a bot that fills the honeypot is answered as if it worked, and nothing is saved', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    await openShop();
    const res = await order(orderBody({ items: [{ variantId, quantity: 1 }], expectedTotalCents: 1200, website: 'http://spam.example' }));
    expect(res.status).toBe(200);
    expect((await pool().query('SELECT 1 FROM shop_orders')).rowCount).toBe(0);
  });
});

describe('paying by card', () => {
  async function cardOrder({ stockQty = 3, quantity = 2 } = {}) {
    await connectCards();
    const product = await simpleProduct('Hoodie', { priceCents: 4000, stockQty });
    await openShop();
    await expectStatus(place([{ variantId: product.variantId, quantity }], { method: 'card' }), 201);
    const o = await lastOrder();
    return { ...product, o, c: await chargeOf(o.order_id) };
  }

  it('paid: the order becomes new, its two emails are queued once, and the ledger sends no receipt', async () => {
    const { o, c } = await cardOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(paidSession(c.charge_id, c.amount_cents));
    const view = (await expectStatus(payLink(o.public_token, '?session_id=cs_test_1'), 200)).body.data;
    expect(view).toMatchObject({ status: 'paid', balanceCents: 0, card: { brand: 'visa', last4: '4242' }, order: { status: 'new', payBy: null } });
    // Stripe's webhook about the same page changes nothing.
    const again = await charges.fulfillSession({ client: mockClient, accountId: ACCT, sessionId: 'cs_test_1' });
    expect(again.recorded).toBe(false);
    expect((await lastOrder()).status).toBe('new');
    expect((await outbox()).map((e) => e.kind)).toEqual(['shop_order_new', 'shop_order_received']);
    expect((await events(o.order_id)).map((e) => e.kind)).toEqual(['placed', 'paid']);
  });

  it('paid in cash at the office before the time is up: the order is new, and the sweep leaves it', async () => {
    const { o, c } = await cardOrder();
    await expectStatus(admin('post', `/api/payments/charges/${c.charge_id}/offline`).send({ kind: 'cash' }), 200);
    expect((await lastOrder()).status).toBe('new');
    // The order's own email is the receipt.
    expect((await outbox()).map((e) => e.kind)).toEqual(['shop_order_new', 'shop_order_received']);
    await pool().query(`UPDATE shop_orders SET pay_by = now() - interval '10 minutes'`);
    expect(await worker.runSourceSweeps({ client: mockClient })).toEqual({ shop_order: 0 });
    expect(await chargeOf(o.order_id)).toBeTruthy();
  });

  it('the family can reopen the payment form while the order waits; it closes when the hold ends', async () => {
    const { o } = await cardOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ id: 'cs_test_1', ui_mode: 'hosted_page' }));
    const res = await expectStatus(payStart(o.public_token, { ui: 'embedded' }), 200);
    expect(res.body.data).toMatchObject({ clientSecret: 'cs_test_2_secret', stripeAccountId: ACCT, paid: false });
    expect(mockClient.expireCheckoutSession).toHaveBeenCalledWith(ACCT, 'cs_test_1');
    const [, params] = mockClient.createCheckoutSession.mock.calls[1];
    expect(params.expires_at).toBe(Math.floor(new Date(o.pay_by).getTime() / 1000));
  });

  it('won’t open a second page when the first can’t be closed', async () => {
    const { o } = await cardOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ id: 'cs_test_1', ui_mode: 'hosted_page' }));
    mockClient.expireCheckoutSession.mockRejectedValueOnce(Object.assign(new Error('Stripe HTTP 500'), { name: 'StripeApiError', status: 500 }));
    const res = await payStart(o.public_token, { ui: 'embedded' });
    expect(res.status).toBe(502);
    expect(mockClient.createCheckoutSession).toHaveBeenCalledTimes(1);
  });
});

describe('running out of time', () => {
  async function overdueOrder() {
    await connectCards();
    const product = await simpleProduct('Hoodie', { priceCents: 4000, stockQty: 3 });
    await openShop();
    await expectStatus(place([{ variantId: product.variantId, quantity: 2 }], { method: 'card' }), 201);
    const o = await lastOrder();
    const c = await chargeOf(o.order_id);
    await pool().query(`UPDATE shop_orders SET pay_by = now() - interval '1 minute'`);
    return { ...product, o, c };
  }

  const expiredEvent = (id, sessionId = 'cs_test_1') => pool().query(
    `INSERT INTO stripe_events (event_id, livemode, type, stripe_account_id, object_id) VALUES ($1, false, 'checkout.session.expired', $2, $3)`,
    [id, ACCT, sessionId],
  );

  async function expectCancelled({ o, c, variantId }) {
    expect(await lastOrder()).toMatchObject({ status: 'cancelled', cancel_reason: 'unpaid', charge_id: null, cancelled_at: expect.any(Date) });
    expect(await stockOf(variantId)).toBe(3);
    expect((await movements(variantId)).pop()).toEqual({ delta: 2, resulting_qty: 3, reason: 'expire', order_id: o.order_id });
    expect((await pool().query('SELECT 1 FROM charges WHERE charge_id = $1', [c.charge_id])).rowCount).toBe(0);
    expect((await pool().query('SELECT 1 FROM charge_lines WHERE charge_id = $1', [c.charge_id])).rowCount).toBe(0);
    expect((await events(o.order_id)).map((e) => e.kind)).toEqual(['placed', 'cancelled']);
    // Nothing is emailed for an order that expired unpaid: no order email, no "finish paying".
    expect(await outbox()).toEqual([]);
  }

  it('Stripe’s expiry of the current page cancels it: stock back, charge gone, and the link still answers', async () => {
    const ctx = await overdueOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ status: 'expired', client_reference_id: ctx.c.charge_id }));
    await expiredEvent('evt_exp_1');
    await expiredEvent('evt_exp_2');
    await worker.drainAll({ client: mockClient });
    await expectCancelled(ctx);

    const view = (await expectStatus(payLink(ctx.o.public_token), 200)).body.data;
    expect(view).toMatchObject({
      sourceType: 'shop_order', formTitle: 'Al Haadi Academy Shop order #1001', formPath: '/maple/shop', status: 'cancelled',
      amountCents: 8000, subtotalCents: 8000, amountPaidCents: 0, balanceCents: 0, canPayOnline: false, card: null,
      lines: [expect.objectContaining({ label: 'Hoodie', quantity: 2, unitAmountCents: 4000, amountCents: 8000 })],
      order: { orderNumber: 1001, status: 'cancelled', cancelReason: 'unpaid', payBy: null, holdUntil: null },
    });
    const start = await payStart(ctx.o.public_token);
    expect(start.status).toBe(409);
    expect(start.body).toEqual({ status: 'failed', code: 'ORDER_CANCELLED', message: "This order was cancelled because it wasn't paid in time. Nothing was charged." });
  });

  it('an expiry of a page that isn’t the current one, or before the time is up, cancels nothing', async () => {
    const ctx = await overdueOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ id: 'cs_old', status: 'expired', client_reference_id: ctx.c.charge_id }));
    await expiredEvent('evt_old', 'cs_old');
    await worker.drainAll({ client: mockClient });
    expect((await lastOrder()).status).toBe('awaiting_payment');

    await pool().query(`UPDATE shop_orders SET pay_by = now() + interval '40 minutes'`);
    mockClient.retrieveCheckoutSession.mockResolvedValue(session({ status: 'expired', client_reference_id: ctx.c.charge_id }));
    await expiredEvent('evt_early');
    await worker.drainAll({ client: mockClient });
    expect((await lastOrder()).status).toBe('awaiting_payment');
    expect(await stockOf(ctx.variantId)).toBe(1);
  });

  it('the sweep closes the open page first, then cancels', async () => {
    const ctx = await overdueOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session());
    expect(await worker.runSourceSweeps({ client: mockClient })).toEqual({ shop_order: 1 });
    expect(mockClient.expireCheckoutSession).toHaveBeenCalledWith(ACCT, 'cs_test_1');
    await expectCancelled(ctx);
  });

  it('the sweep finds it was paid after all, and records the payment instead', async () => {
    const { c } = await overdueOrder();
    mockClient.retrieveCheckoutSession
      .mockResolvedValueOnce(session())
      .mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents));
    mockClient.expireCheckoutSession.mockRejectedValueOnce(Object.assign(new Error('Only open sessions can be expired'), { name: 'StripeApiError', status: 400 }));
    expect(await worker.runSourceSweeps({ client: mockClient })).toEqual({ shop_order: 0 });
    expect((await lastOrder()).status).toBe('new');
    expect((await pool().query('SELECT status FROM charges WHERE charge_id = $1', [c.charge_id])).rows[0].status).toBe('paid');
  });

  it('keeps the order when Stripe can’t be reached, and tries again next time', async () => {
    await overdueOrder();
    mockClient.retrieveCheckoutSession.mockRejectedValue(Object.assign(new Error('Stripe HTTP 500'), { name: 'StripeApiError', status: 500 }));
    expect(await worker.runSourceSweeps({ client: mockClient })).toEqual({ shop_order: 0 });
    expect((await lastOrder()).status).toBe('awaiting_payment');
  });

  it('opening the family’s link after the time is up cancels it at once', async () => {
    const ctx = await overdueOrder();
    mockClient.retrieveCheckoutSession.mockResolvedValue(session());
    // Before it is cancelled, no new payment page opens.
    const start = await payStart(ctx.o.public_token);
    expect([start.status, start.body.code]).toEqual([409, 'ORDER_CANCELLED']);
    const view = (await expectStatus(payLink(ctx.o.public_token), 200)).body.data;
    expect(view.status).toBe('cancelled');
    await expectCancelled(ctx);
  });
});

describe('the office', () => {
  async function officeOrder() {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }, { label: 'M' }], { taxRateId: hst });
    const photo = await addPhoto(polo.product.productId);
    await openShop();
    await expectStatus(place([{ variantId: polo.size.S, quantity: 2 }]), 201);
    const o = await lastOrder();
    return { polo, photo, o, c: await chargeOf(o.order_id) };
  }

  it('sees a shop order in the ledger as Shop, with its number, its lines and a link to the order page', async () => {
    const { o, c, photo } = await officeOrder();
    let res = await expectStatus(admin('get', '/api/payments/charges?source=shop'), 200);
    expect(res.body.data).toEqual([expect.objectContaining({
      chargeId: c.charge_id, sourceType: 'shop_order', shopOrderId: o.order_id, orderNumber: 1001, publicToken: o.public_token,
      description: 'Al Haadi Academy Shop order #1001', studentName: 'Aisha Khan', studentGrade: '5', amountCents: 6328, chosenMethod: 'offline',
    })]);
    expect((await expectStatus(admin('get', '/api/payments/charges?source=form'), 200)).body.data).toEqual([]);
    for (const q of ['%231001', '1001', 'Sara%20Khan', 'Aisha']) {
      res = await expectStatus(admin('get', `/api/payments/charges?q=${q}`), 200);
      expect([q, res.body.data.length]).toEqual([q, 1]);
    }
    const detail = (await expectStatus(admin('get', `/api/payments/charges/${c.charge_id}`), 200)).body.data;
    expect(detail.lines).toEqual([expect.objectContaining({
      label: 'Polo shirt · S', quantity: 2, unitAmountCents: 2800, amountCents: 5600, imageUrl: expect.stringContaining(photo.thumbPath),
    })]);

    const overview = (await expectStatus(admin('get', '/api/payments/overview'), 200)).body.data;
    expect(overview.collections).toEqual([expect.objectContaining({
      source: 'shop', id: 'shop', title: 'Al Haadi Academy Shop', stats: expect.objectContaining({ count: 1, open: 1, outstandingCents: 6328 }),
    })]);
    const csv = await expectStatus(admin('get', '/api/payments/charges.csv'), 200);
    expect(csv.text).toMatch(/Al Haadi Academy Shop order #1001,Aisha Khan,5,sara\.khan@example\.com,Unpaid,\$63\.28/);

    // A form's or a request's lines read as one of their amount.
    const { rows: [form] } = await pool().query(
      `INSERT INTO charges (school, livemode, description, amount_cents) VALUES ($1, false, 'Trip', 2500) RETURNING charge_id`, [SCHOOL],
    );
    await pool().query(`INSERT INTO charge_lines (charge_id, label, amount_cents) VALUES ($1, 'Trip fee', 2500)`, [form.charge_id]);
    const formDetail = (await expectStatus(admin('get', `/api/payments/charges/${form.charge_id}`), 200)).body.data;
    expect(formDetail).toMatchObject({ orderNumber: null, publicToken: null, shopOrderId: null });
    expect(formDetail.lines[0]).toMatchObject({ quantity: 1, unitAmountCents: null, imageUrl: null });
  });

  it('records cash for an office order; the ledger’s receipt goes, as for any office payment', async () => {
    const { o, c } = await officeOrder();
    await pool().query('DELETE FROM email_outbox');
    await expectStatus(admin('post', `/api/payments/charges/${c.charge_id}/offline`).send({ kind: 'cash' }), 200);
    expect((await outbox()).map((e) => e.kind)).toEqual(['payment_receipt']);
    expect((await lastOrder()).status).toBe('new');
    const view = (await expectStatus(payLink(o.public_token), 200)).body.data;
    expect(view.order.holdUntil).toBeNull();
  });

  it('a product that has been ordered can’t be deleted, and an ordered size that is removed is hidden', async () => {
    const { polo } = await officeOrder();
    let product = (await expectStatus(admin('get', `/api/shop/products/${polo.product.productId}`), 200)).body.data;
    expect(product).toMatchObject({ soldCount: 2, canDelete: false });
    expect(product.variants.map((v) => [v.label, v.soldCount])).toEqual([['S', 2], ['M', 0]]);
    const del = await admin('delete', `/api/shop/products/${polo.product.productId}`);
    expect(del.status).toBe(409);
    expect(del.body).toEqual({ status: 'failed', code: 'HAS_ORDERS', message: 'This product has been ordered, so it can only be archived.' });

    // S was ordered: kept, hidden, and its name free for a new size. L never was: deleted.
    product = await saveSizes(polo.product.productId, { hasSizes: true, variants: [{ variantId: polo.size.M, label: 'M' }, { label: 'L' }] });
    product = await saveSizes(polo.product.productId, {
      hasSizes: true, variants: [{ variantId: polo.size.M, label: 'M' }, { label: 'S' }],
    });
    expect(product.variants.map((v) => [v.label, v.hidden, v.soldCount])).toEqual([['M', false, 0], ['S', false, 0], ['S (removed)', true, 2]]);
    expect(product.variants[2].variantId).toBe(polo.size.S);
    expect(product.soldCount).toBe(2);
    const { rows: [line] } = await pool().query('SELECT variant_id, variant_label FROM shop_order_lines');
    expect(line).toEqual({ variant_id: polo.size.S, variant_label: 'S' });
    // A cancelled order still counts as "ordered", but not as sold.
    await pool().query(`UPDATE shop_orders SET status = 'cancelled'`);
    product = (await expectStatus(admin('get', `/api/shop/products/${polo.product.productId}`), 200)).body.data;
    expect(product).toMatchObject({ soldCount: 0, canDelete: false });
  });

  it('another school’s shop numbers its own orders, and sees none of ours', async () => {
    await officeOrder();
    await seedOtherSchool();
    await pool().query(`UPDATE schools SET slug = 'playground' WHERE school_code = $1`, [OTHER_SCHOOL]);
    const theirs = as(OTHER_ADMIN);
    const product = (await expectStatus(theirs('post', '/api/shop/products').send({ name: 'Mug' }), 201)).body.data;
    await expectStatus(theirs('patch', `/api/shop/products/${product.productId}`).send({ priceCents: 900 }), 200);
    await expectStatus(theirs('post', `/api/shop/products/${product.productId}/status`).send({ status: 'active' }), 200);
    await expectStatus(theirs('put', '/api/shop/settings').send({ isOpen: true }), 200);
    const res = await publicReq('post', '/api/shop/public/playground/orders').send(orderBody({
      items: [{ variantId: product.variants[0].variantId, quantity: 1 }], expectedTotalCents: 900,
    }));
    expect(res.status).toBe(201);
    expect(res.body.data.orderNumber).toBe(1001);
    const ledger = (await expectStatus(theirs('get', '/api/payments/charges'), 200)).body.data;
    expect(ledger.map((c) => c.description)).toEqual(['Playground School Shop order #1001']);
    const ours = (await expectStatus(admin('get', '/api/payments/charges'), 200)).body.data;
    expect(ours.map((c) => c.description)).toEqual(['Al Haadi Academy Shop order #1001']);
  });
});

describe('the emails', () => {
  const factRow = (label, value) => new RegExp(`${label}</td>\\s*<td[^>]*>${value.replace(/[$.()]/g, '\\$&')}`);

  it('the family’s: items, tax, total, how it was paid and how they get it, and a link to the order', async () => {
    await connectCards();
    await expectStatus(admin('put', '/api/payments/settings').send({ taxNumber: '12345 6789 RT0001' }), 200);
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await productWithSizes('Polo shirt', [{ label: 'S' }], { taxRateId: hst });
    await openShop({ pickupNote: 'Front office, 8 to 4' });
    await expectStatus(place([{ variantId: polo.size.S, quantity: 2 }], { method: 'card' }), 201);
    const o = await lastOrder();
    const c = await chargeOf(o.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValue(paidSession(c.charge_id, c.amount_cents));
    await expectStatus(payLink(o.public_token, '?session_id=cs_test_1'), 200);

    const { message } = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(message.subject).toBe('Your order #1001 from Al Haadi Academy Shop');
    expect(message.to).toEqual(['sara.khan@example.com']);
    expect(message.html).toContain('2 × Polo shirt · S');
    expect(message.html).toMatch(factRow('Subtotal', '$56.00'));
    expect(message.html).toMatch(factRow('HST \\(13%\\)', '$7.28'));
    expect(message.html).toMatch(factRow('Payment', 'Paid by Visa ending 4242'));
    expect(message.html).toMatch(factRow('Pickup', 'Front office, 8 to 4'));
    expect(message.html).toMatch(factRow('Tax no.', '12345 6789 RT0001'));
    expect(message.html).toContain('See your order');
    expect(message.html).toContain(`/pay/${o.public_token}`);

    const office = await shopEmails.placedHandler.build(await job('shop_order_new', 'admin@test.com'));
    expect(office.message.subject).toBe('New order #1001: 2 items, $63.28');
    expect(office.message.html).toContain('sara.khan@example.com');
    expect(office.message.html).toContain('416-555-0100');
    expect(office.message.html).toContain('Aisha Khan (Grade 5)');
    expect(office.message.html).toContain('Please wrap it.');
    expect(office.message.html).toMatch(factRow('Payment', 'Paid by Visa ending 4242'));
    expect(office.message.html).not.toContain('See your order');
  });

  it('an office order: what to pay and by when; sent home with the student; each written to the order’s history', async () => {
    const { variantId } = await simpleProduct('Scarf', { priceCents: 1500 });
    await openShop({ holdDays: 7 });
    await expectStatus(place([{ variantId, quantity: 1 }], { fulfilment: 'send_home' }), 201);
    const o = await lastOrder();
    const day = new Date(o.hold_until).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'long', month: 'long', day: 'numeric' });
    const { message } = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(message.html).toContain(`To pay at the office by ${day}: $15.00`);
    expect(message.html).toContain('It will be sent home with Aisha Khan.');
    const office = await shopEmails.placedHandler.build(await job('shop_order_new'));
    expect(office.message.subject).toBe('New order #1001: 1 item, $15.00');
    expect(office.message.html).toContain('To be paid at the office: $15.00');
    expect(office.message.html).toContain('Sent home with the student');

    await deliverQueuedEmails(pool());
    expect((await outbox()).map((e) => e.status)).toEqual(['sent', 'sent']);
    expect((await events(o.order_id)).filter((e) => e.kind === 'email_sent').map((e) => e.detail).sort((a, b) => a.kind.localeCompare(b.kind))).toEqual([
      { kind: 'shop_order_new', to: 'admin@test.com' },
      { kind: 'shop_order_received', to: 'sara.khan@example.com' },
    ]);
    // Queued again (a retry of the same order), nothing is added.
    const tx = await pool().connect();
    try {
      expect(await shopEmails.queueOrderEmails(tx, o)).toBe(0);
    } finally {
      tx.release();
    }
    expect(ADMIN_ID).toBeTruthy();
  });
});
