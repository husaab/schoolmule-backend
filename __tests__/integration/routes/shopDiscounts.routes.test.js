// School Shop slice 8 against the real schema: discounts. Staff prices (in
// the catalogue, who sees them, a staff member's own order, the parent view,
// a product that needs a child), the sibling percent (which child pays full,
// a tie, one child, products with no discounts, with a staff price), codes
// (percent and amount, chosen products, every reason one is refused, the
// last use taken by two orders at once, a cancelled order giving its use
// back, never free), tax on what is paid (added and included), a bundle with
// each, what the order, its charge, Stripe, the office, the family's page,
// the CSV and the emails keep, swaps and refunds of a discounted line, the
// counter, and the office's Discount codes routes. Every sum is written out.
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
  SCHOOL, OTHER_ADMIN, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole, newProduct, patchProduct, saveSizes, addRate, torontoDay,
} = require('../../helpers/shopFixtures');
const {
  SLUG, PARENT_ID, shopGet, order, orderBody, payLink, sign, parentToken, staffToken, seedSchool, connectCards, openShop, seedFamily, addStudent, publicReq,
} = require('../../helpers/storefrontFixtures');
const {
  chargeOf, detail, orderReq, job,
} = require('../../helpers/shopOfficeFixtures');
const shopEmails = require('../../../services/shop/orderEmails');
const charges = require('../../../services/payments/charges');
const accessStore = require('../../../services/access/accessStore');
const { dayWords } = require('../../../services/shop/discounts');

// ─── Who is who ──────────────────────────────────────────────────────

const STAFF_ID = '770e8400-e29b-41d4-a716-446655440501';
const STAFF_EMAIL = 'tom.okafor@example.com';
const DUAL_ID = '770e8400-e29b-41d4-a716-446655440502';
const DUAL_EMAIL = 'lina.haddad@example.com';

/** A staff account of the school (a teacher unless said). */
async function seedStaff(userId, email, first, last, role = 'TEACHER') {
  await pool().query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2::text, $2::text, '!', $3, $4, $5, $6, true, true) ON CONFLICT (user_id) DO NOTHING`,
    [userId, email, first, last, SCHOOL, role],
  );
  accessStore.invalidateAll();
}

/** Tom Okafor, a teacher; answers his token (staff view). */
async function teacher() {
  await seedStaff(STAFF_ID, STAFF_EMAIL, 'Tom', 'Okafor');
  return sign({
    userId: STAFF_ID, email: STAFF_EMAIL, school: SCHOOL, role: 'TEACHER', baseRole: 'TEACHER', roles: ['TEACHER'],
  });
}

/** Lina Haddad, a teacher who is also the parent of Maya and Omar: her two tokens and her children. */
async function dualRole() {
  await seedStaff(DUAL_ID, DUAL_EMAIL, 'Lina', 'Haddad');
  const kids = {};
  for (const name of ['Maya Haddad', 'Omar Haddad']) {
    kids[name] = await addStudent(name, name === 'Maya Haddad' ? '3' : '6');
    await pool().query(
      `INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, $3, 'Mother', $4)`,
      [kids[name], DUAL_ID, DUAL_EMAIL, SCHOOL],
    );
  }
  const base = {
    userId: DUAL_ID, email: DUAL_EMAIL, school: SCHOOL, baseRole: 'TEACHER', roles: ['TEACHER', 'PARENT'],
  };
  return { staffView: sign({ ...base, role: 'TEACHER' }), parentView: sign({ ...base, role: 'PARENT' }), kids };
}

// ─── The catalogue ───────────────────────────────────────────────────

const SIZE = (values) => ({ name: 'Size', values });

/** A product (on sale unless said) with options and combinations; answers it with `v`: label → variantId. */
async function make(name, {
  options = [], variants = [], onSale = true, ...extra
} = {}) {
  const p = await newProduct(name);
  await patchProduct(p.productId, extra);
  let saved = await saveSizes(p.productId, { options, variants });
  if (onSale) saved = (await expectStatus(admin('post', `/api/shop/products/${p.productId}/status`).send({ status: 'active' }), 200)).body.data;
  return { ...saved, v: Object.fromEntries(saved.variants.map((x) => [x.label, x.variantId])) };
}

/**
 * The shop: the polo ($28.00, staff $20.00, HST 13%; S, M, and L with its
 * own staff price $22.00), the hoodie ($45.00, no discounts, no tax), the
 * scarf ($15.00, no tax), the cap ($10.00, staff $9.50, no tax) and the
 * gala ticket ($25.00, signed-in families only).
 */
async function shop({ open = {} } = {}) {
  const hst = await addRate(SCHOOL, 'HST', 13000);
  const polo = await make('Polo shirt', {
    priceCents: 2800, staffPriceCents: 2000, taxRateId: hst, options: [SIZE(['S', 'M', 'L'])],
    variants: [{ optionValues: ['S'], stockQty: 50 }, { optionValues: ['M'], stockQty: 50 }, { optionValues: ['L'], staffPriceCents: 2200 }],
  });
  const hoodie = await make('Hoodie', { priceCents: 4500, discountable: false });
  const scarf = await make('Scarf', { priceCents: 1500 });
  const cap = await make('Cap', { priceCents: 1000, staffPriceCents: 950 });
  const gala = await make('Gala ticket', { priceCents: 2500, whoCanOrder: 'families' });
  await openShop(open);
  return {
    hst, polo, hoodie, scarf, cap, gala,
    S: polo.v.S, M: polo.v.M, L: polo.v.L, H: hoodie.v['One size'], SC: scarf.v['One size'], CAP: cap.v['One size'], GALA: gala.v['One size'],
  };
}

const quoteBody = (body, token) => publicReq('post', `/api/shop/public/${SLUG}/quote`, token).send(body);
const priced = async (items, { code, token } = {}) => (await expectStatus(quoteBody({ items, ...(code !== undefined ? { code } : {}) }, token), 200)).body.data;
/** Each line as [amount paid, what it would have cost, what came off, why]. */
const offs = (q) => q.lines.map((l) => [l.amountCents, l.listAmountCents, l.discountCents, l.discountLabel]);
const totals = (q) => [q.listSubtotalCents, q.discountCents, q.subtotalCents, q.taxCents, q.totalCents];

const newCode = async (body) => (await expectStatus(admin('post', '/api/shop/discounts').send(body), 201)).body.data;

/** The quote, then the order at its total (a guest's at the office unless said); answers { quote, res, row }. */
async function placeAt(items, { code, token, ...over } = {}) {
  const q = await priced(items, { code, token });
  const res = await order(orderBody({
    items, expectedTotalCents: q.totalCents, ...(code !== undefined ? { code } : {}), ...over,
  }), token);
  const row = res.status === 201 ? (await pool().query('SELECT * FROM shop_orders WHERE public_token = $1', [res.body.data.token])).rows[0] : null;
  return { quote: q, res, row };
}
const orderLines = async (orderId) => (await pool().query(
  `SELECT kind, product_name, variant_label, quantity, unit_price_cents, amount_cents, list_amount_cents, discount_cents, discount_label, tax_cents, student_name
     FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order`, [orderId],
)).rows;
const chargeLines = async (orderId) => (await pool().query(
  `SELECT cl.label, cl.quantity, cl.unit_amount_cents, cl.amount_cents, cl.tax_cents
     FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1 ORDER BY cl.sort_order`, [orderId],
)).rows;

/** A CSV's rows as cells (quoted cells may hold commas). */
const csvRows = (text) => text.split('\r\n').filter(Boolean).map((row) => {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < row.length; i += 1) {
    const ch = row[i];
    if (quoted && ch === '"' && row[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { cells.push(cell); cell = ''; } else cell += ch;
  }
  cells.push(cell);
  return cells;
});

const FAMILY = { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined };

/** A card order paid on Stripe's page (the fake's session, read back by the family's page). */
async function payByCard(row) {
  const c = await chargeOf(row.order_id);
  mockClient.retrieveCheckoutSession.mockResolvedValueOnce({
    id: c.checkout_session_id,
    status: 'complete',
    payment_status: 'paid',
    amount_total: c.amount_cents,
    client_reference_id: c.charge_id,
    metadata: { charge_id: c.charge_id },
    payment_intent: {
      id: 'pi_1', latest_charge: { id: 'ch_1', payment_method_details: { card: { brand: 'visa', last4: '4242', wallet: null } }, balance_transaction: { fee: 120 } },
    },
  });
  await expectStatus(payLink(row.public_token, `?session_id=${c.checkout_session_id}`), 200);
  return c;
}

let sessions = 0;
beforeEach(async () => {
  sessions = 0;
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.createCheckoutSession.mockImplementation(async (account, params) => {
    sessions += 1;
    const id = `cs_test_${sessions}`;
    return {
      id, url: `https://checkout.stripe.com/c/pay/${id}`, status: 'open', payment_status: 'unpaid', expires_at: params.expires_at, ui_mode: params.ui_mode,
    };
  });
  mockClient.expireCheckoutSession.mockResolvedValue({ status: 'expired' });
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  mockClient.createPaymentMethodDomain.mockResolvedValue({});
  await seedSchool();
});

// ─── Staff prices in the catalogue, and the sibling percent ──────────

describe('the catalogue: staff prices and "no discounts"', () => {
  it('a product\'s staff price, a combination\'s own, the one staff pay, and "no discounts"; each must be lower than the price', async () => {
    const p = await newProduct('Polo shirt');
    let saved = await patchProduct(p.productId, { priceCents: 2800, staffPriceCents: 2000 });
    expect([saved.staffPriceCents, saved.discountable, saved.variants[0].staffPriceCents, saved.variants[0].effectiveStaffPriceCents]).toEqual([2000, true, null, 2000]);

    const say = async (req) => {
      const res = await req;
      return [res.status, res.body.code, res.body.message];
    };
    const notLower = [400, 'STAFF_PRICE', 'The staff price must be lower than the price.'];
    expect(await say(admin('patch', `/api/shop/products/${p.productId}`).send({ staffPriceCents: 2800 }))).toEqual(notLower);
    expect(await say(admin('patch', `/api/shop/products/${p.productId}`).send({ priceCents: 1900 }))).toEqual(notLower);
    expect(await say(admin('patch', `/api/shop/products/${p.productId}`).send({ staffPriceCents: 10 })))
      .toEqual([400, undefined, 'Enter a staff price between $0.50 and $10,000.00.']);
    expect(await say(admin('patch', `/api/shop/products/${p.productId}`).send({ discountable: 'no' }))).toEqual([400, undefined, 'Say whether discounts apply to it.']);

    // Combinations: M with its own price $32.00 and own staff price $26.00; L with its own price $18.00 (the product's $20.00 isn't lower).
    saved = await saveSizes(p.productId, {
      options: [SIZE(['S', 'M', 'L'])],
      variants: [{ optionValues: ['S'] }, { optionValues: ['M'], priceCents: 3200, staffPriceCents: 2600 }, { optionValues: ['L'], priceCents: 1800 }],
    });
    expect(saved.variants.map((v) => [v.label, v.effectivePriceCents, v.staffPriceCents, v.effectiveStaffPriceCents])).toEqual([
      ['S', 2800, null, 2000], ['M', 3200, 2600, 2600], ['L', 1800, null, null],
    ]);
    const tooHigh = admin('put', `/api/shop/products/${p.productId}/variants`).send({
      options: [SIZE(['S'])], variants: [{ optionValues: ['S'], staffPriceCents: 2800 }],
    });
    expect(await say(tooHigh)).toEqual(notLower);
    // Leaving staffPriceCents out keeps it; null clears it.
    const ids = Object.fromEntries(saved.variants.map((v) => [v.label, v.variantId]));
    saved = await saveSizes(p.productId, {
      options: [SIZE(['S', 'M', 'L'])],
      variants: [{ variantId: ids.S, optionValues: ['S'] }, { variantId: ids.M, optionValues: ['M'] }, { variantId: ids.L, optionValues: ['L'], staffPriceCents: null }],
    });
    expect(saved.variants.map((v) => v.staffPriceCents)).toEqual([null, 2600, null]);

    saved = await patchProduct(p.productId, { discountable: false });
    expect(saved.discountable).toBe(false);
    // A copy keeps its staff prices and "no discounts".
    const copy = (await expectStatus(admin('post', `/api/shop/products/${p.productId}/duplicate`), 201)).body.data;
    expect([copy.staffPriceCents, copy.discountable, copy.variants.map((v) => v.staffPriceCents)]).toEqual([2000, false, [null, 2600, null]]);
  });

  it('a bundle can have a staff price too', async () => {
    const b = (await expectStatus(admin('post', '/api/shop/products').send({ name: 'Starter kit', kind: 'bundle' }), 201)).body.data;
    const saved = await patchProduct(b.productId, { priceCents: 7000, staffPriceCents: 6000 });
    expect([saved.staffPriceCents, saved.variants[0].effectiveStaffPriceCents]).toEqual([6000, 6000]);
  });

  it('the sibling percent in Shop settings: 1 to 90, or none', async () => {
    const put = (siblingPercent) => admin('put', '/api/shop/settings').send({ siblingPercent });
    expect((await expectStatus(put(10), 200)).body.data.siblingPercent).toBe(10);
    for (const bad of [0, 91, '10', 12.5]) {
      const res = await put(bad);
      expect([res.status, res.body.message]).toEqual([400, 'Choose a percent from 1 to 90.']);
    }
    expect((await expectStatus(put(null), 200)).body.data.siblingPercent).toBeNull();
  });
});

// ─── Who sees what ───────────────────────────────────────────────────

describe('the public shop: who is staff, and who is told the sibling percent', () => {
  it('a guest sees no staff prices; a signed-in teacher sees them throughout, with their name, and can\'t order what needs a child', async () => {
    const s = await shop();
    const guest = (await expectStatus(shopGet(), 200)).body.data;
    const guestPolo = guest.products.find((p) => p.productId === s.polo.productId);
    expect(['staffPriceRange' in guestPolo, guestPolo.variants.some((v) => 'staffPriceCents' in v)]).toEqual([false, false]);
    expect([guest.viewer.staff, guest.viewer.canSwitchToParent, guest.siblingPercent]).toEqual([false, false, null]);

    const token = await teacher();
    const seen = (await expectStatus(shopGet(token), 200)).body.data;
    expect(seen.viewer).toEqual({
      signedIn: false, name: 'Tom Okafor', email: STAFF_EMAIL, children: [], ordersPath: null, staff: true, canSwitchToParent: false,
    });
    const polo = seen.products.find((p) => p.productId === s.polo.productId);
    expect(polo.variants.map((v) => [v.label, v.priceCents, v.staffPriceCents])).toEqual([['S', 2800, 2000], ['M', 2800, 2000], ['L', 2800, 2200]]);
    expect(polo.staffPriceRange).toEqual({ minCents: 2000, maxCents: 2200 });
    const scarf = seen.products.find((p) => p.productId === s.scarf.productId);
    expect([scarf.variants[0].staffPriceCents, scarf.staffPriceRange]).toEqual([null, null]);
    const gala = seen.products.find((p) => p.productId === s.gala.productId);
    expect(gala.blocked).toBe('families');
    // A guest is told to sign in for it.
    expect(guest.products.find((p) => p.productId === s.gala.productId).blocked).toBe('sign_in');
  });

  it('a "view as" preview, another school\'s staff and an archived teacher are guests; an admin is staff', async () => {
    await shop();
    await seedOtherSchool();
    await teacher();
    const guests = [
      sign({ userId: STAFF_ID, email: STAFF_EMAIL, school: SCHOOL, role: 'TEACHER', impersonator: 'someone' }),
      sign({ userId: OTHER_ADMIN.userId, email: OTHER_ADMIN.email, school: OTHER_ADMIN.school, role: 'ADMIN' }),
    ];
    for (const token of guests) expect((await expectStatus(shopGet(token), 200)).body.data.viewer.staff).toBe(false);
    expect((await expectStatus(shopGet(staffToken()), 200)).body.data.viewer).toMatchObject({ staff: true, name: 'Office Admin' });
    await pool().query('UPDATE users SET is_archived = true WHERE user_id = $1', [STAFF_ID]);
    accessStore.invalidateAll();
    const archived = sign({
      userId: STAFF_ID, email: STAFF_EMAIL, school: SCHOOL, role: 'TEACHER',
    });
    expect((await expectStatus(shopGet(archived), 200)).body.data.viewer.staff).toBe(false);
  });

  it('a teacher who is also a parent: in the staff view, "switch to your parent view"; in the parent view, a parent who still pays staff prices', async () => {
    const s = await shop({ open: { siblingPercent: 10 } });
    const { staffView, parentView, kids } = await dualRole();
    const asStaff = (await expectStatus(shopGet(staffView), 200)).body.data;
    expect([asStaff.viewer.signedIn, asStaff.viewer.staff, asStaff.viewer.canSwitchToParent, asStaff.siblingPercent]).toEqual([false, true, true, null]);
    expect(asStaff.products.find((p) => p.productId === s.gala.productId).blocked).toBe('families');
    const q = await priced([{ variantId: s.GALA, quantity: 1 }], { token: staffView });
    expect(q.lines[0].problem).toEqual({ code: 'FAMILIES', message: 'Switch to your parent view to order this.' });
    // Without children at the school, the plain sentence.
    const plain = await priced([{ variantId: s.GALA, quantity: 1 }], { token: await teacher() });
    expect(plain.lines[0].problem).toEqual({ code: 'FAMILIES', message: 'This is for families.' });

    const asParent = (await expectStatus(shopGet(parentView), 200)).body.data;
    expect(asParent.viewer).toMatchObject({
      signedIn: true, staff: true, canSwitchToParent: false, name: 'Lina Haddad',
      children: [{ studentId: kids['Maya Haddad'], name: 'Maya Haddad', grade: '3' }, { studentId: kids['Omar Haddad'], name: 'Omar Haddad', grade: '6' }],
    });
    expect([asParent.siblingPercent, asParent.products.find((p) => p.productId === s.gala.productId).blocked]).toEqual([10, null]);
    expect(asParent.products.find((p) => p.productId === s.polo.productId).staffPriceRange).toEqual({ minCents: 2000, maxCents: 2200 });
  });

  it('the sibling percent is told only to a signed-in parent with more than one child', async () => {
    await shop({ open: { siblingPercent: 10 } });
    await seedFamily(['Aisha Khan', 'Bilal Khan']);
    expect((await expectStatus(shopGet(parentToken()), 200)).body.data.siblingPercent).toBe(10);
    await pool().query('DELETE FROM parent_students WHERE parent_id = $1 AND student_id IN (SELECT student_id FROM students WHERE name = $2)', [PARENT_ID, 'Bilal Khan']);
    expect((await expectStatus(shopGet(parentToken()), 200)).body.data.siblingPercent).toBeNull();
  });

  it('a limited product or one for certain grades needs a child too', async () => {
    await shop();
    const limited = await make('Yearbook', { priceCents: 3000, limitQty: 1, limitPer: 'student' });
    const graded = await make('Grade 8 hoodie', { priceCents: 3000, grades: ['8'] });
    const token = await teacher();
    const seen = (await expectStatus(shopGet(token), 200)).body.data;
    expect([limited, graded].map((x) => seen.products.find((p) => p.productId === x.productId).blocked)).toEqual(['families', 'families']);
    const q = await priced([{ variantId: limited.v['One size'], quantity: 1 }, { variantId: graded.v['One size'], quantity: 1 }], { token });
    expect(q.lines.map((l) => l.problem.code)).toEqual(['FAMILIES', 'FAMILIES']);
  });
});

// ─── Staff prices on a quote and an order ────────────────────────────

describe('a staff price', () => {
  it('a teacher pays it: 2 polos at $28.00, staff $20.00: $56.00 − $16.00 = $40.00, HST on $40.00 is $5.20, $45.20', async () => {
    const s = await shop();
    const token = await teacher();
    const q = await priced([{ variantId: s.S, quantity: 2 }, { variantId: s.SC, quantity: 1 }], { token });
    expect(offs(q)).toEqual([[4000, 5600, 1600, 'Staff price'], [1500, null, 0, null]]);
    expect(q.lines[0]).toMatchObject({ unitPriceCents: 2800, quantity: 2 });
    // 5600 + 1500 = 7100 listed; 1600 off; 4000 + 1500 = 5500; HST 13% of 4000 = 520; 6020.
    expect(totals(q)).toEqual([7100, 1600, 5500, 520, 6020]);
    expect([q.discounts, q.code, q.taxSummary]).toEqual([[{ label: 'Staff price', cents: 1600 }], null, [{ name: 'HST', rateMilli: 13000, cents: 520, included: false }]]);
    // The same cart for a guest: no staff price. 5600 + 1500 = 7100, HST 728, 7828.
    expect(totals(await priced([{ variantId: s.S, quantity: 2 }, { variantId: s.SC, quantity: 1 }]))).toEqual([7100, 0, 7100, 728, 7828]);
  });

  it('tax included in the prices is worked out on the staff price: HST inside $20.00 is $2.30', async () => {
    const s = await shop({ open: { taxMode: 'included' } });
    const q = await priced([{ variantId: s.S, quantity: 1 }], { token: await teacher() });
    // 2000 − round(2000 × 100000 / 113000) = 2000 − 1770 = 230, nothing added on top.
    expect([totals(q), q.taxSummary]).toEqual([[2800, 800, 2000, 230, 2000], [{ name: 'HST', rateMilli: 13000, cents: 230, included: true }]]);
  });

  it('a staff member\'s own order: no student, the order is theirs ("Staff"), each line and the charge keep what was paid, what it would have cost and why', async () => {
    const s = await shop();
    await connectCards();
    const token = await teacher();
    const buyer = { name: 'Tom Okafor', email: STAFF_EMAIL };
    // Naming a child without a parent view is refused, as for anyone not signed in as a parent.
    const child = await order(orderBody({
      items: [{ variantId: s.S, quantity: 1, studentId: crypto.randomUUID() }], expectedTotalCents: 2260, buyer, student: undefined,
    }), token);
    expect([child.status, child.body.code]).toEqual([401, 'SIGN_IN_AGAIN']);

    const { res, row } = await placeAt([{ variantId: s.S, quantity: 2 }], {
      token, buyer, student: undefined, method: 'card',
    });
    expect(res.status).toBe(201);
    expect(row).toMatchObject({
      staff_user_id: STAFF_ID, parent_user_id: null, student_name: null, buyer_name: 'Tom Okafor',
      subtotal_cents: 4000, tax_cents: 520, total_cents: 4520, discount_cents: 1600, discount_code: null, discount_code_id: null,
    });
    expect(await orderLines(row.order_id)).toEqual([{
      kind: 'item', product_name: 'Polo shirt', variant_label: 'S', quantity: 2, unit_price_cents: 2800, amount_cents: 4000,
      list_amount_cents: 5600, discount_cents: 1600, discount_label: 'Staff price', tax_cents: 520, student_name: null,
    }]);
    // The charge: what is paid, its lines summing to it with the tax on top; Stripe is asked for exactly that.
    const c = await chargeOf(row.order_id);
    expect([c.amount_cents, c.tax_cents]).toEqual([4520, 520]);
    expect(await chargeLines(row.order_id)).toEqual([{
      label: 'Polo shirt · S', quantity: 2, unit_amount_cents: 2800, amount_cents: 4000, tax_cents: 520,
    }]);
    const stripe = mockClient.createCheckoutSession.mock.calls[0][1].line_items;
    expect(stripe.map((l) => [l.price_data.product_data.name, l.price_data.unit_amount, l.quantity])).toEqual([['Polo shirt · S', 4000, 1], ['HST (13%)', 520, 1]]);
    expect(stripe.reduce((sum, l) => sum + l.price_data.unit_amount * l.quantity, 0)).toBe(c.amount_cents);

    // The family's page (here, his own).
    const page = (await expectStatus(payLink(row.public_token), 200)).body.data;
    expect(page.order).toMatchObject({ staffOrder: true, discountCents: 1600, discounts: [{ label: 'Staff price', cents: 1600 }], studentName: null });
    expect(page.order.items[0]).toMatchObject({
      unitPriceCents: 2800, amountCents: 4000, listAmountCents: 5600, discountCents: 1600, discountLabel: 'Staff price',
    });
    expect(page.lines.map((l) => [l.amountCents, l.taxCents])).toEqual([[4000, 520]]);
    expect(page).toMatchObject({ amountCents: 4520, subtotalCents: 4000, taxCents: 520 });
  });

  it('the office reads a staff member\'s own order as "Staff", with what came off', async () => {
    const s = await shop();
    const token = await teacher();
    const { row } = await placeAt([{ variantId: s.S, quantity: 2 }], { token, buyer: { name: 'Tom Okafor', email: STAFF_EMAIL }, student: undefined });
    const d = await detail(row.order_id);
    expect(d).toMatchObject({
      staffOrder: true, forWhom: 'Staff', discountCents: 1600, discountCode: null, discounts: [{ label: 'Staff price', cents: 1600 }],
      subtotalCents: 4000, taxCents: 520, totalCents: 4520, guest: true,
    });
    expect(d.lines[0]).toMatchObject({
      unitPriceCents: 2800, amountCents: 4000, listAmountCents: 5600, discountCents: 1600, discountLabel: 'Staff price',
    });
    const listed = (await expectStatus(admin('get', '/api/shop/orders'), 200)).body.data.orders[0];
    expect([listed.staffOrder, listed.forWhom, listed.discountCents]).toEqual([true, 'Staff', 1600]);
    const slip = (await expectStatus(admin('get', `/api/shop/orders/slips?ids=${row.order_id}`), 200)).body.data.slips[0];
    expect([slip.forWhom, slip.staffOrder, slip.discountCents]).toEqual(['Staff', true, 1600]);
    // The CSV: "For" and "Student" say Staff; Amount is what was paid, then List amount, Discount, Why, Code.
    const [, csvRow] = csvRows((await expectStatus(admin('get', '/api/shop/orders.csv'), 200)).text);
    expect([csvRow[7], csvRow[14], csvRow[12], csvRow[13], ...csvRow.slice(24)]).toEqual(['Staff', 'Staff', '$28.00', '$40.00', '$56.00', '$16.00', 'Staff price', '']);

    // The office's new-order email says who it's for and what came off.
    const mail = await shopEmails.placedHandler.build(await job('shop_order_new'));
    expect(mail.message.html).toContain('Staff');
    expect(mail.message.html).toContain('(was $56.00, Staff price)');
    expect(mail.message.html).toContain('Staff price: &minus;$16.00');
  });

  it('a teacher who is also a parent orders as a parent in the parent view, children on the lines, at staff prices', async () => {
    const s = await shop();
    const { parentView, kids } = await dualRole();
    const items = [{ variantId: s.S, quantity: 1, studentId: kids['Maya Haddad'] }, { variantId: s.GALA, quantity: 1, studentId: kids['Omar Haddad'] }];
    const { res, row } = await placeAt(items, { token: parentView, buyer: { name: 'Lina Haddad', email: DUAL_EMAIL }, student: undefined });
    expect(res.status).toBe(201);
    expect([row.parent_user_id, row.staff_user_id, row.discount_cents, row.subtotal_cents]).toEqual([DUAL_ID, null, 800, 2000 + 2500]);
    expect((await orderLines(row.order_id)).map((l) => [l.student_name, l.amount_cents, l.discount_label])).toEqual([
      ['Maya Haddad', 2000, 'Staff price'], ['Omar Haddad', 2500, null],
    ]);
    expect((await detail(row.order_id))).toMatchObject({ staffOrder: false, forWhom: 'Maya Haddad Gr 3 · Omar Haddad Gr 6' });
  });
});

// ─── The sibling percent ─────────────────────────────────────────────

describe('the sibling percent', () => {
  /** Sara Khan's children Aisha and Bilal (in that order: the family's), and the shop at 10% for siblings. */
  async function family() {
    const s = await shop({ open: { siblingPercent: 10 } });
    const kids = await seedFamily(['Aisha Khan', 'Bilal Khan']);
    return { ...s, aisha: kids['Aisha Khan'], bilal: kids['Bilal Khan'] };
  }

  it('the child whose items come to the most pays full; the other\'s polos get 10% off (the hoodie with no discounts counts toward who pays full)', async () => {
    const f = await family();
    const items = [
      { variantId: f.S, quantity: 2, studentId: f.aisha },
      { variantId: f.H, quantity: 1, studentId: f.bilal },
      { variantId: f.M, quantity: 1, studentId: f.bilal },
    ];
    const q = await priced(items, { token: parentToken() });
    // Aisha 5600, Bilal 4500 + 2800 = 7300: Bilal pays full. Aisha's polos: 5600 − 560 = 5040.
    expect(offs(q)).toEqual([[5040, 5600, 560, 'Sibling 10%'], [4500, null, 0, null], [2800, null, 0, null]]);
    // HST: 13% of 5040 = 655.2 → 655, of 2800 = 364; 1019. 5040 + 4500 + 2800 = 12340; 13359.
    expect(totals(q)).toEqual([12900, 560, 12340, 1019, 13359]);
    expect(q.discounts).toEqual([{ label: 'Sibling 10%', cents: 560 }]);

    const { row } = await placeAt(items, { token: parentToken(), ...FAMILY });
    expect([row.subtotal_cents, row.tax_cents, row.total_cents, row.discount_cents]).toEqual([12340, 1019, 13359, 560]);
    expect((await orderLines(row.order_id)).map((l) => [l.student_name, l.amount_cents, l.list_amount_cents, l.discount_cents, l.discount_label, l.tax_cents])).toEqual([
      ['Aisha Khan', 5040, 5600, 560, 'Sibling 10%', 655], ['Bilal Khan', 4500, null, 0, null, 0], ['Bilal Khan', 2800, null, 0, null, 364],
    ]);
    expect((await chargeOf(row.order_id)).amount_cents).toBe(13359);
    expect((await chargeLines(row.order_id)).map((l) => l.amount_cents)).toEqual([5040, 4500, 2800]);
  });

  it('a tie goes to the child listed first in the family, whatever the cart\'s order', async () => {
    const f = await family();
    const q = await priced([{ variantId: f.S, quantity: 1, studentId: f.bilal }, { variantId: f.S, quantity: 1, studentId: f.aisha }], { token: parentToken() });
    // 2800 each: Aisha is first, so Bilal's 2800 − 280 = 2520 (HST 327.6 → 328); Aisha's 2800 (HST 364). 5320, 692, 6012.
    expect(offs(q)).toEqual([[2520, 2800, 280, 'Sibling 10%'], [2800, null, 0, null]]);
    expect(totals(q)).toEqual([5600, 280, 5320, 692, 6012]);
  });

  it('one child, a line for nobody, a second child with only what has no discounts, a guest: nothing off', async () => {
    const f = await family();
    expect((await priced([{ variantId: f.S, quantity: 2, studentId: f.aisha }], { token: parentToken() })).discountCents).toBe(0);
    expect((await priced([{ variantId: f.S, quantity: 1, studentId: f.aisha }, { variantId: f.SC, quantity: 1 }], { token: parentToken() })).discountCents).toBe(0);
    const noDiscount = await priced([{ variantId: f.S, quantity: 3, studentId: f.aisha }, { variantId: f.H, quantity: 1, studentId: f.bilal }], { token: parentToken() });
    expect([noDiscount.discountCents, noDiscount.subtotalCents]).toEqual([0, 8400 + 4500]);
    // A guest can't name children at all: their lines are nobody's.
    const guest = await priced([{ variantId: f.S, quantity: 1, studentId: f.aisha }, { variantId: f.S, quantity: 1, studentId: f.bilal }]);
    expect(guest.discountCents).toBe(0);
    // Off in Shop settings: nothing.
    await expectStatus(admin('put', '/api/shop/settings').send({ siblingPercent: null }), 200);
    expect((await priced([{ variantId: f.S, quantity: 1, studentId: f.aisha }, { variantId: f.S, quantity: 1, studentId: f.bilal }], { token: parentToken() })).discountCents).toBe(0);
  });

  it('with a staff price, one reduction per line, the lower price: the cap\'s sibling price beats its staff price, the polo\'s staff price beats its sibling price', async () => {
    const s = await shop({ open: { siblingPercent: 10 } });
    const { parentView, kids } = await dualRole();
    const maya = kids['Maya Haddad'];
    const omar = kids['Omar Haddad'];
    const q = await priced([{ variantId: s.CAP, quantity: 1, studentId: maya }, { variantId: s.S, quantity: 1, studentId: omar }], { token: parentView });
    // After staff prices Maya 950, Omar 2000: Omar pays full (his polo at the staff price 2000).
    // Maya's cap: 10% off 1000 = 900 against the staff price 950: 900, the sibling price.
    expect(offs(q)).toEqual([[900, 1000, 100, 'Sibling 10%'], [2000, 2800, 800, 'Staff price']]);
    // HST on the polo's 2000: 260. 900 + 2000 = 2900; 3160.
    expect(totals(q)).toEqual([3800, 900, 2900, 260, 3160]);
    expect(q.discounts).toEqual([{ label: 'Staff price', cents: 800 }, { label: 'Sibling 10%', cents: 100 }]);
    // Maya's polo instead: the staff price 2000 beats 10% off (2520).
    const polo = await priced([{ variantId: s.S, quantity: 1, studentId: maya }, { variantId: s.M, quantity: 2, studentId: omar }], { token: parentView });
    expect(offs(polo)).toEqual([[2000, 2800, 800, 'Staff price'], [4000, 5600, 1600, 'Staff price']]);
  });
});

// ─── Codes ───────────────────────────────────────────────────────────

describe('a code at checkout', () => {
  it('a percent off everything that can be discounted (not the hoodie), typed in any case', async () => {
    const s = await shop();
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const q = await priced([{ variantId: s.S, quantity: 2 }, { variantId: s.H, quantity: 1 }], { code: ' welcome10 ' });
    // The polos: 5600 − 560 = 5040 (HST 655); the hoodie has no discounts: 4500. 9540 + 655 = 10195.
    expect(offs(q)).toEqual([[5040, 5600, 560, 'WELCOME10'], [4500, null, 0, null]]);
    expect(totals(q)).toEqual([10100, 560, 9540, 655, 10195]);
    expect([q.code, q.discounts]).toEqual([{
      code: 'WELCOME10', applied: true, cents: 560, message: null,
    }, [{ label: 'WELCOME10', cents: 560 }]]);
  });

  it('an amount spread across the lines in proportion, the cent left over on the largest', async () => {
    const s = await shop();
    await newCode({ code: 'FIVEOFF', kind: 'amount', amountCents: 500 });
    const q = await priced([{ variantId: s.S, quantity: 1 }, { variantId: s.SC, quantity: 1 }, { variantId: s.H, quantity: 1 }], { code: 'FIVEOFF' });
    // $5.00 over the polo 2800 and the scarf 1500 (4300): 325.58 → 325 and 174.41 → 174 (499), the 1 left on the polo: 326 + 174.
    // Polo 2800 − 326 = 2474 (HST 321.62 → 322), scarf 1500 − 174 = 1326, hoodie 4500: 8300 + 322 = 8622.
    expect(offs(q)).toEqual([[2474, 2800, 326, 'FIVEOFF'], [1326, 1500, 174, 'FIVEOFF'], [4500, null, 0, null]]);
    expect(totals(q)).toEqual([8800, 500, 8300, 322, 8622]);
  });

  it('only on chosen products', async () => {
    const s = await shop();
    await newCode({
      code: 'POLO15', kind: 'percent', percent: 15, productIds: [s.polo.productId],
    });
    const q = await priced([{ variantId: s.S, quantity: 1 }, { variantId: s.SC, quantity: 1 }], { code: 'polo15' });
    // 15% of 2800 = 420: 2380 (HST 309.4 → 309); the scarf 1500. 3880 + 309 = 4189.
    expect(offs(q)).toEqual([[2380, 2800, 420, 'POLO15'], [1500, null, 0, null]]);
    expect(totals(q)).toEqual([4300, 420, 3880, 309, 4189]);
    const none = await priced([{ variantId: s.SC, quantity: 1 }], { code: 'POLO15' });
    expect([none.code, none.totalCents]).toEqual([{
      code: 'POLO15', applied: false, cents: 0, message: "That code doesn't apply to anything in your cart.",
    }, 1500]);
  });

  it('after a staff price, and after the sibling percent', async () => {
    const s = await shop({ open: { siblingPercent: 10 } });
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const staff = await priced([{ variantId: s.S, quantity: 2 }], { code: 'WELCOME10', token: await teacher() });
    // Staff 4000, then 10% of 4000 = 400: 3600 (HST 468). 4068.
    expect(offs(staff)).toEqual([[3600, 5600, 2000, 'Staff price + WELCOME10']]);
    expect(totals(staff)).toEqual([5600, 2000, 3600, 468, 4068]);
    expect(staff.discounts).toEqual([{ label: 'Staff price', cents: 1600 }, { label: 'WELCOME10', cents: 400 }]);

    const kids = await seedFamily(['Aisha Khan', 'Bilal Khan']);
    const q = await priced([
      { variantId: s.S, quantity: 2, studentId: kids['Aisha Khan'] },
      { variantId: s.H, quantity: 1, studentId: kids['Bilal Khan'] },
      { variantId: s.M, quantity: 1, studentId: kids['Bilal Khan'] },
    ], { code: 'WELCOME10', token: parentToken() });
    // Aisha's polos 5040 after the sibling price, then 10% (504): 4536 (HST 589.68 → 590). Bilal pays full: the hoodie 4500 (no
    // discounts), his polo 2800 − 280 = 2520 (HST 327.6 → 328). 4536 + 4500 + 2520 = 11556; tax 918; 12474.
    expect(offs(q)).toEqual([[4536, 5600, 1064, 'Sibling 10% + WELCOME10'], [4500, null, 0, null], [2520, 2800, 280, 'WELCOME10']]);
    expect(totals(q)).toEqual([12900, 1344, 11556, 918, 12474]);
    expect(q.discounts).toEqual([{ label: 'WELCOME10', cents: 784 }, { label: 'Sibling 10%', cents: 560 }]);
  });

  it('the smallest order counts what can be discounted, after the reductions', async () => {
    const s = await shop();
    await newCode({
      code: 'BIG50', kind: 'amount', amountCents: 500, minSubtotalCents: 5000,
    });
    const refused = { applied: false, cents: 0, message: 'That code needs an order of $50.00 or more.' };
    // 2800 + 1500 = 4300; the hoodie (no discounts) doesn't count.
    expect((await priced([{ variantId: s.S, quantity: 1 }, { variantId: s.SC, quantity: 1 }], { code: 'BIG50' })).code).toMatchObject(refused);
    expect((await priced([{ variantId: s.S, quantity: 1 }, { variantId: s.SC, quantity: 1 }, { variantId: s.H, quantity: 1 }], { code: 'BIG50' })).code).toMatchObject(refused);
    // Two polos: 5600 + 1500 = 7100. $5.00 over them: 394.36 → 394 and 105.63 → 105, the 1 left on the polos: 395 + 105.
    const q = await priced([{ variantId: s.S, quantity: 2 }, { variantId: s.SC, quantity: 1 }], { code: 'BIG50' });
    // 5600 − 395 = 5205 (HST 676.65 → 677), 1500 − 105 = 1395: 6600 + 677 = 7277.
    expect(offs(q)).toEqual([[5205, 5600, 395, 'BIG50'], [1395, 1500, 105, 'BIG50']]);
    expect(totals(q)).toEqual([7100, 500, 6600, 677, 7277]);
    // A staff member's reductions come first: their polos at 4000 + 1500 = 5500, still enough.
    expect((await priced([{ variantId: s.S, quantity: 2 }, { variantId: s.SC, quantity: 1 }], { code: 'BIG50', token: await teacher() })).code.applied).toBe(true);
  });

  it('every reason one is refused, in the family\'s words, and the cart priced without it', async () => {
    const s = await shop();
    await newCode({ code: 'OFFNOW', kind: 'percent', percent: 10, active: false });
    await newCode({
      code: 'LATER', kind: 'percent', percent: 10, startsOn: torontoDay(6),
    });
    await newCode({
      code: 'PAST', kind: 'percent', percent: 10, endsOn: torontoDay(-1),
    });
    await newCode({
      code: 'TODAY', kind: 'percent', percent: 10, startsOn: torontoDay(0), endsOn: torontoDay(0),
    });
    await newCode({ code: 'ONCE', kind: 'percent', percent: 10, oncePerFamily: true });
    const items = [{ variantId: s.S, quantity: 1 }];
    const said = async (code, token) => {
      const q = await priced(items, { code, token });
      return [q.code.applied, q.code.message, q.totalCents];
    };
    const full = 2800 + 364;
    expect(await said('NOPE')).toEqual([false, "We couldn't find that code.", full]);
    expect(await said('x')).toEqual([false, "We couldn't find that code.", full]);
    expect(await said('OFFNOW')).toEqual([false, 'That code is no longer in use.', full]);
    expect(await said('LATER')).toEqual([false, `That code starts on ${dayWords(torontoDay(6))}.`, full]);
    expect(await said('PAST')).toEqual([false, `That code ended on ${dayWords(torontoDay(-1))}.`, full]);
    // On its first and last day: 2800 − 280 = 2520, HST 328.
    expect(await said('TODAY')).toEqual([true, null, 2520 + 328]);
    expect(await said('ONCE')).toEqual([false, 'Sign in to use that code.', full]);
    // No code (or an empty one): no `code` at all.
    expect((await priced(items, { code: '  ' })).code).toBeNull();
    expect((await priced(items)).code).toBeNull();
  });

  it('once per family: a parent\'s second order is told; a staff member counts as their own family', async () => {
    const s = await shop();
    await newCode({ code: 'ONCE', kind: 'percent', percent: 10, oncePerFamily: true });
    const kids = await seedFamily(['Aisha Khan']);
    const items = [{ variantId: s.S, quantity: 1, studentId: kids['Aisha Khan'] }];
    expect((await placeAt(items, { code: 'ONCE', token: parentToken(), ...FAMILY })).res.status).toBe(201);
    expect((await priced(items, { code: 'ONCE', token: parentToken() })).code.message).toBe('Your family has already used that code.');
    const token = await teacher();
    const staffItems = [{ variantId: s.S, quantity: 1 }];
    expect((await placeAt(staffItems, {
      code: 'ONCE', token, buyer: { name: 'Tom Okafor', email: STAFF_EMAIL }, student: undefined,
    })).res.status).toBe(201);
    expect((await priced(staffItems, { code: 'ONCE', token })).code.message).toBe('Your family has already used that code.');
  });

  it('never free: a code that would bring the order under $0.50 is refused', async () => {
    const s = await shop();
    await newCode({ code: 'HUNDRED', kind: 'amount', amountCents: 10000 });
    await newCode({ code: 'ALLOFF', kind: 'percent', percent: 100 });
    const free = { applied: false, cents: 0, message: 'This code would make the order free. Ask the office.' };
    expect((await priced([{ variantId: s.SC, quantity: 1 }], { code: 'HUNDRED' })).code).toMatchObject(free);
    expect((await priced([{ variantId: s.SC, quantity: 1 }], { code: 'ALLOFF' })).code).toMatchObject(free);
    // With the hoodie (no discounts) beside it, the scarf comes to $0.00 and the order to $45.00: allowed.
    const q = await priced([{ variantId: s.SC, quantity: 1 }, { variantId: s.H, quantity: 1 }], { code: 'ALLOFF' });
    expect([offs(q), totals(q)]).toEqual([[[0, 1500, 1500, 'ALLOFF'], [4500, null, 0, null]], [6000, 1500, 4500, 0, 4500]]);
  });

  it('a bundle takes a staff price and a code like any product; its items carry no price', async () => {
    const s = await shop();
    const b = (await expectStatus(admin('post', '/api/shop/products').send({ name: 'Starter kit', kind: 'bundle' }), 201)).body.data;
    await patchProduct(b.productId, { priceCents: 7000, staffPriceCents: 6000, taxRateId: s.hst });
    await expectStatus(admin('put', `/api/shop/products/${b.productId}/items`).send({ items: [{ productId: s.scarf.productId, quantity: 2 }] }), 200);
    const kit = (await expectStatus(admin('post', `/api/shop/products/${b.productId}/status`).send({ status: 'active' }), 200)).body.data;
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const items = [{ variantId: kit.variants[0].variantId, quantity: 1 }];
    const q = await priced(items, { code: 'WELCOME10', token: await teacher() });
    // Staff 6000, then 10%: 5400 (HST 702). 6102.
    expect([offs(q), totals(q)]).toEqual([[[5400, 7000, 1600, 'Staff price + WELCOME10']], [7000, 1600, 5400, 702, 6102]]);
    // A guest's order: 7000 − 700 = 6300 (HST 819); the parts stay at zero.
    const { row } = await placeAt(items, { code: 'WELCOME10' });
    expect((await orderLines(row.order_id)).map((l) => [l.kind, l.amount_cents, l.list_amount_cents, l.discount_cents, l.discount_label, l.tax_cents])).toEqual([
      ['bundle', 6300, 7000, 700, 'WELCOME10', 819], ['part', 0, null, 0, null, 0],
    ]);
    // Its "Save $X" is still worked out from ordinary prices: 2 × 1500 = 3000 is less than 7000, nothing.
    expect(kit.savingCents).toBeNull();
  });
});

describe('a code on an order', () => {
  it('the order keeps the code, what came off and why; its charge and Stripe the amounts paid; the family\'s page, the emails and the CSV say so', async () => {
    const s = await shop();
    await connectCards();
    const code = await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const { res, row } = await placeAt([{ variantId: s.S, quantity: 2 }, { variantId: s.H, quantity: 1 }], { code: 'welcome10', method: 'card' });
    expect(res.status).toBe(201);
    expect(row).toMatchObject({
      discount_code_id: code.codeId, discount_code: 'WELCOME10', discount_cents: 560, subtotal_cents: 9540, tax_cents: 655, total_cents: 10195, staff_user_id: null,
    });
    expect((await orderLines(row.order_id)).map((l) => [l.unit_price_cents, l.amount_cents, l.list_amount_cents, l.discount_cents, l.discount_label, l.tax_cents])).toEqual([
      [2800, 5040, 5600, 560, 'WELCOME10', 655], [4500, 4500, null, 0, null, 0],
    ]);
    const c = await chargeOf(row.order_id);
    const lines = await chargeLines(row.order_id);
    expect([c.amount_cents, c.tax_cents, lines.map((l) => [l.amount_cents, l.tax_cents])]).toEqual([10195, 655, [[5040, 655], [4500, 0]]]);
    // The charge's amount is its lines plus the tax on top: 5040 + 4500 + 655.
    expect(lines.reduce((sum, l) => sum + l.amount_cents, 0) + 655).toBe(c.amount_cents);
    const stripe = mockClient.createCheckoutSession.mock.calls[0][1].line_items;
    expect(stripe.map((l) => [l.price_data.product_data.name, l.price_data.unit_amount, l.quantity])).toEqual([
      ['Polo shirt · S', 5040, 1], ['Hoodie', 4500, 1], ['HST (13%)', 655, 1],
    ]);
    expect(stripe.reduce((sum, l) => sum + l.price_data.unit_amount * l.quantity, 0)).toBe(10195);
    // The same lines through the ledger's own builder (what any later page would ask Stripe for).
    const built = charges.checkoutLines(c, (await pool().query('SELECT * FROM charge_lines WHERE charge_id = $1 ORDER BY sort_order', [c.charge_id])).rows);
    expect(built.reduce((sum, l) => sum + l.price_data.unit_amount * l.quantity, 0)).toBe(10195);

    const page = (await expectStatus(payLink(row.public_token), 200)).body.data;
    expect(page.order).toMatchObject({ discountCents: 560, discounts: [{ label: 'WELCOME10', cents: 560 }], staffOrder: false });
    expect(page.order.items.map((i) => [i.amountCents, i.listAmountCents, i.discountLabel])).toEqual([[5040, 5600, 'WELCOME10'], [4500, null, null]]);

    // Paid, it reaches the office.
    await payByCard(row);
    const d = await detail(row.order_id);
    expect([d.discountCode, d.discountCents, d.discounts, d.subtotalCents]).toEqual(['WELCOME10', 560, [{ label: 'WELCOME10', cents: 560 }], 9540]);

    const [header, ...rows] = csvRows((await expectStatus(admin('get', '/api/shop/orders.csv'), 200)).text);
    expect(header.slice(-5)).toEqual(['In bundle', 'List amount', 'Discount', 'Why', 'Code']);
    // Each line: Unit price (ordinary), Amount (paid) … then List amount, Discount, Why, Code.
    expect(rows.map((r) => [r[12], r[13], ...r.slice(-4)])).toEqual([
      ['$28.00', '$50.40', '$56.00', '$5.60', 'WELCOME10', 'WELCOME10'], ['$45.00', '$45.00', '$45.00', '', '', 'WELCOME10'],
    ]);
  });

  it('the buyer\'s email shows each line\'s ordinary price and why, and a Discounts row above the subtotal', async () => {
    const s = await shop();
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    await placeAt([{ variantId: s.S, quantity: 2 }], { code: 'WELCOME10' });
    const mail = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(mail.message.html).toContain('$50.40 <span style="color:#64748b;">(was $56.00, WELCOME10)</span>');
    expect(mail.message.html).toContain('WELCOME10: &minus;$5.60');
    expect(mail.message.html.indexOf('Discounts')).toBeLessThan(mail.message.html.indexOf('Subtotal'));
  });

  it('a code that can\'t be used when the order is placed refuses the order (CART_CHANGED, the fresh quote)', async () => {
    const s = await shop();
    const code = await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const items = [{ variantId: s.S, quantity: 1 }];
    const q = await priced(items, { code: 'WELCOME10' });
    await expectStatus(admin('patch', `/api/shop/discounts/${code.codeId}`).send({ active: false }), 200);
    const res = await order(orderBody({ items, expectedTotalCents: q.totalCents, code: 'WELCOME10' }));
    expect([res.status, res.body.code, res.body.data.quote.code]).toEqual([409, 'CART_CHANGED', {
      code: 'WELCOME10', applied: false, cents: 0, message: 'That code is no longer in use.',
    }]);
    // Sending a code the quote said can't be used is refused too, even at the total without it.
    const without = await order(orderBody({ items, expectedTotalCents: 2800 + 364, code: 'WELCOME10' }));
    expect([without.status, without.body.code]).toEqual([409, 'CART_CHANGED']);
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_orders')).rows[0].n).toBe(0);
  });

  it('two orders at once for the last use: one is placed, the other told it is used up', async () => {
    const s = await shop();
    const code = await newCode({ code: 'LAST', kind: 'percent', percent: 10, maxUses: 1 });
    const items = [{ variantId: s.SC, quantity: 1 }];
    // 1500 − 150 = 1350.
    const body = () => orderBody({ items, expectedTotalCents: 1350, code: 'LAST' });
    const all = await Promise.all([1, 2, 3].map(() => order(body())));
    expect(all.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    for (const r of all.filter((x) => x.status === 409)) {
      expect([r.body.code, r.body.data.quote.code.message]).toEqual(['CART_CHANGED', 'That code has been used up.']);
    }
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_orders WHERE discount_code_id = $1', [code.codeId])).rows[0].n).toBe(1);
  });

  it('the order waits for the code\'s lock: two at once, held apart, can\'t both take the last use', async () => {
    const s = await shop();
    const code = await newCode({ code: 'LAST', kind: 'percent', percent: 10, maxUses: 1 });
    const items = [{ variantId: s.SC, quantity: 1 }];
    const holder = await pool().connect();
    let all;
    try {
      await holder.query('BEGIN');
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`shop-code:${SCHOOL}:${code.codeId}`]);
      const pending = [1, 2].map(() => order(orderBody({ items, expectedTotalCents: 1350, code: 'LAST' })).then((r) => r));
      // Both orders are in their transactions, waiting on the code's lock.
      for (let i = 0; i < 100; i += 1) {
        const { rows: [{ n }] } = await pool().query("SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
        if (n >= 2) break;
        await new Promise((r) => { setTimeout(r, 50); });
      }
      const { rows: [{ waiting }] } = await pool().query("SELECT count(*)::int AS waiting FROM pg_locks WHERE locktype = 'advisory' AND NOT granted");
      expect(waiting).toBe(2);
      await holder.query('COMMIT');
      all = await Promise.all(pending);
    } finally {
      holder.release();
    }
    expect(all.map((r) => r.status).sort()).toEqual([201, 409]);
  });

  it('a cancelled order gives its use back', async () => {
    const s = await shop();
    const code = await newCode({ code: 'LAST', kind: 'percent', percent: 10, maxUses: 1 });
    const items = [{ variantId: s.SC, quantity: 1 }];
    const first = await placeAt(items, { code: 'LAST' });
    expect((await priced(items, { code: 'LAST' })).code.message).toBe('That code has been used up.');
    let listed = (await expectStatus(admin('get', '/api/shop/discounts'), 200)).body.data.codes[0];
    expect([listed.uses, listed.state]).toEqual([1, 'used_up']);
    await expectStatus(orderReq('post', first.row.order_id, '/cancel').send({ notify: false }), 200);
    listed = (await expectStatus(admin('get', '/api/shop/discounts'), 200)).body.data.codes[0];
    expect([listed.uses, listed.state, listed.canDelete]).toEqual([0, 'on', false]);
    expect((await placeAt(items, { code: 'LAST' })).res.status).toBe(201);
    void code;
  });

  it('a discounted card order refunds what was paid', async () => {
    const s = await shop();
    await connectCards();
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const { row } = await placeAt([{ variantId: s.S, quantity: 2 }], { code: 'WELCOME10', method: 'card' });
    const c = await payByCard(row);
    // 5040 + HST 655 = 5695.
    expect(c.amount_cents).toBe(5695);
    mockClient.createRefund.mockResolvedValueOnce({
      id: 're_1', amount: 5695, status: 'succeeded', charge: 'ch_1',
    });
    const refunded = await expectStatus(admin('post', `/api/payments/charges/${c.charge_id}/refund`).send({ restock: true }), 200);
    expect(mockClient.createRefund.mock.calls[0][1]).toMatchObject({ amount: 5695, paymentIntentId: 'pi_1' });
    expect(refunded.body.data.status).toBe('refunded');
    expect((await pool().query('SELECT status, cancel_reason FROM shop_orders WHERE order_id = $1', [row.order_id])).rows[0]).toEqual({ status: 'cancelled', cancel_reason: 'refunded' });
  });
});

// ─── Swaps of a discounted line ──────────────────────────────────────

describe('swapping a discounted line', () => {
  it('the same ordinary price, as before; a line with a staff price also needs the same staff price; what was paid stays', async () => {
    const s = await shop();
    const token = await teacher();
    const staffOrder = (await placeAt([{ variantId: s.S, quantity: 1 }], { token, buyer: { name: 'Tom Okafor', email: STAFF_EMAIL }, student: undefined })).row;
    const d = await detail(staffOrder.order_id);
    const opts = (await expectStatus(orderReq('get', staffOrder.order_id, `/swap-options/${d.lines[0].lineId}`), 200)).body.data.options;
    // M: the same $28.00 and the same staff $20.00. L: the same $28.00 but its own staff price $22.00.
    expect(opts.map((o) => [o.label, o.samePrice])).toEqual([['M', true], ['L', false]]);
    const toL = await orderReq('post', staffOrder.order_id, '/swap').send({ lineId: d.lines[0].lineId, variantId: s.L });
    expect([toL.status, toL.body.code, toL.body.message]).toEqual([409, 'DIFFERENT_PRICE', 'That size has a different price. Refund this one and place a new order.']);
    const toM = (await expectStatus(orderReq('post', staffOrder.order_id, '/swap').send({ lineId: d.lines[0].lineId, variantId: s.M }), 200)).body.data;
    expect(toM.lines[0]).toMatchObject({
      sizeLabel: 'M', unitPriceCents: 2800, amountCents: 2000, listAmountCents: 2800, discountCents: 800, discountLabel: 'Staff price',
    });
    expect((await chargeLines(staffOrder.order_id)).map((l) => [l.label, l.amount_cents])).toEqual([['Polo shirt · M', 2000]]);

    // A guest's line with a code: any size at the same ordinary price (L too); what came off stays.
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const guest = (await placeAt([{ variantId: s.S, quantity: 1 }], { code: 'WELCOME10' })).row;
    const g = await detail(guest.order_id);
    const gOpts = (await expectStatus(orderReq('get', guest.order_id, `/swap-options/${g.lines[0].lineId}`), 200)).body.data.options;
    expect(gOpts.map((o) => [o.label, o.samePrice])).toEqual([['M', true], ['L', true]]);
    const swapped = (await expectStatus(orderReq('post', guest.order_id, '/swap').send({ lineId: g.lines[0].lineId, variantId: s.L }), 200)).body.data;
    expect(swapped.lines[0]).toMatchObject({ sizeLabel: 'L', amountCents: 2520, listAmountCents: 2800, discountLabel: 'WELCOME10' });
    expect(swapped.totalCents).toBe(2520 + 328);
  });
});

// ─── The counter ─────────────────────────────────────────────────────

describe('the counter', () => {
  const counterQuote = async (body) => (await expectStatus(admin('post', '/api/shop/orders/quote').send(body), 200)).body.data;
  const counterOrder = (body) => admin('post', '/api/shop/orders').send({
    clientKey: crypto.randomUUID(), buyer: { name: 'Walk-in' }, handover: 'now', payment: { method: 'cash' }, ...body,
  });

  it('a code and "Staff price" for a staff member standing there; no free-hand discounts', async () => {
    const s = await shop();
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const items = [{ variantId: s.S, quantity: 2 }];
    // Staff 4000, then 10%: 3600 (HST 468); 4068.
    const q = await counterQuote({ items, code: 'welcome10', staffPrice: true });
    expect([offs(q), totals(q), q.code.applied]).toEqual([[[3600, 5600, 2000, 'Staff price + WELCOME10']], [5600, 2000, 3600, 468, 4068], true]);
    expect(totals(await counterQuote({ items }))).toEqual([5600, 0, 5600, 728, 6328]);
    const bad = await admin('post', '/api/shop/orders/quote').send({ items, staffPrice: 'yes' });
    expect([bad.status, bad.body.message]).toEqual([400, 'Say whether it is at the staff price.']);

    const res = await expectStatus(counterOrder({
      items, code: 'WELCOME10', staffPrice: true, expectedTotalCents: 4068,
    }), 201);
    expect(res.body.data).toMatchObject({
      totalCents: 4068, subtotalCents: 3600, discountCents: 2000, discountCode: 'WELCOME10', staffOrder: false, payment: 'paid', status: 'handed_over',
    });
    expect(res.body.data.discounts).toEqual([{ label: 'Staff price', cents: 1600 }, { label: 'WELCOME10', cents: 400 }]);
    // A free-hand amount isn't a thing: the counter only pays what the order comes to.
    expect(res.body.data.lines[0]).toMatchObject({ amountCents: 3600, listAmountCents: 5600, discountLabel: 'Staff price + WELCOME10' });
  });

  it('the sibling percent only when the order names more than one of a found family\'s children', async () => {
    const s = await shop({ open: { siblingPercent: 10 } });
    const kids = await seedFamily(['Aisha Khan', 'Bilal Khan']);
    const stranger = await addStudent('Omar Ali');
    const two = await counterQuote({ items: [{ variantId: s.S, quantity: 1, studentId: kids['Aisha Khan'] }, { variantId: s.S, quantity: 2, studentId: kids['Bilal Khan'] }] });
    // Bilal 5600 pays full; Aisha 2800 − 280 = 2520.
    expect(offs(two)).toEqual([[2520, 2800, 280, 'Sibling 10%'], [5600, null, 0, null]]);
    const strangers = await counterQuote({ items: [{ variantId: s.S, quantity: 1, studentId: kids['Aisha Khan'] }, { variantId: s.S, quantity: 2, studentId: stranger }] });
    expect(strangers.discountCents).toBe(0);
    expect((await counterQuote({ items: [{ variantId: s.S, quantity: 1, studentId: kids['Aisha Khan'] }] })).discountCents).toBe(0);
    const placed = await expectStatus(counterOrder({
      items: [{ variantId: s.S, quantity: 1, studentId: kids['Aisha Khan'] }, { variantId: s.S, quantity: 2, studentId: kids['Bilal Khan'] }],
      expectedTotalCents: two.totalCents,
    }), 201);
    expect(placed.body.data.discounts).toEqual([{ label: 'Sibling 10%', cents: 280 }]);
  });

  it('"once per family" needs the order to name a student', async () => {
    const s = await shop();
    await newCode({ code: 'ONCE', kind: 'percent', percent: 10, oncePerFamily: true });
    const kids = await seedFamily(['Aisha Khan']);
    expect((await counterQuote({ items: [{ variantId: s.SC, quantity: 1 }], code: 'ONCE' })).code.message).toBe('Sign in to use that code.');
    const items = [{ variantId: s.SC, quantity: 1, studentId: kids['Aisha Khan'] }];
    expect((await counterQuote({ items, code: 'ONCE' })).code.applied).toBe(true);
    await expectStatus(counterOrder({ items, code: 'ONCE', expectedTotalCents: 1350 }), 201);
    // Her parent online is the same family now.
    expect((await priced([{ variantId: s.SC, quantity: 1 }], { code: 'ONCE', token: parentToken() })).code.message).toBe('Your family has already used that code.');
  });
});

// ─── The office's Discount codes ─────────────────────────────────────

describe('the office\'s Discount codes', () => {
  it('makes one: its fields, uses, state, summary and products', async () => {
    const s = await shop();
    const made = await newCode({
      code: ' back-to-school ', kind: 'amount', amountCents: 500, productIds: [s.polo.productId, s.scarf.productId], minSubtotalCents: 5000, maxUses: 100,
      oncePerFamily: true, startsOn: torontoDay(0), endsOn: torontoDay(30), note: 'Flyer in the September newsletter',
    });
    expect(made).toEqual({
      codeId: expect.any(String),
      code: 'BACK-TO-SCHOOL',
      kind: 'amount',
      percent: null,
      amountCents: 500,
      productIds: [s.polo.productId, s.scarf.productId],
      startsOn: torontoDay(0),
      endsOn: torontoDay(30),
      minSubtotalCents: 5000,
      maxUses: 100,
      oncePerFamily: true,
      active: true,
      note: 'Flyer in the September newsletter',
      uses: 0,
      state: 'on',
      summary: '$5.00 off 2 products, on orders of $50.00 or more',
      products: [{ productId: s.polo.productId, name: 'Polo shirt' }, { productId: s.scarf.productId, name: 'Scarf' }],
      canDelete: true,
      createdAt: expect.any(String),
    });
    const simple = await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    expect([simple.summary, simple.productIds, simple.oncePerFamily, simple.note, simple.maxUses]).toEqual(['10% off everything', [], false, null, null]);
    // Newest first.
    const { codes } = (await expectStatus(admin('get', '/api/shop/discounts'), 200)).body.data;
    expect(codes.map((c) => c.code)).toEqual(['WELCOME10', 'BACK-TO-SCHOOL']);
  });

  it('refuses a code twice (any case) and each mistake in its own words', async () => {
    await shop();
    await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const post = async (body) => {
      const res = await admin('post', '/api/shop/discounts').send(body);
      return [res.status, res.body.code, res.body.message];
    };
    expect(await post({ code: 'welcome10', kind: 'amount', amountCents: 500 })).toEqual([409, 'CODE_EXISTS', 'You already have a code called WELCOME10.']);
    expect(await post({ code: 'ok', kind: 'percent', percent: 5 })).toEqual([400, undefined, 'Make the code 3 to 20 letters, numbers or hyphens.']);
    expect(await post({ code: 'SPRING', kind: 'percent' })).toEqual([400, undefined, 'Choose a percent from 1 to 100.']);
    expect(await post({ code: 'SPRING', kind: 'amount', amountCents: 25 })).toEqual([400, undefined, 'Enter an amount from $0.50 to $10,000.00.']);
    expect(await post({ code: 'SPRING' })).toEqual([400, undefined, 'Choose a percent off or an amount off.']);
    expect(await post({ code: 'SPRING', kind: 'percent', percent: 5, productIds: [crypto.randomUUID()] }))
      .toEqual([400, undefined, "One of those products isn't in your shop. Reload the page and try again."]);
    expect(await post({
      code: 'SPRING', kind: 'percent', percent: 5, startsOn: torontoDay(5), endsOn: torontoDay(1),
    })).toEqual([400, undefined, 'The last day is before the first day.']);
  });

  it('changes one: turned off, not started, ended, used up; renamed (not onto another\'s); another school\'s is not found', async () => {
    const s = await shop();
    const code = await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    await newCode({ code: 'SPRING', kind: 'percent', percent: 5 });
    const patch = (body, who = admin) => who('patch', `/api/shop/discounts/${code.codeId}`).send(body);
    expect((await expectStatus(patch({ active: false }), 200)).body.data.state).toBe('off');
    expect((await expectStatus(patch({ active: true, startsOn: torontoDay(2) }), 200)).body.data.state).toBe('not_started');
    expect((await expectStatus(patch({ startsOn: null, endsOn: torontoDay(-1) }), 200)).body.data.state).toBe('ended');
    await expectStatus(patch({ endsOn: null, maxUses: 1 }), 200);
    await placeAt([{ variantId: s.SC, quantity: 1 }], { code: 'WELCOME10' });
    expect((await expectStatus(admin('get', '/api/shop/discounts'), 200)).body.data.codes.find((c) => c.codeId === code.codeId))
      .toMatchObject({ uses: 1, state: 'used_up', canDelete: false });
    // An amount instead: the percent goes.
    const amount = (await expectStatus(patch({ kind: 'amount', amountCents: 300, maxUses: null }), 200)).body.data;
    expect([amount.kind, amount.percent, amount.amountCents, amount.summary, amount.state]).toEqual(['amount', null, 300, '$3.00 off everything', 'on']);
    const taken = await patch({ code: 'spring' });
    expect([taken.status, taken.body.code, taken.body.message]).toEqual([409, 'CODE_EXISTS', 'You already have a code called SPRING.']);
    expect((await expectStatus(patch({ code: 'WELCOME-BACK' }), 200)).body.data.code).toBe('WELCOME-BACK');
    // The order keeps the code as it was.
    expect((await pool().query('SELECT discount_code FROM shop_orders')).rows).toEqual([{ discount_code: 'WELCOME10' }]);

    await seedOtherSchool();
    const theirs = await patch({ active: false }, as(OTHER_ADMIN));
    expect([theirs.status, theirs.body.message]).toEqual([404, "That code wasn't found."]);
    expect((await expectStatus(as(OTHER_ADMIN)('get', '/api/shop/discounts'), 200)).body.data.codes).toEqual([]);
    expect((await admin('patch', '/api/shop/discounts/not-a-code').send({ active: false })).status).toBe(404);
  });

  it('deletes one never used; one that was used can only be turned off; the orders that used it', async () => {
    const s = await shop();
    const unused = await newCode({ code: 'SPRING', kind: 'percent', percent: 5 });
    expect((await expectStatus(admin('delete', `/api/shop/discounts/${unused.codeId}`), 200)).body.data).toEqual({ deleted: true });
    const used = await newCode({ code: 'WELCOME10', kind: 'percent', percent: 10 });
    const { row } = await placeAt([{ variantId: s.SC, quantity: 1 }], { code: 'WELCOME10', buyer: { name: 'Dana Guest', email: 'dana@example.com' } });
    const refused = await admin('delete', `/api/shop/discounts/${used.codeId}`);
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([409, 'USED', 'This code has been used, so it can only be turned off.']);
    const listed = (await expectStatus(admin('get', `/api/shop/discounts/${used.codeId}/orders`), 200)).body.data;
    expect(listed).toEqual({
      orders: [{
        orderId: row.order_id, orderNumber: row.order_number, placedAt: expect.any(String), buyerName: 'Dana Guest', discountCents: 150, status: 'new',
      }],
    });
  });

  it('needs the shop permission', async () => {
    await shop();
    await giveRole({ ...TEACHER }, ['forms']);
    expect((await as(TEACHER)('get', '/api/shop/discounts')).status).toBe(403);
    expect((await as(TEACHER)('post', '/api/shop/discounts').send({ code: 'NOPE', kind: 'percent', percent: 5 })).status).toBe(403);
  });
});
