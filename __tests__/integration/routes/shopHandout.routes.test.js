// School Shop slice 5 against the real schema: the hand-out screen. Someone
// who holds only `shop.handout` sees the orders waiting to be handed over
// (New or Ready), with grade and pickup / sent home filters and a search,
// in a shape without prices, totals, contact details or notes; ticks items
// handed over as the office does (line by line, the rest, taking one back,
// the same history with their name, two people at once); can't hand over
// an order that isn't paid (the office still can); sees nothing of another
// school; and nothing else of the shop. Stripe and Resend are fakes.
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
  OTHER_ADMIN, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole,
} = require('../../helpers/shopFixtures');
const {
  parentToken, seedSchool, openShop, seedFamily, productWithSizes, simpleProduct, addPhoto,
} = require('../../helpers/storefrontFixtures');
const {
  orderRow, events, placed, detail, orderReq,
} = require('../../helpers/shopOfficeFixtures');

const DOOR = { userId: '550e8400-e29b-41d4-a716-446655440088', email: 'door@example.com', role: 'TEACHER' };
const DOOR_NAME = 'Role Holder';
const door = as(DOOR);
const handoutList = async (query = '', who = door) => (await expectStatus(who('get', `/api/shop/handout/orders${query}`), 200)).body.data;
const tick = (orderId, body, who = door) => who('put', `/api/shop/handout/orders/${orderId}/handed-over`).send(body);
const pay = (orderId) => expectStatus(orderReq('post', orderId, '/payment').send({ kind: 'cash' }), 200);

beforeEach(async () => {
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  await seedSchool();
  await giveRole(DOOR, ['shop.handout']);
});

/** Three orders: a guest's (Grade 4, pickup, paid), a parent's for two children (send home, unpaid), one handed over. */
async function waiting() {
  const kids = await seedFamily(['Noor Haddad', 'Zayd Haddad']);
  await pool().query(`UPDATE students SET grade = 'SK' WHERE student_id = $1`, [kids['Zayd Haddad']]);
  const polo = await productWithSizes('Polo', [{ label: 'S' }, { label: 'M' }], { priceCents: 2800 });
  const cap = await simpleProduct('Cap', { priceCents: 1200 });
  const photo = await addPhoto(polo.product.productId);
  await openShop();
  const guest = await placed([{ variantId: polo.size.S, quantity: 2 }, { variantId: cap.variantId, quantity: 1 }], {
    buyer: { name: 'Dana Guest', email: 'dana@example.com', phone: '416-555-0100' }, student: { name: 'Sam Guest', grade: '4' }, note: 'Family note',
  });
  await pay(guest.order_id);
  await expectStatus(orderReq('put', guest.order_id, '/note').send({ officeNote: 'Office note' }), 200);
  const family = await placed(
    [{ variantId: polo.size.M, quantity: 1, studentId: kids['Noor Haddad'] }, { variantId: cap.variantId, quantity: 1, studentId: kids['Zayd Haddad'] }],
    { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined, fulfilment: 'send_home' },
    parentToken(),
  );
  const done = await placed([{ variantId: cap.variantId, quantity: 1 }], { student: { name: 'Done Already', grade: '4' } });
  await pay(done.order_id);
  await expectStatus(orderReq('put', done.order_id, '/handed-over').send({ all: true }), 200);
  return {
    kids, polo, cap, photo, guest, family, done,
  };
}

describe('the list', () => {
  it('the orders New or Ready, newest first, in a shape without money, contact details or notes', async () => {
    const { guest, family, photo } = await waiting();
    const data = await handoutList();
    expect(data.orders.map((o) => o.orderNumber)).toEqual([family.order_number, guest.order_number]);
    expect(data.grades).toEqual(['SK', '4', '5']);
    expect(data.orders[1]).toEqual({
      orderId: guest.order_id,
      orderNumber: guest.order_number,
      placedAt: expect.any(String),
      status: 'new',
      fulfilment: 'pickup',
      forWhom: 'Sam Guest',
      grades: ['4'],
      paid: true,
      itemCount: 3,
      handedOverCount: 0,
      lines: [
        {
          lineId: expect.any(String), name: 'Polo', sizeLabel: 'S', thumbUrl: `https://mock.supabase.co/storage/v1/object/public/shop-products/${photo.thumbPath}`,
          quantity: 2, handedOver: 0, studentName: null, studentGrade: null, kind: 'item', parentLineId: null,
        },
        {
          lineId: expect.any(String), name: 'Cap', sizeLabel: null, thumbUrl: null, quantity: 1, handedOver: 0, studentName: null, studentGrade: null,
          kind: 'item', parentLineId: null,
        },
      ],
    });
    expect(data.orders[0]).toMatchObject({
      forWhom: 'Noor · Zayd', grades: ['SK', '5'], paid: false, fulfilment: 'send_home',
      lines: [expect.objectContaining({ studentName: 'Noor Haddad', studentGrade: '5' }), expect.objectContaining({ studentName: 'Zayd Haddad', studentGrade: 'SK' })],
    });
    const text = JSON.stringify(data);
    for (const word of ['Cents', 'dana@example.com', '416-555-0100', 'sara.khan@example.com', 'Family note', 'Office note', 'Dana Guest', 'buyer', 'note']) {
      expect(text).not.toContain(word);
    }
  });

  it('filters by grade, by pickup or sent home, and searches by student or order number; grades ignore the filters', async () => {
    const { guest, family } = await waiting();
    expect((await handoutList('?grade=SK')).orders.map((o) => o.orderId)).toEqual([family.order_id]);
    expect((await handoutList('?grade=4')).orders.map((o) => o.orderId)).toEqual([guest.order_id]);
    expect((await handoutList('?grade=9')).orders).toEqual([]);
    expect((await handoutList('?fulfilment=send_home')).orders.map((o) => o.orderId)).toEqual([family.order_id]);
    expect((await handoutList('?fulfilment=pickup')).orders.map((o) => o.orderId)).toEqual([guest.order_id]);
    expect((await handoutList('?fulfilment=drone')).orders).toHaveLength(2);
    expect((await handoutList('?q=zayd')).orders.map((o) => o.orderId)).toEqual([family.order_id]);
    expect((await handoutList('?q=sam%20gu')).orders.map((o) => o.orderId)).toEqual([guest.order_id]);
    expect((await handoutList(`?q=%23${guest.order_number}`)).orders.map((o) => o.orderId)).toEqual([guest.order_id]);
    expect((await handoutList('?q=dana%40example')).orders).toEqual([]);
    const filtered = await handoutList('?grade=SK&q=zayd');
    expect([filtered.orders.length, filtered.grades]).toEqual([1, ['SK', '4', '5']]);
  });

  it('an empty list says so plainly', async () => {
    expect(await handoutList()).toEqual({ orders: [], grades: [] });
  });
});

describe('ticking items handed over', () => {
  it('line by line, the rest, taking one back: the office’s rules and history, with their name', async () => {
    const { guest } = await waiting();
    let h = (await handoutList()).orders.find((o) => o.orderId === guest.order_id);
    const [polo, cap] = h.lines;
    h = (await expectStatus(tick(guest.order_id, { lines: [{ lineId: polo.lineId, handedOver: 1 }] }), 200)).body.data;
    expect([h.status, h.handedOverCount, h.lines[0].handedOver]).toEqual(['new', 1, 1]);
    const tooMany = await tick(guest.order_id, { lines: [{ lineId: cap.lineId, handedOver: 2 }] });
    expect([tooMany.status, tooMany.body.code]).toEqual([409, 'TOO_MANY']);
    h = (await expectStatus(tick(guest.order_id, { all: true }), 200)).body.data;
    expect([h.status, h.handedOverCount]).toEqual(['handed_over', 3]);
    expect((await handoutList()).orders.map((o) => o.orderId)).not.toContain(guest.order_id);
    h = (await expectStatus(tick(guest.order_id, { lines: [{ lineId: cap.lineId, handedOver: 0 }] }), 200)).body.data;
    expect([h.status, h.handedOverCount]).toEqual(['ready', 2]);
    expect(Object.keys(h).sort()).toEqual(['forWhom', 'fulfilment', 'grades', 'handedOverCount', 'itemCount', 'lines', 'orderId', 'orderNumber', 'paid', 'placedAt', 'status']);

    const d = await detail(guest.order_id);
    expect(d.history.map((x) => x.text).slice(-3)).toEqual([
      `Handed over by ${DOOR_NAME}: Polo · S`,
      `Handed over by ${DOOR_NAME}: Polo · S, Cap`,
      `Taken back by ${DOOR_NAME}: Cap`,
    ]);
    expect(d.lines[0]).toMatchObject({ handedOver: 2, handedOverBy: DOOR_NAME });
    expect((await events(guest.order_id)).filter((e) => e.kind === 'handed_over').every((e) => e.user_id === DOOR.userId)).toBe(true);
  });

  it('an order that isn’t paid is refused (NOT_PAID); the office can still hand it over', async () => {
    const { family } = await waiting();
    const res = await tick(family.order_id, { all: true });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOT_PAID', 'Not paid yet. The office takes payment.']);
    expect((await orderRow(family.order_id)).status).toBe('new');
    // Part paid is still not paid.
    await expectStatus(orderReq('post', family.order_id, '/payment').send({ kind: 'cash', amountCents: 100 }), 200);
    expect((await tick(family.order_id, { all: true })).body.code).toBe('NOT_PAID');
    await expectStatus(orderReq('put', family.order_id, '/handed-over').send({ all: true }), 200);
    expect((await orderRow(family.order_id)).status).toBe('handed_over');
  });

  it('two people at once: both land, one after the other', async () => {
    const { guest } = await waiting();
    const h = (await handoutList()).orders.find((o) => o.orderId === guest.order_id);
    const [polo, cap] = h.lines;
    const both = await Promise.all([
      tick(guest.order_id, { lines: [{ lineId: polo.lineId, handedOver: 2 }] }),
      tick(guest.order_id, { lines: [{ lineId: cap.lineId, handedOver: 1 }] }, admin),
    ]);
    expect(both.map((r) => r.status)).toEqual([200, 200]);
    expect(await orderRow(guest.order_id)).toMatchObject({ status: 'handed_over' });
  });

  it('refuses a cancelled order, a line not on the order, another school’s order and a bad body', async () => {
    const { guest, cap } = await waiting();
    const other = await placed([{ variantId: cap.variantId, quantity: 1 }]);
    await expectStatus(orderReq('post', other.order_id, '/cancel').send({}), 200);
    const cancelled = await tick(other.order_id, { all: true });
    expect([cancelled.status, cancelled.body.code]).toEqual([409, 'CANCELLED']);
    const line = await tick(guest.order_id, { lines: [{ lineId: crypto.randomUUID(), handedOver: 1 }] });
    expect(line.status).toBe(404);
    expect((await tick(guest.order_id, {})).status).toBe(400);
    expect((await tick(crypto.randomUUID(), { all: true })).status).toBe(404);
    expect((await tick('nope', { all: true })).status).toBe(404);

    await seedOtherSchool();
    const theirs = await tick(guest.order_id, { all: true }, as(OTHER_ADMIN));
    expect([theirs.status, theirs.body.message]).toEqual([404, 'Order not found']);
    expect((await handoutList('', as(OTHER_ADMIN))).orders).toEqual([]);
  });
});

describe('who may use it', () => {
  it('a holder of shop.handout gets these two routes and nothing else of the shop; shop holders get it too; others none', async () => {
    const { guest } = await waiting();
    for (const [method, url] of [
      ['get', '/api/shop/summary'], ['get', '/api/shop/orders'], ['get', `/api/shop/orders/${guest.order_id}`], ['get', '/api/shop/products'],
      ['get', '/api/shop/stock'], ['get', '/api/shop/settings'], ['post', `/api/shop/orders/${guest.order_id}/payment`],
      ['put', `/api/shop/orders/${guest.order_id}/handed-over`], ['post', `/api/shop/orders/${guest.order_id}/cancel`], ['get', '/api/payments/charges'],
    ]) {
      expect([url, (await door(method, url).send({})).status]).toEqual([url, 403]);
    }
    expect((await door('get', '/api/shop/handout/orders')).status).toBe(200);

    const office = { userId: '550e8400-e29b-41d4-a716-446655440089', email: 'office@example.com', role: 'TEACHER' };
    await giveRole(office, ['shop']);
    expect((await as(office)('get', '/api/shop/handout/orders')).status).toBe(200);
    expect((await admin('get', '/api/shop/handout/orders')).status).toBe(200);

    expect((await as(TEACHER)('get', '/api/shop/handout/orders')).status).toBe(403);
    expect((await as(TEACHER)('put', `/api/shop/handout/orders/${guest.order_id}/handed-over`).send({ all: true })).status).toBe(403);
    const parent = await require('supertest')(require('../setup/integrationApp').getApp())
      .get('/api/shop/handout/orders').set('Authorization', `Bearer ${parentToken()}`);
    expect(parent.status).toBe(403);
  });
});
