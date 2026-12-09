// The School Shop's catalogue against the real schema (slice 1): who may use
// it, the shop settings, categories and products (edits, sale problems,
// status moves, duplicate, delete, order, the list). Sizes, photos, stock and
// school isolation have their own suites. Stripe is a fake client: a school
// can take cards when its payment_accounts row is active.
const mockClient = { mode: 'test', livemode: false };
jest.mock('../../../services/payments/stripeClient', () => {
  const actual = jest.requireActual('../../../services/payments/stripeClient');
  return { ...actual, clientFromEnv: jest.fn(() => mockClient) };
});

const {
  SCHOOL, OTHER_SCHOOL, TEACHER, pool, as, admin, expectStatus, seedOtherSchool, giveRole, addRate, connectStripe,
  newProduct, patchProduct, productOnSale, saveSizes, torontoDay,
} = require('../../helpers/shopFixtures');

const PAYMENT_PROBLEM = 'Your shop needs a way to be paid: connect Stripe, or allow paying at the office in Shop settings.';
const BAD_PRICE = 'Enter a price between $0.50 and $10,000.00.';
const NO_RATE = 'Choose a tax rate from your school’s list';

const settings = async () => (await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data;
const putSettings = (body) => admin('put', '/api/shop/settings').send(body);
const product = async (id) => (await expectStatus(admin('get', `/api/shop/products/${id}`), 200)).body.data;
const setStatus = (id, status) => admin('post', `/api/shop/products/${id}/status`).send({ status });
const list = async (query = '') => (await expectStatus(admin('get', `/api/shop/products${query}`), 200)).body.data;

describe('who may use the shop', () => {
  const ROUTES = [
    ['get', '/api/shop/settings'], ['put', '/api/shop/settings'],
    ['get', '/api/shop/categories'], ['post', '/api/shop/categories'], ['put', '/api/shop/categories/order'],
    ['get', '/api/shop/products'], ['post', '/api/shop/products'], ['put', '/api/shop/products/order'],
    ['get', '/api/shop/stock'], ['post', '/api/shop/stock/adjust'], ['get', '/api/shop/summary'],
  ];

  it('refuses a built-in teacher everywhere (403), and changes nothing', async () => {
    for (const [method, url] of ROUTES) {
      const res = await as(TEACHER)(method, url).send({ name: 'Hoodie', holdDays: 3 });
      expect([method, url, res.status, res.body.code]).toEqual([method, url, 403, 'PERMISSION_DENIED']);
    }
    const product = await newProduct('Hoodie');
    for (const [method, url] of [['get', ''], ['patch', ''], ['delete', ''], ['put', '/variants'], ['post', '/status'], ['post', '/duplicate']]) {
      const res = await as(TEACHER)(method, `/api/shop/products/${product.productId}${url}`).send({ name: 'Mine', status: 'archived' });
      expect(res.status).toBe(403);
    }
    expect((await pool().query('SELECT name, status FROM shop_products')).rows).toEqual([{ name: 'Hoodie', status: 'draft' }]);
    expect((await pool().query('SELECT 1 FROM shop_settings')).rowCount).toBe(0);
  });

  it('refuses a custom role without shop, even one with finance', async () => {
    await giveRole(TEACHER, ['finance', 'forms']);
    expect((await as(TEACHER)('get', '/api/shop/products')).status).toBe(403);
    expect((await as(TEACHER)('post', '/api/shop/products').send({ name: 'Hoodie' })).status).toBe(403);
  });

  it('lets a custom role with shop in, and a full admin', async () => {
    await giveRole(TEACHER, ['shop']);
    const made = await expectStatus(as(TEACHER)('post', '/api/shop/products').send({ name: 'Hoodie' }), 201);
    expect(made.body.data.name).toBe('Hoodie');
    await expectStatus(as(TEACHER)('get', '/api/shop/settings'), 200);
    await expectStatus(as(TEACHER)('get', '/api/shop/stock'), 200);
    const { rows: [row] } = await pool().query('SELECT created_by FROM shop_products');
    expect(row.created_by).toBe(TEACHER.userId);

    await expectStatus(admin('get', '/api/shop/products'), 200);
    await expectStatus(admin('get', '/api/shop/summary'), 200);
  });

  it('refuses a restricted admin whose role lacks shop', async () => {
    const office = { userId: '550e8400-e29b-41d4-a716-446655440077', email: 'office@test.com', role: 'ADMIN', username: 'Office Admin' };
    await giveRole(office, ['forms'], 'ADMIN');
    expect((await as(office)('get', '/api/shop/products')).status).toBe(403);
  });
});

describe('shop settings', () => {
  it('answers with the defaults before the first save, without writing a row', async () => {
    expect(await settings()).toEqual({
      isOpen: false,
      name: null,
      displayName: 'Al Haadi Academy Shop',
      intro: null,
      closedMessage: null,
      whoCanOrder: 'anyone',
      offerPickup: true,
      offerSendHome: true,
      pickupNote: null,
      allowOffline: true,
      holdDays: 7,
      notifyMode: 'each',
      notifyExtraEmails: [],
      taxMode: 'added',
      bannerUrl: null,
      bannerSmallUrl: null,
      lowStockAlerts: true,
      lowStockAt: 3,
      // Slice 8: no sibling price until the office sets one.
      siblingPercent: null,
      canTakeCards: false,
      taxRates: [],
      // The school has no link name in this suite, so its shop has no page yet.
      shopPath: null,
      productsOnSale: 0,
      grades: ['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8'],
    });
    expect((await pool().query('SELECT 1 FROM shop_settings')).rowCount).toBe(0);
  });

  // Opening and closing (isOpen) is shopStorefront.routes.test.js.
  it('saves the fields sent, keeps the rest and strips HTML', async () => {
    let res = await expectStatus(putSettings({
      name: '  <b>Falcons</b> Spirit Shop ', intro: '<p>Welcome!</p>', closedMessage: '', pickupNote: 'Front office, 8 to 4',
      whoCanOrder: 'families', offerPickup: true, offerSendHome: false, allowOffline: false, holdDays: 14,
      notifyMode: 'daily', notifyExtraEmails: ['Bursar@Example.com'], taxMode: 'included',
    }), 200);
    expect(res.body.data).toMatchObject({
      isOpen: false, name: 'Falcons Spirit Shop', displayName: 'Falcons Spirit Shop', intro: 'Welcome!', closedMessage: null,
      pickupNote: 'Front office, 8 to 4', whoCanOrder: 'families', offerPickup: true, offerSendHome: false, allowOffline: false,
      holdDays: 14, notifyMode: 'daily', notifyExtraEmails: ['bursar@example.com'], taxMode: 'included',
    });

    res = await expectStatus(putSettings({ holdDays: 3, name: '' }), 200);
    expect(res.body.data).toMatchObject({ holdDays: 3, name: null, displayName: 'Al Haadi Academy Shop', intro: 'Welcome!', taxMode: 'included', offerSendHome: false });
    const { rows: [row] } = await pool().query('SELECT is_open, updated_by, next_order_number FROM shop_settings WHERE school = $1', [SCHOOL]);
    expect(row).toEqual({ is_open: false, updated_by: '550e8400-e29b-41d4-a716-446655440000', next_order_number: 1001 });
    expect(await settings()).toEqual(res.body.data);
  });

  it('lower-cases and dedupes the extra addresses, and names a bad one', async () => {
    let res = await expectStatus(putSettings({ notifyExtraEmails: [' A@Example.com', 'a@example.com', '', 'b@example.com'] }), 200);
    expect(res.body.data.notifyExtraEmails).toEqual(['a@example.com', 'b@example.com']);

    res = await putSettings({ notifyExtraEmails: ['c@example.com', 'not-an-email'] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe("not-an-email isn't an email address.");

    const eleven = Array.from({ length: 11 }, (_, i) => `office${i}@example.com`);
    res = await putSettings({ notifyExtraEmails: eleven });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('Add up to 10 extra addresses.');
    // Ten different ones (an eleventh that repeats one is fine).
    res = await expectStatus(putSettings({ notifyExtraEmails: [...eleven.slice(0, 10), 'OFFICE0@example.com'] }), 200);
    expect(res.body.data.notifyExtraEmails).toHaveLength(10);
  });

  it('keeps at least one way for families to get their order', async () => {
    const NONE = 'Choose at least one way for families to get their order.';
    let res = await putSettings({ offerPickup: false, offerSendHome: false });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(NONE);
    await expectStatus(putSettings({ offerPickup: false }), 200);
    res = await putSettings({ offerSendHome: false });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe(NONE);
    expect(await settings()).toMatchObject({ offerPickup: false, offerSendHome: true });
  });

  it('refuses every value out of range, and saves nothing', async () => {
    const cases = [
      [{ name: 'x'.repeat(81) }, "Keep the shop's name to 80 characters."],
      [{ intro: 'x'.repeat(1001) }, 'Keep the welcome text to 1,000 characters.'],
      [{ closedMessage: 'x'.repeat(1001) }, 'Keep the closed message to 1,000 characters.'],
      [{ pickupNote: 'x'.repeat(1001) }, 'Keep the pickup instructions to 1,000 characters.'],
      [{ holdDays: 0 }, 'Hold unpaid office orders for 1 to 60 days.'],
      [{ holdDays: 61 }, 'Hold unpaid office orders for 1 to 60 days.'],
      [{ holdDays: 2.5 }, 'Hold unpaid office orders for 1 to 60 days.'],
      [{ holdDays: '7' }, 'Hold unpaid office orders for 1 to 60 days.'],
      [{ whoCanOrder: 'staff' }, 'Choose who can order: anyone with the link, or signed-in families.'],
      [{ notifyMode: 'weekly' }, 'Choose an email for every order or a daily summary.'],
      [{ taxMode: 'none' }, 'Choose whether tax is added on top or included in the prices.'],
      [{ offerPickup: 'yes' }, 'Say whether families can pick up at the office.'],
      [{ offerSendHome: 1 }, 'Say whether orders can be sent home with the student.'],
      [{ allowOffline: null }, 'Say whether families can pay at the office.'],
      [{ notifyExtraEmails: 'a@example.com' }, 'Send the extra addresses as a list.'],
    ];
    for (const [body, message] of cases) {
      const res = await putSettings(body);
      expect([JSON.stringify(body).slice(0, 40), res.status, res.body.message]).toEqual([JSON.stringify(body).slice(0, 40), 400, message]);
    }
    // The longest of each is fine.
    await expectStatus(putSettings({ name: 'x'.repeat(80), intro: 'y'.repeat(1000), holdDays: 60 }), 200);
    await expectStatus(putSettings({ holdDays: 1 }), 200);
  });

  it('says whether the school can take cards, from its own Stripe account', async () => {
    expect((await settings()).canTakeCards).toBe(false);
    await seedOtherSchool();
    await connectStripe(OTHER_SCHOOL, 'active');
    expect((await settings()).canTakeCards).toBe(false);
    await connectStripe(SCHOOL, 'restricted');
    expect((await settings()).canTakeCards).toBe(false);
    await pool().query(`UPDATE payment_accounts SET status = 'active' WHERE school = $1`, [SCHOOL]);
    expect((await settings()).canTakeCards).toBe(true);
  });

  it("lists the school's live tax rates only", async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    await addRate(SCHOOL, 'Old PST', 8000, { archived: true });
    const gst = await addRate(SCHOOL, 'GST', 5000);
    await seedOtherSchool();
    await addRate(OTHER_SCHOOL, 'QST', 9975);
    expect((await settings()).taxRates).toEqual([
      { taxRateId: gst, name: 'GST', rateMilli: 5000 },
      { taxRateId: hst, name: 'HST', rateMilli: 13000 },
    ]);
  });
});

describe('categories', () => {
  const add = (name) => admin('post', '/api/shop/categories').send({ name });

  it('adds them last, refuses a duplicate in any case, and renames', async () => {
    let res = await expectStatus(add(' Uniforms '), 201);
    expect(res.body.data).toEqual([{ categoryId: expect.any(String), name: 'Uniforms', sortOrder: 0, productCount: 0 }]);
    res = await expectStatus(add('<i>Spirit wear</i>'), 201);
    expect(res.body.data.map((c) => [c.name, c.sortOrder])).toEqual([['Uniforms', 0], ['Spirit wear', 1]]);
    const [uniforms, spirit] = res.body.data;

    res = await add('uniforms');
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ status: 'failed', code: 'CATEGORY_EXISTS', message: 'You already have a category called Uniforms' });

    for (const [name, message] of [['', 'Give the category a name.'], ['x'.repeat(41), 'Keep the category name to 40 characters.']]) {
      res = await add(name);
      expect([res.status, res.body.message]).toEqual([400, message]);
    }
    await expectStatus(add('x'.repeat(40)), 201);

    res = await admin('patch', `/api/shop/categories/${spirit.categoryId}`).send({ name: 'UNIFORMS' });
    expect(res.status).toBe(409);
    res = await expectStatus(admin('patch', `/api/shop/categories/${uniforms.categoryId}`).send({ name: 'UNIFORMS' }), 200);
    expect(res.body.data[0]).toMatchObject({ categoryId: uniforms.categoryId, name: 'UNIFORMS' });
    res = await expectStatus(admin('get', '/api/shop/categories'), 200);
    expect(res.body.data.map((c) => c.name)).toEqual(['UNIFORMS', 'Spirit wear', 'x'.repeat(40)]);

    expect((await admin('patch', '/api/shop/categories/00000000-0000-4000-8000-000000000000').send({ name: 'Hats' })).status).toBe(404);
    expect((await admin('delete', '/api/shop/categories/not-an-id')).status).toBe(404);
  });

  it('puts them in a new order, and refuses a list that is not the shop’s', async () => {
    for (const name of ['Uniforms', 'Spirit wear', 'Gym']) await expectStatus(add(name), 201);
    const [a, b, c] = (await expectStatus(admin('get', '/api/shop/categories'), 200)).body.data.map((x) => x.categoryId);
    let res = await expectStatus(admin('put', '/api/shop/categories/order').send({ categoryIds: [c, a, b] }), 200);
    expect(res.body.data.map((x) => [x.categoryId, x.sortOrder])).toEqual([[c, 0], [a, 1], [b, 2]]);
    // Moving two swaps them in their own places.
    res = await expectStatus(admin('put', '/api/shop/categories/order').send({ categoryIds: [b, c] }), 200);
    expect(res.body.data.map((x) => x.categoryId)).toEqual([b, a, c]);

    for (const categoryIds of [[a, a], [a, '00000000-0000-4000-8000-000000000000'], 'nope', []]) {
      res = await admin('put', '/api/shop/categories/order').send({ categoryIds });
      expect(res.status).toBe(400);
    }
  });

  it('removing one keeps its products, without a category', async () => {
    const [uniforms] = (await expectStatus(add('Uniforms'), 201)).body.data;
    const hoodie = await newProduct('Hoodie');
    let p = await patchProduct(hoodie.productId, { categoryId: uniforms.categoryId });
    expect(p).toMatchObject({ categoryId: uniforms.categoryId, categoryName: 'Uniforms' });
    expect((await expectStatus(admin('get', '/api/shop/categories'), 200)).body.data[0].productCount).toBe(1);

    const res = await expectStatus(admin('delete', `/api/shop/categories/${uniforms.categoryId}`), 200);
    expect(res.body.data).toEqual([]);
    p = await product(hoodie.productId);
    expect(p).toMatchObject({ categoryId: null, categoryName: null, name: 'Hoodie' });
  });
});

describe('products', () => {
  it('creates a draft with one size, placed last', async () => {
    const first = await newProduct(' Navy hoodie ');
    expect(first).toEqual({
      productId: expect.any(String),
      name: 'Navy hoodie',
      description: null,
      categoryId: null,
      categoryName: null,
      status: 'draft',
      priceCents: null,
      taxRateId: null,
      tax: null,
      whoCanOrder: 'shop',
      hasSizes: false,
      options: [],
      grades: [],
      limitQty: null,
      limitPer: null,
      limitLine: null,
      maxPerOrder: 10,
      orderBy: null,
      orderingClosed: false,
      availabilityNote: null,
      sortOrder: 0,
      images: [],
      variants: [{
        variantId: expect.any(String), label: 'One size', priceCents: null, effectivePriceCents: null, stockQty: null, hidden: false, sortOrder: 0, soldCount: 0, optionValues: [],
        staffPriceCents: null, effectiveStaffPriceCents: null,
      }],
      priceRange: null,
      soldCount: 0,
      canDelete: true,
      saleProblems: ['Give it a price.'],
      createdAt: expect.any(String),
      updatedAt: expect.any(String),
      // Slice 7: an ordinary product, in no bundle.
      kind: 'product',
      items: [],
      savingCents: null,
      inBundles: [],
      // Slice 8: no staff price; the sibling percent and codes apply.
      staffPriceCents: null,
      discountable: true,
    });
    const second = await newProduct('Gym shorts');
    expect(second.sortOrder).toBe(1);

    for (const [name, message] of [['', 'Give the product a name.'], [' <b></b> ', 'Give the product a name.'], ['x'.repeat(121), 'Keep the product name to 120 characters.']]) {
      const res = await admin('post', '/api/shop/products').send({ name });
      expect([res.status, res.body.message]).toEqual([400, message]);
    }
    expect((await admin('get', '/api/shop/products/00000000-0000-4000-8000-000000000000')).status).toBe(404);
    expect((await admin('get', '/api/shop/products/not-a-uuid')).status).toBe(404);
  });

  it('edits every field, and refuses each value out of range', async () => {
    const hoodie = await newProduct('Hoodie');
    const [uniforms] = (await expectStatus(admin('post', '/api/shop/categories').send({ name: 'Uniforms' }), 201)).body.data;
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const p = await patchProduct(hoodie.productId, {
      name: 'Navy hoodie', description: '<p>Warm.</p>', categoryId: uniforms.categoryId, priceCents: 3500, taxRateId: hst,
      whoCanOrder: 'families', maxPerOrder: 3, orderBy: '2030-01-15', availabilityNote: 'Ships in two weeks', status: 'active',
    });
    expect(p).toMatchObject({
      name: 'Navy hoodie', description: 'Warm.', categoryId: uniforms.categoryId, categoryName: 'Uniforms', priceCents: 3500,
      taxRateId: hst, tax: { name: 'HST', rateMilli: 13000, archived: false }, whoCanOrder: 'families', maxPerOrder: 3,
      orderBy: '2030-01-15', orderingClosed: false, availabilityNote: 'Ships in two weeks', status: 'draft', saleProblems: [],
    });
    expect(p.variants[0]).toMatchObject({ priceCents: null, effectivePriceCents: 3500 });

    const cases = [
      [{ name: '' }, 'Give the product a name.'],
      [{ name: 'x'.repeat(121) }, 'Keep the product name to 120 characters.'],
      [{ description: 'x'.repeat(2001) }, 'Keep the description to 2,000 characters.'],
      [{ availabilityNote: 'x'.repeat(201) }, 'Keep the availability note to 200 characters.'],
      [{ priceCents: 49 }, BAD_PRICE],
      [{ priceCents: 1000001 }, BAD_PRICE],
      [{ priceCents: 12.5 }, BAD_PRICE],
      [{ priceCents: '1500' }, BAD_PRICE],
      [{ maxPerOrder: 0 }, 'Choose how many one order can have, from 1 to 99.'],
      [{ maxPerOrder: 100 }, 'Choose how many one order can have, from 1 to 99.'],
      [{ orderBy: '2026-02-30' }, 'Enter the order-by date as a date.'],
      [{ orderBy: '2026-13-01' }, 'Enter the order-by date as a date.'],
      [{ orderBy: 'next Friday' }, 'Enter the order-by date as a date.'],
      [{ whoCanOrder: 'anyone' }, 'Choose who can order it: whoever the shop allows, or signed-in families only.'],
      [{ categoryId: 'not-a-uuid' }, "Choose a category from your shop's list."],
      [{ categoryId: '00000000-0000-4000-8000-000000000000' }, "Choose a category from your shop's list."],
      [{ taxRateId: '00000000-0000-4000-8000-000000000000' }, NO_RATE],
      [{ taxRateId: 'HST' }, NO_RATE],
    ];
    for (const [body, message] of cases) {
      const res = await admin('patch', `/api/shop/products/${hoodie.productId}`).send(body);
      expect([Object.keys(body)[0], res.status, res.body.message]).toEqual([Object.keys(body)[0], 400, message]);
    }
    expect(await product(hoodie.productId)).toEqual(p);

    // The edges are fine; empty clears.
    const edges = await patchProduct(hoodie.productId, {
      priceCents: 50, maxPerOrder: 99, orderBy: '2028-02-29', description: '', availabilityNote: null, categoryId: null, taxRateId: null,
    });
    expect(edges).toMatchObject({ priceCents: 50, maxPerOrder: 99, orderBy: '2028-02-29', description: null, availabilityNote: null, categoryId: null, taxRateId: null, tax: null });
    expect((await patchProduct(hoodie.productId, { priceCents: 1000000, orderBy: null })).priceCents).toBe(1000000);
  });

  it("refuses another school's category and tax rate", async () => {
    await seedOtherSchool();
    const theirRate = await addRate(OTHER_SCHOOL, 'HST', 13000);
    const { rows: [theirs] } = await pool().query(`INSERT INTO shop_categories (school, name) VALUES ($1, 'Theirs') RETURNING category_id`, [OTHER_SCHOOL]);
    const hoodie = await newProduct('Hoodie');
    let res = await admin('patch', `/api/shop/products/${hoodie.productId}`).send({ categoryId: theirs.category_id });
    expect([res.status, res.body.message]).toEqual([400, "Choose a category from your shop's list."]);
    res = await admin('patch', `/api/shop/products/${hoodie.productId}`).send({ taxRateId: theirRate });
    expect([res.status, res.body.message]).toEqual([400, NO_RATE]);
    expect(await product(hoodie.productId)).toMatchObject({ categoryId: null, taxRateId: null });
  });

  it('keeps an archived tax rate only where it was already chosen', async () => {
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const hoodie = await newProduct('Hoodie');
    const cap = await newProduct('Cap');
    await patchProduct(hoodie.productId, { taxRateId: hst });
    await expectStatus(admin('delete', `/api/payments/tax-rates/${hst}`), 200);

    let p = await product(hoodie.productId);
    expect(p).toMatchObject({ taxRateId: hst, tax: { name: 'HST', rateMilli: 13000, archived: true } });
    expect((await settings()).taxRates).toEqual([]);
    p = await patchProduct(hoodie.productId, { taxRateId: hst, name: 'Navy hoodie' });
    expect(p).toMatchObject({ name: 'Navy hoodie', taxRateId: hst, tax: { archived: true } });

    const res = await admin('patch', `/api/shop/products/${cap.productId}`).send({ taxRateId: hst });
    expect([res.status, res.body.message]).toEqual([400, NO_RATE]);
    // Once it lets go of the rate, it can't take it back.
    await patchProduct(hoodie.productId, { taxRateId: null });
    expect((await admin('patch', `/api/shop/products/${hoodie.productId}`).send({ taxRateId: hst })).status).toBe(400);
  });

  describe('saleProblems', () => {
    it('asks for a price until the product or every visible size has one', async () => {
      const shirt = await newProduct('T-shirt');
      expect(shirt.saleProblems).toEqual(['Give it a price.']);
      let p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'S', priceCents: 1500 }, { label: 'M' }] });
      expect(p.saleProblems).toEqual(['Give it a price.']);
      p = await saveSizes(shirt.productId, { hasSizes: true, variants: p.variants.map((v) => ({ ...v, priceCents: v.label === 'M' ? 1700 : v.priceCents })) });
      expect(p.saleProblems).toEqual([]);
      // A hidden size without a price doesn't count.
      p = await saveSizes(shirt.productId, { hasSizes: true, variants: [...p.variants, { label: 'XL', hidden: true }] });
      expect(p.saleProblems).toEqual([]);
      p = await patchProduct(shirt.productId, { priceCents: 1600 });
      expect(p.saleProblems).toEqual([]);
    });

    it('guards a size without a name (bad data)', async () => {
      const shirt = await newProduct('T-shirt');
      await pool().query(`UPDATE shop_variants SET label = '  ' WHERE product_id = $1`, [shirt.productId]);
      expect((await product(shirt.productId)).saleProblems).toEqual(['Give it a price.', 'Every size needs a name.']);
      await patchProduct(shirt.productId, { priceCents: 1000 });
      expect((await product(shirt.productId)).saleProblems).toEqual(['Every size needs a name.']);
    });

    it('needs a size that is not hidden', async () => {
      const shirt = await newProduct('T-shirt');
      await patchProduct(shirt.productId, { priceCents: 1000 });
      const p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'S', hidden: true }, { label: 'M', hidden: true }] });
      expect(p.saleProblems).toEqual(["It needs at least one size that isn't hidden."]);
    });

    it('needs a way to be paid: Stripe, or paying at the office', async () => {
      const shirt = await newProduct('T-shirt');
      await patchProduct(shirt.productId, { priceCents: 1000 });
      await expectStatus(putSettings({ allowOffline: false }), 200);
      expect((await product(shirt.productId)).saleProblems).toEqual([PAYMENT_PROBLEM]);
      await connectStripe(SCHOOL, 'active');
      expect((await product(shirt.productId)).saleProblems).toEqual([]);
      await pool().query('DELETE FROM payment_accounts');
      await expectStatus(putSettings({ allowOffline: true }), 200);
      expect((await product(shirt.productId)).saleProblems).toEqual([]);
    });

    it('lists every problem in order', async () => {
      const shirt = await newProduct('T-shirt');
      await expectStatus(putSettings({ allowOffline: false }), 200);
      await pool().query(`UPDATE shop_variants SET label = '' , is_hidden = true WHERE product_id = $1`, [shirt.productId]);
      await pool().query(`INSERT INTO shop_variants (product_id, label, sort_order) VALUES ($1, 'M', 1)`, [shirt.productId]);
      expect((await product(shirt.productId)).saleProblems).toEqual(['Give it a price.', 'Every size needs a name.', PAYMENT_PROBLEM]);
      await pool().query(`UPDATE shop_variants SET is_hidden = true WHERE product_id = $1`, [shirt.productId]);
      expect((await product(shirt.productId)).saleProblems).toEqual(['Every size needs a name.', "It needs at least one size that isn't hidden.", PAYMENT_PROBLEM]);
    });
  });

  describe('status', () => {
    it('goes on sale only when ready (NOT_READY with the problems)', async () => {
      const shirt = await newProduct('T-shirt');
      await expectStatus(putSettings({ allowOffline: false }), 200);
      let res = await setStatus(shirt.productId, 'active');
      expect(res.status).toBe(400);
      expect(res.body).toEqual({
        status: 'failed', code: 'NOT_READY', message: 'Give it a price.', data: { problems: ['Give it a price.', PAYMENT_PROBLEM] },
      });
      expect((await product(shirt.productId)).status).toBe('draft');

      await patchProduct(shirt.productId, { priceCents: 1000 });
      await expectStatus(putSettings({ allowOffline: true }), 200);
      res = await expectStatus(setStatus(shirt.productId, 'active'), 200);
      expect(res.body.data.status).toBe('active');
    });

    it('allows only the listed moves', async () => {
      const p = await productOnSale('T-shirt');
      const move = async (status, expected) => {
        const res = await setStatus(p.productId, status);
        expect([status, res.status]).toEqual([status, expected]);
        return res;
      };
      expect((await move('active', 400)).body.message).toBe("It's already on sale.");
      await move('draft', 200);
      expect((await move('draft', 400)).body.message).toBe("It's already a draft.");
      await move('archived', 200);
      expect((await move('active', 400)).body.message).toBe('Restore it to drafts before putting it on sale.');
      await move('archived', 200);
      await move('draft', 200);
      await move('active', 200);
      await move('archived', 200);
      expect((await move('sold', 400)).body.message).toBe('Choose draft, on sale or archived.');
      expect((await product(p.productId)).status).toBe('archived');
    });

    it('refuses an edit that would take a product off sale (WOULD_BREAK_SALE)', async () => {
      const p = await productOnSale('T-shirt', 1500);
      let res = await admin('patch', `/api/shop/products/${p.productId}`).send({ priceCents: null });
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ code: 'WOULD_BREAK_SALE', message: 'Give it a price.' });
      res = await admin('put', `/api/shop/products/${p.productId}/variants`).send({ hasSizes: true, variants: [{ label: 'S', hidden: true }] });
      expect(res.body).toMatchObject({ code: 'WOULD_BREAK_SALE', message: "It needs at least one size that isn't hidden." });
      const now = await product(p.productId);
      expect(now).toMatchObject({ priceCents: 1500, hasSizes: false, status: 'active' });
      expect(now.variants.map((v) => v.label)).toEqual(['One size']);

      // Other edits are fine, and the same edit is fine on a draft.
      await patchProduct(p.productId, { name: 'Gym T-shirt' });
      await expectStatus(setStatus(p.productId, 'draft'), 200);
      expect((await patchProduct(p.productId, { priceCents: null })).saleProblems).toEqual(['Give it a price.']);
    });

    it('lets a product on sale be edited when its only problem was not the edit’s doing', async () => {
      const p = await productOnSale('T-shirt');
      await expectStatus(putSettings({ allowOffline: false }), 200);
      expect((await product(p.productId)).saleProblems).toEqual([PAYMENT_PROBLEM]);
      expect((await patchProduct(p.productId, { name: 'Gym T-shirt' })).name).toBe('Gym T-shirt');
      const res = await admin('patch', `/api/shop/products/${p.productId}`).send({ priceCents: null });
      expect(res.body).toMatchObject({ code: 'WOULD_BREAK_SALE', message: 'Give it a price.' });
    });
  });

  it('duplicates as a draft with the same details and sizes, no stock count and no photos', async () => {
    const [uniforms] = (await expectStatus(admin('post', '/api/shop/categories').send({ name: 'Uniforms' }), 201)).body.data;
    const hst = await addRate(SCHOOL, 'HST', 13000);
    const original = await productOnSale('x'.repeat(118), 2000);
    await patchProduct(original.productId, {
      description: 'Warm', categoryId: uniforms.categoryId, taxRateId: hst, whoCanOrder: 'families', maxPerOrder: 2,
      orderBy: '2030-05-01', availabilityNote: 'Two weeks',
    });
    await saveSizes(original.productId, {
      hasSizes: true,
      variants: [{ label: 'Youth S', priceCents: 1800, stockQty: 5 }, { label: 'Youth M', stockQty: 0 }, { label: 'Adult L', priceCents: 2400, hidden: true }],
    });
    await pool().query(
      `INSERT INTO shop_product_images (product_id, path, thumb_path, sort_order) VALUES ($1, 'x/y.webp', 'x/y-thumb.webp', 0)`, [original.productId],
    );
    await newProduct('Cap');

    const res = await expectStatus(admin('post', `/api/shop/products/${original.productId}/duplicate`), 201);
    const copy = res.body.data;
    expect(copy.name).toBe(`Copy of ${'x'.repeat(112)}`);
    expect(copy.name).toHaveLength(120);
    expect(copy).toMatchObject({
      status: 'draft', description: 'Warm', categoryId: uniforms.categoryId, priceCents: 2000, taxRateId: hst, whoCanOrder: 'families',
      maxPerOrder: 2, orderBy: '2030-05-01', availabilityNote: 'Two weeks', hasSizes: true, images: [], sortOrder: 2,
    });
    expect(copy.productId).not.toBe(original.productId);
    expect(copy.variants.map((v) => [v.label, v.priceCents, v.stockQty, v.hidden])).toEqual([
      ['Youth S', 1800, null, false], ['Youth M', null, null, false], ['Adult L', 2400, null, true],
    ]);
    const originalNow = await product(original.productId);
    expect(originalNow.variants.map((v) => v.stockQty)).toEqual([5, 0, null]);
    expect(originalNow.images).toHaveLength(1);
    expect(originalNow.status).toBe('active');
  });

  it('deletes a product with its sizes and stock history', async () => {
    const p = await newProduct('Hoodie');
    await saveSizes(p.productId, { hasSizes: false, variants: [{ stockQty: 4 }] });
    expect((await pool().query('SELECT 1 FROM shop_stock_movements')).rowCount).toBe(1);
    const res = await expectStatus(admin('delete', `/api/shop/products/${p.productId}`), 200);
    expect(res.body).toEqual({ status: 'success', data: { deleted: true } });
    expect((await admin('get', `/api/shop/products/${p.productId}`)).status).toBe(404);
    expect((await admin('delete', `/api/shop/products/${p.productId}`)).status).toBe(404);
    for (const table of ['shop_products', 'shop_variants', 'shop_stock_movements']) {
      expect([table, (await pool().query(`SELECT 1 FROM ${table}`)).rowCount]).toEqual([table, 0]);
    }
  });

  describe('the list', () => {
    it('filters by status and name; the counts ignore the filters', async () => {
      const hoodie = await productOnSale('Navy Hoodie');
      await newProduct('Gym shorts');
      const old = await newProduct('Old hoodie 50% off');
      await expectStatus(setStatus(old.productId, 'archived'), 200);
      await newProduct('Cap');
      const counts = { active: 1, draft: 2, archived: 1 };

      let data = await list();
      expect(data.counts).toEqual(counts);
      expect(data.products.map((p) => p.name)).toEqual(['Navy Hoodie', 'Gym shorts', 'Old hoodie 50% off', 'Cap']);
      data = await list('?status=active');
      expect(data).toEqual({ products: [expect.objectContaining({ productId: hoodie.productId })], counts, shop: { path: null, open: false } });
      data = await list('?status=draft');
      expect(data.products.map((p) => p.name)).toEqual(['Gym shorts', 'Cap']);
      data = await list('?q=HOODIE');
      expect(data.products.map((p) => p.name)).toEqual(['Navy Hoodie', 'Old hoodie 50% off']);
      expect(data.counts).toEqual(counts);
      data = await list('?q=50%25');
      expect(data.products.map((p) => p.name)).toEqual(['Old hoodie 50% off']);
      data = await list('?q=_');
      expect(data.products).toEqual([]);
      data = await list('?status=archived&q=hoodie');
      expect(data.products.map((p) => p.name)).toEqual(['Old hoodie 50% off']);
      expect((await admin('get', '/api/shop/products?status=sold')).status).toBe(400);
    });

    it('orders by place, then name', async () => {
      for (const name of ['Cap', 'apron', 'Badge']) await newProduct(name);
      await pool().query('UPDATE shop_products SET sort_order = 0');
      expect((await list()).products.map((p) => p.name)).toEqual(['apron', 'Badge', 'Cap']);
    });

    it('puts products in a new order, moving only the ones sent', async () => {
      const a = await productOnSale('A');
      const b = await newProduct('B');
      const c = await productOnSale('C');
      const d = await newProduct('D');
      // The "On sale" tab sends only its own products.
      let res = await expectStatus(admin('put', '/api/shop/products/order').send({ productIds: [c.productId, a.productId] }), 200);
      expect(res.body.data.products.map((p) => [p.name, p.sortOrder])).toEqual([['C', 0], ['B', 1], ['A', 2], ['D', 3]]);
      expect(res.body.data.counts).toEqual({ active: 2, draft: 2, archived: 0 });
      expect((await list('?status=draft')).products.map((p) => p.name)).toEqual(['B', 'D']);
      res = await expectStatus(admin('put', '/api/shop/products/order').send({ productIds: [d.productId, b.productId, c.productId, a.productId] }), 200);
      expect(res.body.data.products.map((p) => p.name)).toEqual(['D', 'B', 'C', 'A']);

      for (const productIds of [[a.productId, a.productId], ['00000000-0000-4000-8000-000000000000'], null, []]) {
        res = await admin('put', '/api/shop/products/order').send({ productIds });
        expect(res.status).toBe(400);
      }
    });
  });

  it('works out each size’s price and the price range over visible sizes', async () => {
    const shirt = await newProduct('T-shirt');
    let p = await saveSizes(shirt.productId, {
      hasSizes: true,
      variants: [{ label: 'S', priceCents: null }, { label: 'M', priceCents: 2500 }, { label: 'XXL', priceCents: 3000, hidden: true }],
    });
    expect(p.variants.map((v) => [v.label, v.priceCents, v.effectivePriceCents])).toEqual([['S', null, null], ['M', 2500, 2500], ['XXL', 3000, 3000]]);
    expect(p.priceRange).toEqual({ minCents: 2500, maxCents: 2500 });
    p = await patchProduct(shirt.productId, { priceCents: 2000 });
    expect(p.variants.map((v) => v.effectivePriceCents)).toEqual([2000, 2500, 3000]);
    expect(p.priceRange).toEqual({ minCents: 2000, maxCents: 2500 });
    p = await saveSizes(shirt.productId, { hasSizes: true, variants: p.variants.map((v) => ({ ...v, hidden: false })) });
    expect(p.priceRange).toEqual({ minCents: 2000, maxCents: 3000 });
    p = await saveSizes(shirt.productId, { hasSizes: true, variants: p.variants.map((v) => ({ ...v, hidden: true })) });
    expect(p.priceRange).toBeNull();
  });

  it('closes ordering after the order-by date, in Toronto', async () => {
    const shirt = await newProduct('T-shirt');
    expect((await patchProduct(shirt.productId, { orderBy: torontoDay(-1) })).orderingClosed).toBe(true);
    expect((await patchProduct(shirt.productId, { orderBy: torontoDay(0) })).orderingClosed).toBe(false);
    expect((await patchProduct(shirt.productId, { orderBy: torontoDay(1) })).orderingClosed).toBe(false);
    expect((await patchProduct(shirt.productId, { orderBy: null })).orderingClosed).toBe(false);
  });
});
