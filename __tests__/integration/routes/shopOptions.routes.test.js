// School Shop slice 6 against the real schema: options. A product with two
// options (its combinations, each with its own price, stock and hidden,
// labels from the values, in the options' order), the office's mistakes
// refused in the product's voice, the 200 cap, a value added, removed (an
// ordered combination hidden, not deleted) and renamed (past orders keep
// their words), back to no options, the old sizes body still read (one
// option; a product with two options only for its own combinations), a
// photo tied to a choice (following a rename, untied when its choice
// goes), the public shape, a combination through the quote, the order, the
// stock list and a swap, duplicating, and the migration's backfill of
// products made before options. Stripe and Resend are fakes.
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

const fs = require('fs');
const path = require('path');
const {
  pool, admin, expectStatus, newProduct, patchProduct, productOnSale, saveSizes,
} = require('../../helpers/shopFixtures');
const {
  shopGet, quote, seedSchool, openShop, addPhoto,
} = require('../../helpers/storefrontFixtures');
const { placed, detail, orderReq } = require('../../helpers/shopOfficeFixtures');

const put = (productId, body) => admin('put', `/api/shop/products/${productId}/variants`).send(body);
const saveOptions = async (productId, body) => (await expectStatus(put(productId, body), 200)).body.data;
const SIZE_COLOUR = [{ name: 'Size', values: ['Youth S', 'Youth M'] }, { name: 'Colour', values: ['Navy', 'White'] }];
/** Every combination of the options, each row with `fill` (or what `fill(values)` answers). */
const grid = (options, fill = {}) => options.reduce((rows, o) => rows.flatMap((r) => o.values.map((v) => [...r, v])), [[]])
  .map((values) => ({ optionValues: values, ...(typeof fill === 'function' ? fill(values) : fill) }));
/** The product's variants by label. */
const byLabel = (p) => Object.fromEntries(p.variants.map((v) => [v.label, v]));
/** A row for each of the product's variants (kept as they are), with `change(variant)` over it. */
const rowsOf = (p, change = () => ({})) => p.variants.filter((v) => v.optionValues.length).map((v) => ({ variantId: v.variantId, optionValues: v.optionValues, ...change(v) }));
const variantRows = async (productId) => (await pool().query(
  'SELECT label, option_values, is_hidden, sort_order FROM shop_variants WHERE product_id = $1 ORDER BY sort_order, label', [productId],
)).rows;
const patchPhoto = (productId, imageId, body) => admin('patch', `/api/shop/products/${productId}/images/${imageId}`).send(body);

beforeEach(async () => {
  Object.values(mockClient).forEach((fn) => typeof fn === 'function' && fn.mockReset && fn.mockReset());
  mockClient.listPaymentMethodDomains.mockResolvedValue({ data: [] });
  await seedSchool();
});

describe('options and their combinations', () => {
  it('a product with two options: each combination its own price, stock and hidden, named from its values, in the options’ order', async () => {
    const polo = await newProduct('Polo');
    await patchProduct(polo.productId, { priceCents: 2800 });
    const p = await saveOptions(polo.productId, {
      options: [{ name: ' Size ', values: ['Youth S', 'Youth M'] }, { name: 'Colour', values: ['Navy', 'White'] }],
      variants: [
        { optionValues: ['Youth M', 'White'], hidden: true },
        { optionValues: ['youth s', 'NAVY'], stockQty: 5 },
        { optionValues: ['Youth M', 'Navy'], priceCents: 3000, stockQty: 2 },
        { optionValues: ['Youth S', 'White'] },
      ],
    });
    expect([p.hasSizes, p.options]).toEqual([true, SIZE_COLOUR]);
    expect(p.variants.map((v) => [v.label, v.optionValues, v.priceCents, v.effectivePriceCents, v.stockQty, v.hidden, v.sortOrder])).toEqual([
      ['Youth S / Navy', ['Youth S', 'Navy'], null, 2800, 5, false, 0],
      ['Youth S / White', ['Youth S', 'White'], null, 2800, null, false, 1],
      ['Youth M / Navy', ['Youth M', 'Navy'], 3000, 3000, 2, false, 2],
      ['Youth M / White', ['Youth M', 'White'], null, 2800, null, true, 3],
    ]);
    expect(p.priceRange).toEqual({ minCents: 2800, maxCents: 3000 });
    // "One size" was never ordered, so it went; has_sizes follows the options.
    expect((await variantRows(polo.productId)).map((v) => v.label)).toEqual(['Youth S / Navy', 'Youth S / White', 'Youth M / Navy', 'Youth M / White']);
    expect((await pool().query('SELECT has_sizes FROM shop_products WHERE product_id = $1', [polo.productId])).rows[0].has_sizes).toBe(true);
    // The two numbers counted from now are in the stock history.
    const moves = (await pool().query(
      'SELECT v.label, m.delta, m.resulting_qty, m.reason FROM shop_stock_movements m JOIN shop_variants v USING (variant_id) ORDER BY v.sort_order',
    )).rows;
    expect(moves).toEqual([
      { label: 'Youth S / Navy', delta: 0, resulting_qty: 5, reason: 'set' }, { label: 'Youth M / Navy', delta: 0, resulting_qty: 2, reason: 'set' },
    ]);
    // A row that leaves out its price, stock or hidden keeps what it has.
    const again = await saveOptions(polo.productId, { options: SIZE_COLOUR, variants: rowsOf(p) });
    expect(again.variants.map((v) => [v.variantId, v.priceCents, v.stockQty, v.hidden])).toEqual(p.variants.map((v) => [v.variantId, v.priceCents, v.stockQty, v.hidden]));
  });

  it('refuses the office’s mistakes in the product’s voice, and saves nothing', async () => {
    const polo = await newProduct('Polo');
    const twenty = Array.from({ length: 20 }, (_, i) => `C${i + 1}`);
    const UNKNOWN = "One of those combinations isn't part of this product. Reload the page and try again.";
    const cases = [
      [{ options: 'Size' }, 'Send the options as a list.'],
      [{ options: [{ name: 'A', values: ['1'] }, { name: 'B', values: ['1'] }, { name: 'C', values: ['1'] }, { name: 'D', values: ['1'] }], variants: [] }, 'A product can have up to 3 options.'],
      [{ options: [{ name: 'Colour', values: ['Navy'] }, { name: 'COLOUR', values: ['Red'] }], variants: [] }, 'You have two options called Colour.'],
      [{ options: [{ name: 'Colour', values: ['Navy', ' navy'] }], variants: [] }, 'Colour has Navy twice.'],
      [{ options: [{ name: 'Size', values: twenty.slice(0, 12) }, { name: 'Colour', values: twenty }], variants: [] }, 'A product can have up to 200 combinations. This would make 240.'],
      [{ options: SIZE_COLOUR, variants: [] }, 'Add at least one combination.'],
      [{ options: SIZE_COLOUR }, 'Add at least one combination.'],
      [{ options: SIZE_COLOUR, variants: 'all' }, 'Send the combinations as a list.'],
      [{ options: SIZE_COLOUR, variants: [{ optionValues: ['Youth S', 'Red'] }] }, 'Choose one of each option for every combination.'],
      [{ options: SIZE_COLOUR, variants: [{ optionValues: ['Youth S'] }] }, 'Choose one of each option for every combination.'],
      [{ options: SIZE_COLOUR, variants: [{ optionValues: ['Youth S', 'Navy'] }, { optionValues: ['youth s', 'navy'] }] }, 'You have Youth S / Navy twice.'],
      [{ options: SIZE_COLOUR, variants: [{ optionValues: ['Youth S', 'Navy'], stockQty: -1 }] }, 'Enter how many are in stock, from 0 to 100,000, or leave it empty to not count them.'],
      [{ options: SIZE_COLOUR, variants: [{ optionValues: ['Youth S', 'Navy'], hidden: 'no' }] }, 'Say whether each combination is hidden.'],
      [{ options: SIZE_COLOUR, variants: ['Youth S / Navy'] }, 'Send each combination with its choices, price and stock.'],
      [{ options: SIZE_COLOUR, variants: [{ variantId: '00000000-0000-4000-8000-000000000000', optionValues: ['Youth S', 'Navy'] }] }, UNKNOWN],
      [{ options: [{ name: 'Size', values: ['A / B', 'A'] }, { name: 'Fit', values: ['C', 'B / C'] }], variants: [{ optionValues: ['A / B', 'C'] }, { optionValues: ['A', 'B / C'] }] },
        'Two combinations would both be called A / B / C. Rename one of the choices.'],
    ];
    for (const [body, message] of cases) {
      const res = await put(polo.productId, body);
      expect([JSON.stringify(body).slice(0, 60), res.status, res.body.message]).toEqual([JSON.stringify(body).slice(0, 60), 400, message]);
    }
    expect(await variantRows(polo.productId)).toEqual([{ label: 'One size', option_values: [], is_hidden: false, sort_order: 0 }]);
    // 10 × 20 is exactly 200.
    const options = [{ name: 'Size', values: twenty.slice(0, 10) }, { name: 'Colour', values: twenty }];
    const p = await saveOptions(polo.productId, { options, variants: grid(options) });
    expect(p.variants).toHaveLength(200);
  });

  it('a value added makes its combinations; one removed takes its combinations (hiding one that was ordered); renaming keeps them and past orders keep their words', async () => {
    const polo = await productOnSale('Polo', 2800);
    let p = await saveOptions(polo.productId, {
      options: [{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Navy'] }],
      variants: [{ optionValues: ['S', 'Navy'], stockQty: 3 }, { optionValues: ['M', 'Navy'], priceCents: 3000 }],
    });
    await openShop();
    const mNavy = byLabel(p)['M / Navy'].variantId;
    const order = await placed([{ variantId: mNavy, quantity: 1 }]);

    // White added: the new combinations have no own price and aren't counted.
    p = await saveOptions(p.productId, {
      options: [{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Navy', 'White'] }],
      variants: [...rowsOf(p), { optionValues: ['S', 'White'] }, { optionValues: ['M', 'White'] }],
    });
    expect(p.variants.map((v) => [v.label, v.priceCents, v.stockQty, v.hidden])).toEqual([
      ['S / Navy', null, 3, false], ['S / White', null, null, false], ['M / Navy', 3000, null, false], ['M / White', null, null, false],
    ]);

    // Renamed: M is now Medium everywhere on the product; the order still says what was ordered.
    p = await saveOptions(p.productId, {
      options: [{ name: 'Size', values: ['S', 'Medium'] }, { name: 'Colour', values: ['Navy', 'White'] }],
      variants: rowsOf(p, (v) => ({ optionValues: v.optionValues.map((x) => (x === 'M' ? 'Medium' : x)) })),
    });
    expect(byLabel(p)['Medium / Navy'].variantId).toBe(mNavy);
    expect((await detail(order.order_id)).lines[0].sizeLabel).toBe('M / Navy');

    // Navy removed: S / Navy was never ordered and goes; Medium / Navy was, so it stays hidden, after the others.
    p = await saveOptions(p.productId, {
      options: [{ name: 'Size', values: ['S', 'Medium'] }, { name: 'Colour', values: ['White'] }],
      variants: rowsOf(p).filter((v) => v.optionValues[1] === 'White'),
    });
    expect(p.options).toEqual([{ name: 'Size', values: ['S', 'Medium'] }, { name: 'Colour', values: ['White'] }]);
    expect(p.variants.map((v) => [v.label, v.optionValues, v.hidden, v.soldCount])).toEqual([
      ['S / White', ['S', 'White'], false, 0], ['Medium / White', ['Medium', 'White'], false, 0], ['Medium / Navy', ['Medium', 'Navy'], true, 1],
    ]);
    // Its stock history and the order's line are still there.
    expect((await pool().query('SELECT variant_id FROM shop_order_lines WHERE order_id = $1', [order.order_id])).rows[0].variant_id).toBe(mNavy);

    // Back to no options: exactly one shown variant, "One size"; the ordered one stays hidden for its order.
    p = await saveOptions(p.productId, { options: [], variants: [{ priceCents: 2500, stockQty: 4 }] });
    expect([p.hasSizes, p.options]).toEqual([false, []]);
    expect(p.variants.filter((v) => !v.hidden).map((v) => [v.label, v.optionValues, v.priceCents, v.stockQty])).toEqual([['One size', [], 2500, 4]]);
    expect(p.variants.filter((v) => v.hidden).map((v) => v.variantId)).toEqual([mNavy]);
  });

  it('a combination that would take a hidden one’s name is created, and the hidden one is renamed "(removed)"', async () => {
    const polo = await productOnSale('Polo', 2800);
    let p = await saveOptions(polo.productId, { options: [{ name: 'Size', values: ['S', 'M'] }], variants: grid([{ name: 'Size', values: ['S', 'M'] }]) });
    await openShop();
    const m = byLabel(p).M.variantId;
    await placed([{ variantId: m, quantity: 1 }]);
    p = await saveOptions(p.productId, { options: [{ name: 'Size', values: ['S'] }], variants: rowsOf(p).filter((v) => v.optionValues[0] === 'S') });
    p = await saveOptions(p.productId, { options: [{ name: 'Size', values: ['S', 'M'] }], variants: [...rowsOf(p).filter((v) => v.optionValues[0] === 'S'), { optionValues: ['M'] }] });
    expect(p.variants.map((v) => [v.label, v.hidden, v.variantId === m])).toEqual([['S', false, false], ['M', false, false], ['M (removed)', true, true]]);
  });
});

describe('the old sizes body', () => {
  it('is read as one option, named Size (or as the product’s one option is named)', async () => {
    const shirt = await newProduct('T-shirt');
    let p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'S', stockQty: 2 }, { label: 'M' }] });
    expect([p.hasSizes, p.options, p.variants.map((v) => [v.label, v.optionValues])]).toEqual([true, [{ name: 'Size', values: ['S', 'M'] }], [['S', ['S']], ['M', ['M']]]]);

    const scarf = await newProduct('Scarf');
    p = await saveOptions(scarf.productId, { options: [{ name: 'Colour', values: ['Navy', 'White'] }], variants: grid([{ name: 'Colour', values: ['Navy', 'White'] }]) });
    const [navy, white] = p.variants;
    p = await saveSizes(scarf.productId, {
      hasSizes: true,
      variants: [{ variantId: white.variantId, label: 'White', stockQty: 9 }, { variantId: navy.variantId, label: 'Dark navy' }, { label: 'Red' }],
    });
    expect(p.options).toEqual([{ name: 'Colour', values: ['White', 'Dark navy', 'Red'] }]);
    expect(p.variants.map((v) => [v.variantId === navy.variantId, v.label, v.optionValues, v.stockQty])).toEqual([
      [false, 'White', ['White'], 9], [true, 'Dark navy', ['Dark navy'], null], [false, 'Red', ['Red'], null],
    ]);
    // The old messages are kept for the old body.
    expect((await put(scarf.productId, { hasSizes: true, variants: [{ label: 'A' }, { label: 'a' }] })).body.message).toBe('You have two sizes called A.');
  });

  it('on a product with two options, changes only the price, stock or hidden of its own combinations', async () => {
    const polo = await newProduct('Polo');
    let p = await saveOptions(polo.productId, { options: SIZE_COLOUR, variants: grid(SIZE_COLOUR) });
    // What an app that hasn't updated sends back: every variant, its label as it read it.
    const old = (change = () => ({})) => ({
      hasSizes: true,
      variants: p.variants.map((v) => ({
        variantId: v.variantId, label: v.label, priceCents: v.priceCents, stockQty: v.stockQty, hidden: v.hidden, ...change(v),
      })),
    });
    p = await saveSizes(polo.productId, old((v) => (v.label === 'Youth S / Navy' ? { stockQty: 7 } : v.label === 'Youth M / White' ? { hidden: true } : {})));
    expect(p.options).toEqual(SIZE_COLOUR);
    expect(p.variants.map((v) => [v.label, v.optionValues, v.stockQty, v.hidden])).toEqual([
      ['Youth S / Navy', ['Youth S', 'Navy'], 7, false], ['Youth S / White', ['Youth S', 'White'], null, false],
      ['Youth M / Navy', ['Youth M', 'Navy'], null, false], ['Youth M / White', ['Youth M', 'White'], null, true],
    ]);
    const HAS = 'This product has more than one option. Change its options on the website, or update the app.';
    let res = await put(polo.productId, { hasSizes: true, variants: [...old().variants, { label: 'Adult L' }] });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'HAS_OPTIONS', HAS]);
    res = await put(polo.productId, old((v) => (v.label === 'Youth S / Navy' ? { label: 'Youth S navy' } : {})));
    expect([res.status, res.body.code]).toEqual([409, 'HAS_OPTIONS']);
    // A combination it leaves out is removed, as with the new body.
    p = await saveSizes(polo.productId, { hasSizes: true, variants: old().variants.slice(0, 3) });
    expect(p.variants.map((v) => v.label)).toEqual(['Youth S / Navy', 'Youth S / White', 'Youth M / Navy']);
    // hasSizes false still makes it one size.
    p = await saveSizes(polo.productId, { hasSizes: false });
    expect([p.options, p.variants.map((v) => v.label)]).toEqual([[], ['One size']]);
  });
});

describe('a photo tied to a choice', () => {
  it('shows one value of one option, follows it when renamed or moved, and is untied when it goes', async () => {
    const polo = await productOnSale('Polo', 2800);
    let p = await saveOptions(polo.productId, { options: SIZE_COLOUR, variants: grid(SIZE_COLOUR) });
    const photo = await addPhoto(polo.productId, 'The navy one');
    const tie = async (body, status = 200) => (await expectStatus(patchPhoto(polo.productId, photo.imageId, body), status)).body;
    const image = (product) => product.images.find((i) => i.imageId === photo.imageId);

    p = (await tie({ optionIndex: 1, optionValue: ' navy ' })).data;
    expect(image(p)).toMatchObject({ alt: 'The navy one', optionIndex: 1, optionValue: 'Navy' });
    const CHOICE = "Choose one of this product's choices for the photo.";
    const BOTH = 'Choose an option and one of its choices for the photo, or neither.';
    for (const [body, message] of [
      [{ optionIndex: 1 }, BOTH], [{ optionValue: 'Navy' }, BOTH], [{ optionIndex: 1, optionValue: null }, BOTH],
      [{ optionIndex: 2, optionValue: 'Navy' }, CHOICE], [{ optionIndex: 0, optionValue: 'Navy' }, CHOICE], [{ optionIndex: '1', optionValue: 'Navy' }, CHOICE],
      [{ optionIndex: 1, optionValue: 'Red' }, CHOICE], [{ optionIndex: 1, optionValue: {} }, CHOICE],
    ]) {
      expect([JSON.stringify(body), (await tie(body, 400)).message]).toEqual([JSON.stringify(body), message]);
    }
    // The alt text alone leaves the choice as it is.
    p = (await tie({ alt: 'Navy, front' })).data;
    expect(image(p)).toMatchObject({ alt: 'Navy, front', optionIndex: 1, optionValue: 'Navy' });

    // Navy renamed Dark navy: the photo follows.
    p = await saveOptions(polo.productId, {
      options: [SIZE_COLOUR[0], { name: 'Colour', values: ['Dark navy', 'White'] }],
      variants: rowsOf(p, (v) => ({ optionValues: v.optionValues.map((x) => (x === 'Navy' ? 'Dark navy' : x)) })),
    });
    expect(image(p)).toMatchObject({ optionIndex: 1, optionValue: 'Dark navy' });
    // Colour moved first: the photo follows its option.
    p = await saveOptions(polo.productId, {
      options: [{ name: 'Colour', values: ['Dark navy', 'White'] }, SIZE_COLOUR[0]],
      variants: rowsOf(p, (v) => ({ optionValues: [v.optionValues[1], v.optionValues[0]] })),
    });
    expect(image(p)).toMatchObject({ optionIndex: 0, optionValue: 'Dark navy' });
    expect(p.variants.map((v) => v.label)).toEqual(['Dark navy / Youth S', 'Dark navy / Youth M', 'White / Youth S', 'White / Youth M']);
    // Dark navy removed: untied.
    p = await saveOptions(polo.productId, {
      options: [{ name: 'Colour', values: ['White'] }, SIZE_COLOUR[0]], variants: rowsOf(p).filter((v) => v.optionValues[0] === 'White'),
    });
    expect(image(p)).toMatchObject({ optionIndex: null, optionValue: null });
    // Tied again, then untied by hand.
    expect(image((await tie({ optionIndex: 1, optionValue: 'Youth M' })).data)).toMatchObject({ optionIndex: 1, optionValue: 'Youth M' });
    expect(image((await tie({ optionIndex: null, optionValue: null })).data)).toMatchObject({ optionIndex: null, optionValue: null });
    // A product without options has nothing to tie to.
    const cap = await newProduct('Cap');
    const capPhoto = await addPhoto(cap.productId);
    expect((await patchPhoto(cap.productId, capPhoto.imageId, { optionIndex: 0, optionValue: 'One size' })).body.message).toBe(CHOICE);
  });
});

describe('what families see, and a combination through an order', () => {
  it('the public shop: a row of choices per option, only values with a combination shown; each variant’s values; the photos’ choices', async () => {
    const options = [{ name: 'Size', values: ['S', 'M', 'L'] }, { name: 'Colour', values: ['Navy', 'White'] }];
    const polo = await productOnSale('Polo', 2800);
    await saveOptions(polo.productId, {
      options,
      variants: grid(options, (v) => ({
        hidden: v[0] === 'L', stockQty: v.join() === 'M,White' ? 0 : v.join() === 'S,Navy' ? 2 : null, priceCents: v[0] === 'M' ? 3000 : null,
      })),
    });
    const photo = await addPhoto(polo.productId, 'White');
    await expectStatus(patchPhoto(polo.productId, photo.imageId, { optionIndex: 1, optionValue: 'White' }), 200);
    await openShop();
    const shop = (await expectStatus(shopGet(), 200)).body.data;
    const p = shop.products.find((x) => x.productId === polo.productId);
    expect([p.options, p.grades, p.limitLine, p.blocked]).toEqual([[{ name: 'Size', values: ['S', 'M'] }, { name: 'Colour', values: ['Navy', 'White'] }], [], null, null]);
    expect(p.variants.map((v) => [v.label, v.optionValues, v.priceCents, v.stock, v.left])).toEqual([
      ['S / Navy', ['S', 'Navy'], 2800, 'low', 2], ['S / White', ['S', 'White'], 2800, 'in', null],
      ['M / Navy', ['M', 'Navy'], 3000, 'in', null], ['M / White', ['M', 'White'], 3000, 'out', null],
    ]);
    expect(p.images).toEqual([expect.objectContaining({ alt: 'White', optionIndex: 1, optionValue: 'White' })]);
    expect(p.priceRange).toEqual({ minCents: 2800, maxCents: 3000 });
  });

  it('a combination in the quote, the order, its charge, the stock list and a swap to another combination at the same price', async () => {
    const polo = await productOnSale('Polo', 2800);
    let p = await saveOptions(polo.productId, {
      options: SIZE_COLOUR, variants: grid(SIZE_COLOUR, (v) => ({ stockQty: 5, priceCents: v.join() === 'Youth M,White' ? 3200 : null })),
    });
    await openShop();
    const v = Object.fromEntries(p.variants.map((x) => [x.label, x.variantId]));
    const q = (await expectStatus(quote([{ variantId: v['Youth S / Navy'], quantity: 2 }]), 200)).body.data;
    expect(q.lines[0]).toMatchObject({ name: 'Polo', sizeLabel: 'Youth S / Navy', quantity: 2, amountCents: 5600, problem: null });

    const order = await placed([{ variantId: v['Youth S / Navy'], quantity: 2 }]);
    const line = (await pool().query('SELECT line_id, variant_label FROM shop_order_lines WHERE order_id = $1', [order.order_id])).rows[0];
    expect(line.variant_label).toBe('Youth S / Navy');
    expect((await pool().query('SELECT cl.label FROM charge_lines cl JOIN charges c USING (charge_id) WHERE c.shop_order_id = $1', [order.order_id])).rows[0].label)
      .toBe('Polo · Youth S / Navy');

    const stock = (await expectStatus(admin('get', '/api/shop/stock'), 200)).body.data.filter((r) => r.productId === polo.productId);
    expect(stock.map((r) => [r.label, r.optionValues, r.stockQty])).toEqual([
      ['Youth S / Navy', ['Youth S', 'Navy'], 3], ['Youth S / White', ['Youth S', 'White'], 5], ['Youth M / Navy', ['Youth M', 'Navy'], 5], ['Youth M / White', ['Youth M', 'White'], 5],
    ]);

    const swap = (await expectStatus(orderReq('get', order.order_id, `/swap-options/${line.line_id}`), 200)).body.data;
    expect(swap.options.map((o) => [o.label, o.optionValues, o.samePrice])).toEqual([
      ['Youth S / White', ['Youth S', 'White'], true], ['Youth M / Navy', ['Youth M', 'Navy'], true], ['Youth M / White', ['Youth M', 'White'], false],
    ]);
    const refused = await orderReq('post', order.order_id, '/swap').send({ lineId: line.line_id, variantId: v['Youth M / White'] });
    expect([refused.status, refused.body.code]).toEqual([409, 'DIFFERENT_PRICE']);
    const d = (await expectStatus(orderReq('post', order.order_id, '/swap').send({ lineId: line.line_id, variantId: v['Youth M / Navy'] }), 200)).body.data;
    expect(d.lines[0].sizeLabel).toBe('Youth M / Navy');
    p = (await expectStatus(admin('get', `/api/shop/products/${polo.productId}`), 200)).body.data;
    expect(p.variants.map((x) => [x.label, x.stockQty])).toEqual([['Youth S / Navy', 5], ['Youth S / White', 5], ['Youth M / Navy', 3], ['Youth M / White', 5]]);
  });

  it('duplicating copies the options, the combinations (not counted) and who can buy it', async () => {
    const polo = await newProduct('Polo');
    await saveOptions(polo.productId, { options: SIZE_COLOUR, variants: grid(SIZE_COLOUR, { stockQty: 4 }) });
    await patchProduct(polo.productId, { grades: ['1', '2'], limitQty: 1, limitPer: 'student' });
    const copy = (await expectStatus(admin('post', `/api/shop/products/${polo.productId}/duplicate`), 201)).body.data;
    expect([copy.options, copy.grades, copy.limitQty, copy.limitPer, copy.limitLine]).toEqual([SIZE_COLOUR, ['1', '2'], 1, 'student', 'For Grades 1 and 2 · 1 per student']);
    expect(copy.variants.map((x) => [x.label, x.optionValues, x.stockQty])).toEqual([
      ['Youth S / Navy', ['Youth S', 'Navy'], null], ['Youth S / White', ['Youth S', 'White'], null],
      ['Youth M / Navy', ['Youth M', 'Navy'], null], ['Youth M / White', ['Youth M', 'White'], null],
    ]);
  });
});

describe('the migration', () => {
  it('makes a product with sizes one option "Size" with its sizes in order, and leaves one without sizes as it was', async () => {
    // Two products as slice 5 left them: no options, no option values.
    const shirt = await newProduct('T-shirt');
    const cap = await newProduct('Cap');
    await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'M' }, { label: 'S' }, { label: 'Old', hidden: true }] });
    await pool().query("UPDATE shop_products SET options = '[]'::jsonb WHERE product_id = ANY($1::uuid[])", [[shirt.productId, cap.productId]]);
    await pool().query("UPDATE shop_variants SET option_values = '{}' WHERE product_id = ANY($1::uuid[])", [[shirt.productId, cap.productId]]);
    const before = (await expectStatus(admin('get', `/api/shop/products/${shirt.productId}`), 200)).body.data;
    expect([before.hasSizes, before.options, before.variants.map((x) => x.optionValues)]).toEqual([true, [], [[], [], []]]);

    const sql = fs.readFileSync(path.join(__dirname, '../../../database/migrations/shop_options_migration.sql'), 'utf8');
    await pool().query(sql);
    await pool().query(sql); // safe to run again

    const after = (await expectStatus(admin('get', `/api/shop/products/${shirt.productId}`), 200)).body.data;
    expect([after.hasSizes, after.options]).toEqual([true, [{ name: 'Size', values: ['M', 'S', 'Old'] }]]);
    expect(after.variants.map((x) => [x.label, x.optionValues, x.hidden])).toEqual([['M', ['M'], false], ['S', ['S'], false], ['Old', ['Old'], true]]);
    const plain = (await expectStatus(admin('get', `/api/shop/products/${cap.productId}`), 200)).body.data;
    expect([plain.hasSizes, plain.options, plain.variants.map((x) => [x.label, x.optionValues])]).toEqual([false, [], [['One size', []]]]);
    expect([plain.grades, plain.limitQty, plain.limitPer]).toEqual([[], null, null]);
    // The backfilled product saves with the new body, its sizes kept.
    const saved = await saveOptions(shirt.productId, { options: after.options, variants: rowsOf(after) });
    expect(saved.variants.map((x) => x.variantId)).toEqual(after.variants.map((x) => x.variantId));
  });
});
