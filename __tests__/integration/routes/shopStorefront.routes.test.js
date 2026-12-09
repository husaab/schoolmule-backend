// The School Shop's storefront against the real schema (slice 2): the
// public shop for a guest, a signed-in parent and the school's own staff
// (a preview of a closed shop), quotes with each problem, opening and
// closing the shop, the shop's link, and the reserved form link name.
// Orders, payments and their emails are shopOrders.routes.test.js. Stripe is
// a fake client: a school can take cards when its payment_accounts row is
// active.
const mockClient = { mode: 'test', livemode: false };
jest.mock('../../../services/payments/stripeClient', () => {
  const actual = jest.requireActual('../../../services/payments/stripeClient');
  return { ...actual, clientFromEnv: jest.fn(() => mockClient) };
});

const {
  SCHOOL, OTHER_SCHOOL, TEACHER, OTHER_ADMIN, pool, admin, expectStatus, seedOtherSchool, giveRole, addRate,
  newProduct, patchProduct, torontoDay,
} = require('../../helpers/shopFixtures');
const {
  shopGet, quote, publicReq, parentToken, staffToken, sign, seedSchool, connectCards, openShop, seedFamily, productWithSizes,
  simpleProduct, addPhoto,
} = require('../../helpers/storefrontFixtures');

const putSettings = (body) => admin('put', '/api/shop/settings').send(body);
const shopData = async (token) => (await expectStatus(shopGet(token), 200)).body.data;

beforeEach(async () => {
  await seedSchool();
});

describe('the public shop', () => {
  it('404s for a school that does not exist', async () => {
    const res = await shopGet(null, 'nowhere');
    expect(res.status).toBe(404);
    expect(res.body).toEqual({ status: 'failed', message: 'School not found' });
  });

  it('closed: its name and closed message, no products', async () => {
    await simpleProduct('Spirit scarf');
    await expectStatus(putSettings({ name: 'Falcons Shop', closedMessage: 'Back in September.' }), 200);
    const shop = await shopData();
    expect(shop).toMatchObject({
      open: false, preview: false, schoolName: 'Al Haadi Academy', schoolSlug: 'maple', name: 'Falcons Shop',
      closedMessage: 'Back in September.', canTakeOrders: false, products: [], categories: [],
    });
  });

  it('shows only products on sale and their visible sizes, never a stock number above 3', async () => {
    await connectCards();
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const { rows: [cat] } = await pool().query(`INSERT INTO shop_categories (school, name, sort_order) VALUES ($1, 'Uniforms', 0) RETURNING category_id`, [SCHOOL]);
    await pool().query(`INSERT INTO shop_categories (school, name, sort_order) VALUES ($1, 'Empty', 1)`, [SCHOOL]);
    const polo = await productWithSizes('Polo shirt, navy', [
      { label: 'Youth S', stockQty: 10 },
      { label: 'Youth M', stockQty: 2, priceCents: 3000 },
      { label: 'Youth L', stockQty: 0 },
      { label: 'Adult XL', hidden: true },
    ], { categoryId: cat.category_id, taxRateId: hst, availabilityNote: 'Ships in September' });
    const photo = await addPhoto(polo.product.productId, 'A navy polo');
    await newProduct('Draft only');
    const gone = await simpleProduct('Old hoodie');
    await expectStatus(admin('post', `/api/shop/products/${gone.product.productId}/status`).send({ status: 'archived' }), 200);
    const scarf = await simpleProduct('Scarf', { stockQty: 0 });
    await openShop();

    const shop = await shopData();
    expect(shop).toMatchObject({
      open: true, preview: false, canTakeOrders: true, whoCanOrder: 'anyone', taxMode: 'added',
      viewer: { signedIn: false, name: null, email: null, children: [], ordersPath: null },
      fulfilment: { pickup: true, sendHome: true, pickupNote: null },
      paying: { card: true, office: true, holdDays: 7, testMode: true },
      categories: [{ categoryId: cat.category_id, name: 'Uniforms' }],
    });
    expect(shop.products.map((p) => p.name)).toEqual(['Polo shirt, navy', 'Scarf']);
    const p = shop.products[0];
    expect(p).toMatchObject({
      productId: polo.product.productId, hasSizes: true, categoryId: cat.category_id, maxPerOrder: 10, orderBy: null,
      availabilityNote: 'Ships in September', tax: { name: 'HST', rateMilli: 13000 }, blocked: null,
      priceRange: { minCents: 2800, maxCents: 3000 },
    });
    expect(p.images).toEqual([{
      url: expect.stringContaining(`${photo.imageId}.webp`), thumbUrl: expect.stringContaining(photo.thumbPath), alt: 'A navy polo', optionIndex: null, optionValue: null,
    }]);
    expect(p.variants).toEqual([
      { variantId: polo.size['Youth S'], label: 'Youth S', priceCents: 2800, stock: 'in', left: null, maxQuantity: 10, optionValues: ['Youth S'] },
      { variantId: polo.size['Youth M'], label: 'Youth M', priceCents: 3000, stock: 'low', left: 2, maxQuantity: 2, optionValues: ['Youth M'] },
      { variantId: polo.size['Youth L'], label: 'Youth L', priceCents: 2800, stock: 'out', left: null, maxQuantity: 0, optionValues: ['Youth L'] },
    ]);
    // The hidden size's value isn't offered (slice 6); nobody's limited.
    expect([p.options, p.grades, p.limitLine]).toEqual([[{ name: 'Size', values: ['Youth S', 'Youth M', 'Youth L'] }], [], null]);
    expect(shop.products[1]).toMatchObject({
      hasSizes: false, blocked: 'sold_out', variants: [{ variantId: scarf.variantId, label: 'One size', stock: 'out', left: null, maxQuantity: 0 }],
    });
    // Nothing the office keeps to itself: no stock counts, no rate ids, no sale problems.
    expect(JSON.stringify(shop)).not.toMatch(/stockQty|taxRateId|saleProblems|"10 left"/);
  });

  it('says why a product can’t be ordered: ordering closed, sold out, or sign in', async () => {
    await simpleProduct('Yearbook', { orderBy: torontoDay(-1) });
    await simpleProduct('Gala ticket', { whoCanOrder: 'families' });
    await simpleProduct('Sticker');
    await openShop();
    const shop = await shopData();
    expect(shop.products.map((p) => [p.name, p.blocked])).toEqual([['Yearbook', 'closed'], ['Gala ticket', 'sign_in'], ['Sticker', null]]);
    expect(shop.products[0].orderBy).toBe(torontoDay(-1));
  });

  it('a families-only shop: a guest sees every product, with sign in', async () => {
    await simpleProduct('Sticker');
    await openShop({ whoCanOrder: 'families' });
    const shop = await shopData();
    expect(shop.whoCanOrder).toBe('families');
    expect(shop.products.map((p) => p.blocked)).toEqual(['sign_in']);
  });

  it('a signed-in parent with a child here sees who they are; others are guests', async () => {
    const kids = await seedFamily(['Aisha Khan', 'Bilal Khan']);
    await simpleProduct('Gala ticket', { whoCanOrder: 'families' });
    await openShop({ whoCanOrder: 'families' });

    let shop = await shopData(parentToken());
    expect(shop.viewer).toEqual({
      signedIn: true, name: 'Sara Khan', email: 'sara.khan@example.com',
      children: [{ studentId: kids['Aisha Khan'], name: 'Aisha Khan', grade: '5' }, { studentId: kids['Bilal Khan'], name: 'Bilal Khan', grade: '5' }],
      ordersPath: '/parent/shop',
      // Slice 8: not signed in with a staff account.
      staff: false,
      canSwitchToParent: false,
    });
    expect(shop.products[0].blocked).toBeNull();

    // A preview token and a parent with no child at this school are guests.
    for (const token of [parentToken({ impersonator: 'someone' }), staffToken({ impersonator: 'someone' }), sign({ userId: '660e8400-e29b-41d4-a716-446655440399', role: 'PARENT', school: OTHER_SCHOOL })]) {
      shop = await shopData(token);
      expect([shop.viewer.signedIn, shop.viewer.staff]).toEqual([false, false]);
      expect(shop.products[0].blocked).toBe('sign_in');
    }
    // Slice 8: the school's own staff order as themselves, but not what is for families only.
    shop = await shopData(staffToken());
    expect([shop.viewer.signedIn, shop.viewer.staff, shop.products[0].blocked]).toEqual([false, true, 'families']);
  });

  it('says it can’t take orders when Stripe pauses the school and paying at the office is off', async () => {
    await connectCards();
    await simpleProduct('Sticker');
    await expectStatus(putSettings({ allowOffline: false }), 200);
    await openShop();
    expect(await shopData()).toMatchObject({ open: true, canTakeOrders: true, paying: { card: true, office: false } });
    await pool().query(`UPDATE payment_accounts SET status = 'restricted'`);
    expect(await shopData()).toMatchObject({ open: true, canTakeOrders: false, paying: { card: false, office: false } });
  });
});

describe('the staff preview of a closed shop', () => {
  beforeEach(async () => {
    await simpleProduct('Sticker');
  });

  it('shows the products on sale to the school’s staff with shop, and nothing can be ordered', async () => {
    const shop = await shopData(staffToken());
    expect(shop).toMatchObject({ open: false, preview: true, canTakeOrders: false });
    expect(shop.products.map((p) => p.name)).toEqual(['Sticker']);

    // A custom role with shop, too.
    const clerk = { userId: '550e8400-e29b-41d4-a716-446655440311', email: 'clerk@example.com', role: 'TEACHER' };
    await giveRole(clerk, ['shop']);
    expect((await shopData(staffToken({ ...clerk }))).preview).toBe(true);
  });

  it('shows nothing to staff without shop, another school’s staff, a preview token or an unverified one', async () => {
    await seedOtherSchool();
    await pool().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, 'T', '!', 'T', 'U', $3, 'TEACHER', true, true), ($4, $5, 'O', '!', 'O', 'A', $6, 'ADMIN', true, true)`,
      [TEACHER.userId, TEACHER.email, SCHOOL, OTHER_ADMIN.userId, OTHER_ADMIN.email, OTHER_SCHOOL],
    );
    const tokens = [
      staffToken({ userId: TEACHER.userId, email: TEACHER.email, role: 'TEACHER' }),
      staffToken({ userId: OTHER_ADMIN.userId, email: OTHER_ADMIN.email, school: OTHER_SCHOOL }),
      staffToken({ impersonator: 'someone' }),
      staffToken({ isVerifiedSchool: false }),
      parentToken(),
    ];
    for (const token of tokens) {
      const shop = await shopData(token);
      expect([shop.preview, shop.products]).toEqual([false, []]);
    }
  });

  it('quotes work in a preview; a guest’s quote of a closed shop is refused', async () => {
    const { variantId } = await simpleProduct('Cap', { priceCents: 1200 });
    const res = await expectStatus(quote([{ variantId, quantity: 2 }], staffToken()), 200);
    expect(res.body.data).toMatchObject({ totalCents: 2400, canOrder: true });
    const guest = await quote([{ variantId, quantity: 2 }]);
    expect(guest.status).toBe(403);
    expect(guest.body).toEqual({ status: 'failed', code: 'SHOP_CLOSED', message: "The shop isn't taking orders right now." });
  });

  it('an open shop seen by staff is just the open shop', async () => {
    await openShop();
    expect((await shopData(staffToken())).preview).toBe(false);
  });
});

describe('quotes', () => {
  it('prices from the catalogue, merges the same size, and names each problem', async () => {
    const polo = await productWithSizes('Polo', [
      { label: 'S', stockQty: 2 }, { label: 'M', stockQty: 0 }, { label: 'L' }, { label: 'XL', hidden: true },
    ], { maxPerOrder: 3 });
    const yearbook = await simpleProduct('Yearbook', { orderBy: torontoDay(-1) });
    const gala = await simpleProduct('Gala ticket', { whoCanOrder: 'families' });
    const draft = await newProduct('Draft');
    await openShop();

    const res = await expectStatus(quote([
      { variantId: polo.size.L, quantity: 1 },
      { variantId: polo.size.S, quantity: 2 },
      { variantId: polo.size.S, quantity: 1 }, // merged: 3 asked, 2 left
      { variantId: polo.size.M, quantity: 1 },
      { variantId: polo.size.XL, quantity: 1 }, // hidden
      { variantId: draft.variants[0].variantId, quantity: 1 },
      { variantId: 'not-a-size', quantity: 1 },
      { variantId: yearbook.variantId, quantity: 1 },
      { variantId: gala.variantId, quantity: 1 },
    ]), 200);
    const { lines } = res.body.data;
    expect(lines.map((l) => [l.name, l.quantity, l.problem && l.problem.code])).toEqual([
      ['Polo', 1, null], ['Polo', 3, 'LIMITED'], ['Polo', 1, 'SOLD_OUT'], ['This item', 1, 'GONE'], ['This item', 1, 'GONE'],
      ['This item', 1, 'GONE'], ['Yearbook', 1, 'CLOSED'], ['Gala ticket', 1, 'SIGN_IN'],
    ]);
    expect(lines[0]).toEqual({
      variantId: polo.size.L, productId: polo.product.productId, name: 'Polo', sizeLabel: 'L', thumbUrl: null,
      unitPriceCents: 2800, quantity: 1, amountCents: 2800, maxQuantity: 3, studentId: null, studentName: null, problem: null, kind: 'item',
      listAmountCents: null, discountCents: 0, discountLabel: null,
    });
    expect(lines[1].problem).toEqual({ code: 'LIMITED', message: 'Only 2 left.', availableQuantity: 2 });
    expect(lines[2].problem).toEqual({ code: 'SOLD_OUT', message: 'Sold out.' });
    expect(lines[3]).toMatchObject({ productId: null, sizeLabel: null, problem: { code: 'GONE', message: 'This item is no longer in the shop.' } });
    expect(lines[6].problem).toEqual({ code: 'CLOSED', message: 'Ordering has closed for this.' });
    expect(lines[7].problem).toEqual({ code: 'SIGN_IN', message: 'Sign in to order this.' });
    // Totals count only the lines without a problem.
    expect(res.body.data).toMatchObject({ subtotalCents: 2800, taxCents: 0, taxSummary: [], totalCents: 2800, canOrder: false });

    const limit = await expectStatus(quote([{ variantId: polo.size.L, quantity: 5 }]), 200);
    expect(limit.body.data.lines[0].problem).toEqual({ code: 'LIMITED', message: 'You can order up to 3 of these.', availableQuantity: 3 });
    const fine = await expectStatus(quote([{ variantId: polo.size.L, quantity: 3 }]), 200);
    expect(fine.body.data).toMatchObject({ totalCents: 8400, canOrder: true });
    const empty = await expectStatus(quote([]), 200);
    expect(empty.body.data).toEqual({
      lines: [], subtotalCents: 0, taxCents: 0, taxSummary: [], totalCents: 0, canOrder: false, listSubtotalCents: 0, discountCents: 0, discounts: [], code: null,
    });
  });

  it('a large stock count that limits the quantity is said as a limit, never as a number left above 3', async () => {
    const { variantId } = await simpleProduct('Pencil', { stockQty: 5 });
    await openShop();
    const res = await expectStatus(quote([{ variantId, quantity: 7 }]), 200);
    expect(res.body.data.lines[0].problem).toEqual({ code: 'LIMITED', message: 'You can order up to 5 of these.', availableQuantity: 5 });
  });

  it('a signed-in parent can order a families-only product', async () => {
    await seedFamily();
    const { variantId } = await simpleProduct('Gala ticket', { whoCanOrder: 'families' });
    await openShop();
    const res = await expectStatus(quote([{ variantId, quantity: 1 }], parentToken()), 200);
    expect(res.body.data.canOrder).toBe(true);
  });

  it('taxes each line: added on top, or included in the price', async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const polo = await simpleProduct('Polo', { priceCents: 2800, taxRateId: hst });
    const cap = await simpleProduct('Cap', { priceCents: 1999, taxRateId: hst });
    const pin = await simpleProduct('Pin', { priceCents: 500 });
    await openShop();
    const items = [{ variantId: polo.variantId, quantity: 2 }, { variantId: cap.variantId, quantity: 1 }, { variantId: pin.variantId, quantity: 1 }];
    let res = await expectStatus(quote(items), 200);
    // 5600 × 13% = 728; 1999 × 13% = 259.87 → 260.
    expect(res.body.data).toMatchObject({
      subtotalCents: 8099, taxCents: 988, totalCents: 9087, taxSummary: [{ name: 'HST', rateMilli: 13000, cents: 988, included: false }],
    });
    await expectStatus(putSettings({ taxMode: 'included' }), 200);
    res = await expectStatus(quote(items), 200);
    // 5600 − round(5600 / 1.13) = 644; 1999 − round(1999 / 1.13) = 230.
    expect(res.body.data).toMatchObject({
      subtotalCents: 8099, taxCents: 874, totalCents: 8099, taxSummary: [{ name: 'HST', rateMilli: 13000, cents: 874, included: true }],
    });
  });

  it('refuses more than 20 different sizes, and a cart that is not a list', async () => {
    const sizes = Array.from({ length: 21 }, (_, i) => ({ label: `Size ${i + 1}` }));
    const many = await productWithSizes('Socks', sizes);
    await openShop();
    let res = await quote(Object.values(many.size).map((variantId) => ({ variantId, quantity: 1 })));
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('An order can have up to 20 different items. Remove some and try again.');
    res = await quote('nope');
    expect(res.status).toBe(400);
  });
});

describe('opening and closing the shop', () => {
  it('can’t open without a product on sale or a way to be paid (CANT_OPEN, every problem in order)', async () => {
    await expectStatus(putSettings({ allowOffline: false }), 200);
    let res = await putSettings({ isOpen: true });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'failed', code: 'CANT_OPEN', message: 'Put at least one product on sale first.',
      data: { problems: ['Put at least one product on sale first.', 'Your shop needs a way to be paid: connect Stripe, or allow paying at the office.'] },
    });
    await connectCards();
    await simpleProduct('Sticker');
    res = await expectStatus(putSettings({ isOpen: true, closedMessage: 'Closed for the summer.' }), 200);
    expect(res.body.data).toMatchObject({ isOpen: true, closedMessage: 'Closed for the summer.', productsOnSale: 1, shopPath: '/maple/shop' });
    res = await expectStatus(putSettings({ isOpen: false }), 200);
    expect(res.body.data.isOpen).toBe(false);
  });

  it('a shop that can be paid only at the office opens', async () => {
    await simpleProduct('Sticker');
    const res = await expectStatus(putSettings({ isOpen: true }), 200);
    expect(res.body.data).toMatchObject({ isOpen: true, canTakeCards: false, allowOffline: true });
  });

  it('won’t turn off paying at the office while open without cards (NO_WAY_TO_PAY)', async () => {
    await simpleProduct('Sticker');
    await openShop();
    const res = await putSettings({ allowOffline: false });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({
      status: 'failed', code: 'NO_WAY_TO_PAY', message: 'While the shop is open it needs a way to be paid. Connect Stripe first, or close the shop.',
    });
    // Closed, or with cards, it can.
    await connectCards();
    await expectStatus(putSettings({ allowOffline: false }), 200);
  });

  it('refuses an isOpen that is not true or false', async () => {
    const res = await putSettings({ isOpen: 'yes' });
    expect(res.status).toBe(400);
  });

  it('gives the shop’s link and whether it is open on settings, products and the summary', async () => {
    await simpleProduct('Sticker');
    let settings = (await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data;
    expect(settings).toMatchObject({ shopPath: '/maple/shop', productsOnSale: 1, isOpen: false });
    await openShop();
    const products = (await expectStatus(admin('get', '/api/shop/products'), 200)).body.data;
    expect(products.shop).toEqual({ path: '/maple/shop', open: true });
    const summary = (await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data;
    expect(summary.shop).toEqual({ path: '/maple/shop', open: true });
    settings = (await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data;
    expect(settings.isOpen).toBe(true);
  });
});

describe('forms and the shop’s link name', () => {
  it('a form can’t take the link name shop: a new one gets another, a rename is refused', async () => {
    const created = await expectStatus(admin('post', '/api/registration/forms').send({ title: 'Shop' }), 201);
    expect(created.body.data.slug).toMatch(/^shop-\d+$/);
    const res = await admin('put', `/api/registration/forms/${created.body.data.formId}`).send({ title: 'Shop', slug: 'Shop' });
    expect(res.status).toBe(409);
    expect(res.body.message).toBe('That link name is used by the school shop. Choose another.');
    await expectStatus(admin('put', `/api/registration/forms/${created.body.data.formId}`).send({ title: 'Shop', slug: 'shop-orders' }), 200);
  });
});

describe('another school', () => {
  it('its shop and its products are its own', async () => {
    await seedOtherSchool();
    await pool().query(`UPDATE schools SET slug = 'playground' WHERE school_code = $1`, [OTHER_SCHOOL]);
    const { variantId } = await simpleProduct('Sticker');
    await openShop();
    const theirs = (await expectStatus(shopGet(null, 'playground'), 200)).body.data;
    expect(theirs).toMatchObject({ open: false, schoolName: 'Playground School', products: [] });
    const theirQuote = (items) => publicReq('post', '/api/shop/public/playground/quote').send({ items });
    expect((await theirQuote([{ variantId, quantity: 1 }])).status).toBe(403); // their shop is closed
    await pool().query('INSERT INTO shop_settings (school, is_open, allow_offline) VALUES ($1, true, true)', [OTHER_SCHOOL]);
    // Our size is unknown to their shop.
    const res = await expectStatus(theirQuote([{ variantId, quantity: 1 }]), 200);
    expect(res.body.data.lines[0].problem.code).toBe('GONE');
    expect((await shopData()).products.map((p) => p.name)).toEqual(['Sticker']);
  });
});
