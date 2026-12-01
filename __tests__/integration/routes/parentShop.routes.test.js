// School Shop slice 4 against the real schema: the families' side. The
// parent portal's Shop (GET /api/parent-portal/shop): the shop's facts for
// the parent's school (open, closed, no link name, another school's parent),
// who is refused, which orders My orders lists and which it doesn't (a
// guest's, another parent's, a never-paid card order, another Stripe mode),
// each status and payment word, and the 50 newest. Then the public routes
// for a signed-in parent: PublicShop.viewer.ordersPath and the order page's
// order.mine. Stripe and Resend are fakes. Synthetic identities only
// (@example.com).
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

const {
  SCHOOL, OTHER_SCHOOL, TEACHER, pool, as, admin, expectStatus, seedOtherSchool,
} = require('../../helpers/shopFixtures');
const {
  PARENT_ID, publicReq, shopGet, parentToken, staffToken, sign, seedSchool, connectCards, openShop, addStudent, seedFamily,
  productWithSizes, simpleProduct, addPhoto,
} = require('../../helpers/storefrontFixtures');
const { orderRow, chargeOf, placed, orderReq } = require('../../helpers/shopOfficeFixtures');
const lifecycle = require('../../../services/shop/lifecycle');

const OTHER_PARENT_ID = '660e8400-e29b-41d4-a716-446655440302';
const PLAYGROUND_PARENT_ID = '660e8400-e29b-41d4-a716-446655440303';
const otherParentToken = () => sign({ userId: OTHER_PARENT_ID, email: 'omar.ali@example.com', school: SCHOOL, role: 'PARENT' });

const myShop = (token) => publicReq('get', '/api/parent-portal/shop', token);
const shopOf = async (token = parentToken()) => (await expectStatus(myShop(token), 200)).body.data;
const numbers = (shop) => shop.orders.map((o) => o.orderNumber);
const orderPage = async (token, bearer) => (await expectStatus(publicReq('get', `/api/registration/public/payments/${token}`, bearer), 200)).body.data;
const putSettings = (body) => expectStatus(admin('put', '/api/shop/settings').send(body), 200);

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

/** The parent's card order, paid on their return from Stripe. */
async function paidCardOrder(items, token = parentToken()) {
  const o = await placed(items, { method: 'card', student: undefined }, token);
  const c = await chargeOf(o.order_id);
  mockClient.retrieveCheckoutSession.mockResolvedValueOnce(paidSession(c.charge_id, c.amount_cents, c.checkout_session_id));
  await expectStatus(publicReq('get', `/api/registration/public/payments/${o.public_token}?session_id=${c.checkout_session_id}`), 200);
  return orderRow(o.order_id);
}

/** The parent's card order, cancelled because it was never paid (its charge deleted). */
async function neverPaidCardOrder(items, token = parentToken()) {
  const o = await placed(items, { method: 'card', student: undefined }, token);
  mockClient.retrieveCheckoutSession.mockResolvedValueOnce(session({ id: (await chargeOf(o.order_id)).checkout_session_id }));
  expect(await lifecycle.cancelUnpaid(o.order_id, { client: mockClient })).toBe('cancelled');
  return orderRow(o.order_id);
}

/** Another parent of the school (Omar Ali) with a child of his own. */
async function seedOtherParent() {
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'omar.ali@example.com', 'Omar Ali', '!', 'Omar', 'Ali', $2, 'PARENT', true, true)`,
    [OTHER_PARENT_ID, SCHOOL],
  );
  const kid = await addStudent('Yusuf Ali');
  await pool().query(
    `INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, 'omar.ali@example.com', 'Father', $3)`,
    [kid, OTHER_PARENT_ID, SCHOOL],
  );
}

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

describe('the parent portal’s Shop: the shop', () => {
  const saved = process.env.PARENT_PAYMENTS_ENABLED;
  afterEach(() => {
    if (saved === undefined) delete process.env.PARENT_PAYMENTS_ENABLED;
    else process.env.PARENT_PAYMENTS_ENABLED = saved;
  });

  it('open with a link: shown, with its name and words; no orders yet; not behind PARENT_PAYMENTS_ENABLED', async () => {
    delete process.env.PARENT_PAYMENTS_ENABLED;
    await seedFamily();
    await simpleProduct('Sticker');
    await openShop({ name: 'Falcons Shop', intro: 'Spirit wear and uniforms.', closedMessage: 'Back in September.' });

    expect(await shopOf()).toEqual({
      show: true,
      open: true,
      canTakeOrders: true,
      name: 'Falcons Shop',
      intro: 'Spirit wear and uniforms.',
      closedMessage: 'Back in September.',
      schoolSlug: 'maple',
      shopPath: '/maple/shop',
      orders: [],
    });
    // The Payments page is off here, and the shop answers all the same.
    expect((await publicReq('get', '/api/parent-portal/payments', parentToken())).status).toBe(404);
  });

  it('closed: hidden while the parent has no order, shown with its closed message once they have one', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Sticker', { priceCents: 300 });

    // Never opened: the defaults, and no entry.
    expect(await shopOf()).toEqual({
      show: false, open: false, canTakeOrders: false, name: 'Al Haadi Academy Shop', intro: null, closedMessage: null,
      schoolSlug: 'maple', shopPath: '/maple/shop', orders: [],
    });

    await openShop({ closedMessage: 'Back in September.' });
    const o = await placed([{ variantId, quantity: 1 }], { student: undefined }, parentToken());
    await putSettings({ isOpen: false });
    const shop = await shopOf();
    expect(shop).toMatchObject({ show: true, open: false, canTakeOrders: false, closedMessage: 'Back in September.' });
    expect(numbers(shop)).toEqual([o.order_number]);
  });

  it('says it can’t take orders when cards are paused and paying at the office is off', async () => {
    await seedFamily();
    await connectCards();
    await simpleProduct('Sticker');
    await putSettings({ allowOffline: false });
    await openShop();
    expect(await shopOf()).toMatchObject({ show: true, open: true, canTakeOrders: true });
    await pool().query(`UPDATE payment_accounts SET status = 'restricted'`);
    expect(await shopOf()).toMatchObject({ show: true, open: true, canTakeOrders: false });
  });

  it('no link name: no slug or path, and hidden unless the parent has an order', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Sticker', { priceCents: 300 });
    await openShop();
    await pool().query('UPDATE schools SET slug = NULL WHERE school_code = $1', [SCHOOL]);
    expect(await shopOf()).toMatchObject({ show: false, open: true, schoolSlug: null, shopPath: null, orders: [] });

    await pool().query(`UPDATE schools SET slug = 'maple' WHERE school_code = $1`, [SCHOOL]);
    const o = await placed([{ variantId, quantity: 1 }], { student: undefined }, parentToken());
    await pool().query('UPDATE schools SET slug = NULL WHERE school_code = $1', [SCHOOL]);
    const shop = await shopOf();
    expect(shop).toMatchObject({ show: true, open: true, schoolSlug: null, shopPath: null });
    expect(numbers(shop)).toEqual([o.order_number]);
  });

  it('another school’s parent sees their own school’s shop, never this school’s orders', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Sticker', { priceCents: 300 });
    await openShop();
    await placed([{ variantId, quantity: 1 }], { student: undefined }, parentToken());
    await seedOtherSchool();
    await pool().query(`UPDATE schools SET slug = 'playground' WHERE school_code = $1`, [OTHER_SCHOOL]);
    await pool().query(`INSERT INTO shop_settings (school, is_open, name) VALUES ($1, true, 'Playground Shop')`, [OTHER_SCHOOL]);

    const theirs = sign({ userId: PLAYGROUND_PARENT_ID, email: 'lina.haddad@example.com', school: OTHER_SCHOOL, role: 'PARENT' });
    expect(await shopOf(theirs)).toEqual({
      show: true, open: true, canTakeOrders: true, name: 'Playground Shop', intro: null, closedMessage: null,
      schoolSlug: 'playground', shopPath: '/playground/shop', orders: [],
    });
    // Even the same account, signed in at the other school, sees only that school's orders.
    expect((await shopOf(parentToken({ school: OTHER_SCHOOL }))).orders).toEqual([]);
    expect((await shopOf()).orders).toHaveLength(1);
  });

  it('refuses staff, students and anyone without a token', async () => {
    for (const who of [admin, as(TEACHER)]) {
      const res = await who('get', '/api/parent-portal/shop');
      expect([res.status, res.body]).toEqual([403, { status: 'failed', message: 'Parent access required' }]);
    }
    const staff = await myShop(staffToken());
    expect([staff.status, staff.body.message]).toEqual([403, 'Parent access required']);
    const student = await myShop(sign({ userId: '770e8400-e29b-41d4-a716-446655440001', school: SCHOOL, role: 'STUDENT' }));
    expect([student.status, student.body.code]).toEqual([403, 'STUDENT_FORBIDDEN']);
    expect((await myShop(null)).status).toBe(401);
    const unverified = await myShop(parentToken({ isVerifiedSchool: false }));
    expect([unverified.status, unverified.body.code]).toEqual([403, 'ACCOUNT_NOT_VERIFIED']);
  });
});

describe('My orders', () => {
  it('lists the parent’s own orders, newest first: never a guest’s, another parent’s, a never-paid card order or another mode’s', async () => {
    await connectCards();
    const kids = await seedFamily(['Noor Khan', 'Zayd Khan']);
    await seedOtherParent();
    const polo = await productWithSizes('Polo navy', [{ label: 'Youth M' }, { label: 'Youth L' }], { priceCents: 2800 });
    const photo = await addPhoto(polo.product.productId);
    const hoodie = await simpleProduct('Spirit hoodie', { priceCents: 4500 });
    await openShop();

    // Placed as a guest with the parent's own email: proves nothing, not listed.
    await placed([{ variantId: hoodie.variantId, quantity: 1 }], { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' } });
    // Another parent's, and a card order cancelled because it was never paid.
    await placed([{ variantId: hoodie.variantId, quantity: 1 }], { buyer: { name: 'Omar Ali', email: 'omar.ali@example.com' }, student: undefined }, otherParentToken());
    const neverPaid = await neverPaidCardOrder([{ variantId: hoodie.variantId, quantity: 1 }]);
    expect(neverPaid).toMatchObject({ status: 'cancelled', cancel_reason: 'unpaid', charge_id: null });
    // An order of the other Stripe mode (a live order on a test server).
    const live = await placed([{ variantId: hoodie.variantId, quantity: 1 }], { student: undefined }, parentToken());
    await pool().query('UPDATE shop_orders SET livemode = true WHERE order_id = $1', [live.order_id]);

    const office = await placed([
      { variantId: polo.size['Youth M'], quantity: 2, studentId: kids['Noor Khan'] },
      { variantId: hoodie.variantId, quantity: 1, studentId: kids['Zayd Khan'] },
    ], { student: undefined, fulfilment: 'send_home' }, parentToken());
    const waiting = await placed([{ variantId: hoodie.variantId, quantity: 1 }], { method: 'card', student: undefined }, parentToken());

    const shop = await shopOf();
    expect(numbers(shop)).toEqual([waiting.order_number, office.order_number]);
    expect(shop.orders[1]).toEqual({
      orderNumber: office.order_number,
      placedAt: expect.any(String),
      status: 'new',
      payment: 'to_pay',
      method: 'office',
      fulfilment: 'send_home',
      itemsSummary: 'Polo navy · Youth M × 2 · Spirit hoodie',
      itemCount: 3,
      forWhom: 'Noor · Zayd',
      thumbUrl: expect.stringContaining(photo.thumbPath),
      totalCents: 10100,
      balanceCents: 10100,
      payBy: null,
      holdUntil: expect.any(String),
      cancelReason: null,
      orderPath: `/pay/${office.public_token}`,
      token: office.public_token,
    });
    expect(new Date(shop.orders[1].holdUntil).getTime()).toBe(new Date(office.hold_until).getTime());
    // Waiting for its card payment: listed, with when its time runs out; no child named (two children, none chosen), no photo.
    expect(shop.orders[0]).toMatchObject({
      status: 'awaiting_payment', payment: 'to_pay', method: 'card', fulfilment: 'pickup', itemsSummary: 'Spirit hoodie', itemCount: 1,
      forWhom: null, thumbUrl: null, totalCents: 4500, balanceCents: 4500, holdUntil: null, cancelReason: null,
    });
    expect(new Date(shop.orders[0].payBy).getTime()).toBe(new Date(waiting.pay_by).getTime());

    // The other parent sees only theirs.
    expect((await shopOf(otherParentToken())).orders.map((o) => o.itemsSummary)).toEqual(['Spirit hoodie']);
  });

  it('each status and payment word, from the office’s changes and the order’s charge', async () => {
    await connectCards();
    await seedFamily(['Aisha Khan']);
    const { variantId } = await simpleProduct('Scarf', { priceCents: 1500 });
    await openShop();
    const item = [{ variantId, quantity: 1 }];
    const officeOrder = () => placed(item, { student: undefined }, parentToken());

    const fresh = await officeOrder();
    const ready = await officeOrder();
    await expectStatus(orderReq('post', ready.order_id, '/ready').send({ notify: false }), 200);
    const handedOver = await officeOrder();
    await expectStatus(orderReq('put', handedOver.order_id, '/handed-over').send({ all: true }), 200);
    const partPaid = await officeOrder();
    await expectStatus(orderReq('post', partPaid.order_id, '/payment').send({ kind: 'cash', amountCents: 500 }), 200);
    const paidAtOffice = await officeOrder();
    await expectStatus(orderReq('post', paidAtOffice.order_id, '/payment').send({ kind: 'cash' }), 200);
    const cancelled = await officeOrder();
    await expectStatus(orderReq('post', cancelled.order_id, '/cancel').send({ notify: false }), 200);
    const expired = await officeOrder();
    await pool().query(`UPDATE shop_orders SET hold_until = now() - interval '1 minute' WHERE order_id = $1`, [expired.order_id]);
    expect(await lifecycle.expireHold(expired.order_id, { client: mockClient })).toBe('cancelled');
    const paidByCard = await paidCardOrder(item);
    // Refunds and a waiver, as the ledger leaves the charge.
    const refunded = await paidCardOrder(item);
    await pool().query(`UPDATE charges SET status = 'refunded', amount_refunded_cents = amount_cents WHERE shop_order_id = $1`, [refunded.order_id]);
    await pool().query(`UPDATE shop_orders SET status = 'cancelled', cancel_reason = 'refunded', cancelled_at = now() WHERE order_id = $1`, [refunded.order_id]);
    const partRefunded = await paidCardOrder(item);
    await pool().query(`UPDATE charges SET status = 'partially_refunded', amount_refunded_cents = 500 WHERE shop_order_id = $1`, [partRefunded.order_id]);
    const waived = await officeOrder();
    await pool().query(`UPDATE charges SET status = 'waived' WHERE shop_order_id = $1`, [waived.order_id]);

    const shop = await shopOf();
    const by = new Map(shop.orders.map((o) => [o.orderNumber, o]));
    const words = (o) => {
      const v = by.get(o.order_number);
      return [v.status, v.payment, v.method, v.balanceCents, v.cancelReason, v.holdUntil ? 'held' : null, v.payBy, v.forWhom];
    };
    expect(words(fresh)).toEqual(['new', 'to_pay', 'office', 1500, null, 'held', null, 'Aisha']);
    expect(words(ready)).toEqual(['ready', 'to_pay', 'office', 1500, null, 'held', null, 'Aisha']);
    expect(words(handedOver)).toEqual(['handed_over', 'to_pay', 'office', 1500, null, 'held', null, 'Aisha']);
    expect(words(partPaid)).toEqual(['new', 'part_paid', 'office', 1000, null, null, null, 'Aisha']);
    expect(words(paidAtOffice)).toEqual(['new', 'paid', 'office', 0, null, null, null, 'Aisha']);
    expect(words(cancelled)).toEqual(['cancelled', 'to_pay', 'office', 0, 'office', null, null, 'Aisha']);
    expect(words(expired)).toEqual(['cancelled', 'to_pay', 'office', 0, 'hold_expired', null, null, 'Aisha']);
    expect(words(paidByCard)).toEqual(['new', 'paid', 'card', 0, null, null, null, 'Aisha']);
    expect(words(refunded)).toEqual(['cancelled', 'refunded', 'card', 0, 'refunded', null, null, 'Aisha']);
    expect(words(partRefunded)).toEqual(['new', 'part_refunded', 'card', 0, null, null, null, 'Aisha']);
    expect(words(waived)).toEqual(['new', 'paid', 'office', 0, null, null, null, 'Aisha']);
    // The two cancelled for nothing paid have no charge any more.
    expect(await chargeOf(cancelled.order_id)).toBeUndefined();
    expect(await chargeOf(expired.order_id)).toBeUndefined();
    expect(shop.orders).toHaveLength(11);
  });

  it('the 50 newest', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Pin', { priceCents: 300 });
    await openShop();
    for (let i = 0; i < 51; i += 1) await placed([{ variantId, quantity: 1 }], { student: undefined }, parentToken());
    const shop = await shopOf();
    expect(shop.orders).toHaveLength(50);
    expect(shop.orders[0].orderNumber).toBe(1051);
    expect(shop.orders[49].orderNumber).toBe(1002);
  });
});

describe('the public routes for a signed-in parent', () => {
  it('PublicShop.viewer.ordersPath: My orders for a signed-in parent with a child here, null for everyone else', async () => {
    await seedFamily();
    await simpleProduct('Sticker');
    await openShop();
    const viewer = async (token) => (await expectStatus(shopGet(token), 200)).body.data.viewer;

    expect(await viewer(parentToken())).toMatchObject({ signedIn: true, ordersPath: '/parent/shop' });
    const noChildHere = sign({ userId: '660e8400-e29b-41d4-a716-446655440398', role: 'PARENT', school: SCHOOL });
    const otherSchool = sign({ userId: PLAYGROUND_PARENT_ID, role: 'PARENT', school: OTHER_SCHOOL });
    for (const token of [null, staffToken(), parentToken({ impersonator: 'someone' }), noChildHere, otherSchool]) {
      expect(await viewer(token)).toMatchObject({ signedIn: false, ordersPath: null });
    }
  });

  it('order.mine on the order page: true with the token of the parent who placed it, false for anyone else', async () => {
    await connectCards();
    await seedFamily();
    await seedOtherParent();
    const { variantId } = await simpleProduct('Sticker', { priceCents: 300 });
    await openShop();
    const item = [{ variantId, quantity: 1 }];

    const mine = await placed(item, { student: undefined }, parentToken());
    expect((await orderPage(mine.public_token, parentToken())).order.mine).toBe(true);
    for (const token of [null, otherParentToken(), staffToken(), parentToken({ impersonator: 'someone' }), 'not-a-token']) {
      expect([token, (await orderPage(mine.public_token, token)).order.mine]).toEqual([token, false]);
    }

    // A guest's order is nobody's, whoever looks.
    const guest = await placed(item);
    expect((await orderPage(guest.public_token, parentToken())).order.mine).toBe(false);

    // A card order cancelled unpaid answers from the order's own copy, and says so too.
    const neverPaid = await neverPaidCardOrder(item);
    const page = await orderPage(neverPaid.public_token, parentToken());
    expect(page).toMatchObject({ status: 'cancelled', order: { status: 'cancelled', cancelReason: 'unpaid', mine: true } });
    expect((await orderPage(neverPaid.public_token, null)).order.mine).toBe(false);

    // The parent's id is never on the page.
    expect(JSON.stringify(page)).not.toContain(PARENT_ID);
  });
});
