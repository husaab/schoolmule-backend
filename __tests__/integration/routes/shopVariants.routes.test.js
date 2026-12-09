// A shop product's sizes against the real schema: one size to sizes and
// back, the limits, renames that swap names, and the stock history a changed
// number writes (reason `set`).
const {
  pool, admin, expectStatus, newProduct, saveSizes,
} = require('../../helpers/shopFixtures');

const put = (productId, body) => admin('put', `/api/shop/products/${productId}/variants`).send(body);
const movements = async () => (await pool().query(
  `SELECT v.label, m.delta, m.resulting_qty, m.reason, m.user_id
     FROM shop_stock_movements m JOIN shop_variants v ON v.variant_id = m.variant_id
    ORDER BY m.created_at, v.sort_order`,
)).rows;
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';

describe('sizes', () => {
  it('goes from one size to sizes, keeping the first size, and back', async () => {
    const hoodie = await newProduct('Hoodie');
    const oneSize = hoodie.variants[0].variantId;

    let p = await saveSizes(hoodie.productId, {
      hasSizes: true,
      variants: [
        { variantId: oneSize, label: 'Youth S', priceCents: null, stockQty: 4, hidden: false },
        { label: 'Youth M', priceCents: 2500, stockQty: null, hidden: false },
        { label: 'Adult L', priceCents: 2800, stockQty: 0, hidden: true },
      ],
    });
    expect(p.hasSizes).toBe(true);
    expect(p.variants.map((v) => [v.label, v.priceCents, v.stockQty, v.hidden, v.sortOrder])).toEqual([
      ['Youth S', null, 4, false, 0], ['Youth M', 2500, null, false, 1], ['Adult L', 2800, 0, true, 2],
    ]);
    expect(p.variants[0].variantId).toBe(oneSize);
    // Counting starts on two sizes: delta 0, the new number.
    expect(await movements()).toEqual([
      { label: 'Youth S', delta: 0, resulting_qty: 4, reason: 'set', user_id: ADMIN_ID },
      { label: 'Adult L', delta: 0, resulting_qty: 0, reason: 'set', user_id: ADMIN_ID },
    ]);

    // Back to one size: the first size is kept and renamed, with variants[0]'s price and stock.
    p = await saveSizes(hoodie.productId, { hasSizes: false, variants: [{ priceCents: 1800, stockQty: 10 }] });
    expect(p.hasSizes).toBe(false);
    expect(p.variants).toEqual([{
      variantId: oneSize, label: 'One size', priceCents: 1800, effectivePriceCents: 1800, stockQty: 10, hidden: false, sortOrder: 0, soldCount: 0, optionValues: [],
      staffPriceCents: null, effectiveStaffPriceCents: null,
    }]);
    expect((await pool().query('SELECT label FROM shop_variants')).rows).toEqual([{ label: 'One size' }]);
    // 4 → 10 is +6; the removed sizes took their history with them.
    expect(await movements()).toEqual([
      { label: 'One size', delta: 0, resulting_qty: 4, reason: 'set', user_id: ADMIN_ID },
      { label: 'One size', delta: 6, resulting_qty: 10, reason: 'set', user_id: ADMIN_ID },
    ]);

    // Without variants[0], the one size keeps its price and stock.
    p = await saveSizes(hoodie.productId, { hasSizes: false });
    expect(p.variants.map((v) => [v.variantId, v.label, v.priceCents, v.stockQty])).toEqual([[oneSize, 'One size', 1800, 10]]);
    expect(await movements()).toHaveLength(2);
  });

  it('a one-size product with several sizes left from before ends with exactly one', async () => {
    const hoodie = await newProduct('Hoodie');
    const p = await saveSizes(hoodie.productId, { hasSizes: true, variants: [{ label: 'S', priceCents: 1000 }, { label: 'M' }, { label: 'L' }] });
    const first = p.variants[0].variantId;
    const one = await saveSizes(hoodie.productId, { hasSizes: false, variants: [{ label: 'ignored', priceCents: 1200, hidden: true }] });
    expect(one.variants.map((v) => [v.variantId, v.label, v.priceCents, v.hidden])).toEqual([[first, 'One size', 1200, false]]);
  });

  it('refuses two sizes with the same name, in any case', async () => {
    const shirt = await newProduct('T-shirt');
    const res = await put(shirt.productId, { hasSizes: true, variants: [{ label: 'Youth M' }, { label: 'Youth S' }, { label: ' youth m ' }] });
    expect(res.status).toBe(400);
    expect(res.body.message).toBe('You have two sizes called Youth M.');
    expect((await pool().query('SELECT label FROM shop_variants')).rows).toEqual([{ label: 'One size' }]);
  });

  it('takes 1 to 40 sizes, each named in 1 to 40 characters', async () => {
    const shirt = await newProduct('T-shirt');
    const sizes = (n) => Array.from({ length: n }, (_, i) => ({ label: `Size ${i + 1}` }));
    let res = await put(shirt.productId, { hasSizes: true, variants: sizes(41) });
    expect([res.status, res.body.message]).toEqual([400, 'A product can have up to 40 sizes.']);
    res = await put(shirt.productId, { hasSizes: true, variants: [] });
    expect([res.status, res.body.message]).toEqual([400, 'Add at least one size.']);
    res = await put(shirt.productId, { hasSizes: true });
    expect([res.status, res.body.message]).toEqual([400, 'Add at least one size.']);
    const cases = [
      [{ label: '' }, 'Every size needs a name.'],
      [{ label: 'x'.repeat(41) }, 'Keep each size name to 40 characters.'],
      [{ label: 'S', priceCents: 10 }, 'Enter a price between $0.50 and $10,000.00.'],
      [{ label: 'S', stockQty: -1 }, 'Enter how many are in stock, from 0 to 100,000, or leave it empty to not count them.'],
      [{ label: 'S', stockQty: 100001 }, 'Enter how many are in stock, from 0 to 100,000, or leave it empty to not count them.'],
      [{ label: 'S', stockQty: 1.5 }, 'Enter how many are in stock, from 0 to 100,000, or leave it empty to not count them.'],
      [{ label: 'S', hidden: 'no' }, 'Say whether each size is hidden.'],
      ['S', 'Send each size with its name, price and stock.'],
    ];
    for (const [row, message] of cases) {
      res = await put(shirt.productId, { hasSizes: true, variants: [row] });
      expect([JSON.stringify(row), res.status, res.body.message]).toEqual([JSON.stringify(row), 400, message]);
    }
    for (const [body, message] of [[{ variants: [] }, 'Say whether it comes in sizes.'], [{ hasSizes: 'yes' }, 'Say whether it comes in sizes.'], [{ hasSizes: true, variants: 'S' }, 'Send the sizes as a list.']]) {
      res = await put(shirt.productId, body);
      expect([res.status, res.body.message]).toEqual([400, message]);
    }
    const p = await saveSizes(shirt.productId, { hasSizes: true, variants: [...sizes(39), { label: 'x'.repeat(40), stockQty: 100000 }] });
    expect(p.variants).toHaveLength(40);
    expect(p.variants[39]).toMatchObject({ label: 'x'.repeat(40), stockQty: 100000, sortOrder: 39 });
  });

  it("refuses a size that isn't this product's, or the same size twice", async () => {
    const shirt = await newProduct('T-shirt');
    const cap = await newProduct('Cap');
    const UNKNOWN = "One of those sizes isn't part of this product. Reload the page and try again.";
    for (const variants of [
      [{ variantId: cap.variants[0].variantId, label: 'S' }],
      [{ variantId: '00000000-0000-4000-8000-000000000000', label: 'S' }],
      [{ variantId: 'nope', label: 'S' }],
      [{ variantId: shirt.variants[0].variantId, label: 'S' }, { variantId: shirt.variants[0].variantId, label: 'M' }],
    ]) {
      const res = await put(shirt.productId, { hasSizes: true, variants });
      expect([res.status, res.body.message]).toEqual([400, UNKNOWN]);
    }
    expect((await pool().query('SELECT label FROM shop_variants WHERE product_id = $1', [cap.productId])).rows).toEqual([{ label: 'One size' }]);
  });

  it('swaps two names, reorders, and keeps what a row leaves out', async () => {
    const shirt = await newProduct('T-shirt');
    let p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'S', stockQty: 3, priceCents: 1500 }, { label: 'M', stockQty: 7, hidden: true }] });
    const [s, m] = p.variants;
    p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ variantId: m.variantId, label: 'S' }, { variantId: s.variantId, label: 'M' }] });
    expect(p.variants.map((v) => [v.variantId, v.label, v.priceCents, v.stockQty, v.hidden, v.sortOrder])).toEqual([
      [m.variantId, 'S', null, 7, true, 0], [s.variantId, 'M', 1500, 3, false, 1],
    ]);
    // Nothing changed in the numbers, so nothing new in the history.
    expect(await movements()).toHaveLength(2);
  });

  it('writes a movement for each changed number only', async () => {
    const shirt = await newProduct('T-shirt');
    let p = await saveSizes(shirt.productId, { hasSizes: true, variants: [{ label: 'S', stockQty: 4 }, { label: 'M', stockQty: null }] });
    const [s, m] = p.variants;
    expect(await movements()).toEqual([{ label: 'S', delta: 0, resulting_qty: 4, reason: 'set', user_id: ADMIN_ID }]);

    p = await saveSizes(shirt.productId, {
      hasSizes: true,
      variants: [{ variantId: s.variantId, label: 'S', stockQty: 7 }, { variantId: m.variantId, label: 'M', stockQty: null }, { label: 'L', stockQty: 5 }],
    });
    p = await saveSizes(shirt.productId, {
      hasSizes: true,
      variants: [{ variantId: s.variantId, label: 'S', stockQty: null }, { variantId: m.variantId, label: 'M', stockQty: 2 }, { variantId: p.variants[2].variantId, label: 'L', stockQty: 5 }],
    });
    expect(p.variants.map((v) => v.stockQty)).toEqual([null, 2, 5]);
    expect(await movements()).toEqual([
      { label: 'S', delta: 0, resulting_qty: 4, reason: 'set', user_id: ADMIN_ID },
      { label: 'S', delta: 3, resulting_qty: 7, reason: 'set', user_id: ADMIN_ID },
      { label: 'L', delta: 0, resulting_qty: 5, reason: 'set', user_id: ADMIN_ID },
      { label: 'S', delta: 0, resulting_qty: null, reason: 'set', user_id: ADMIN_ID },
      { label: 'M', delta: 0, resulting_qty: 2, reason: 'set', user_id: ADMIN_ID },
    ]);
    const history = (await expectStatus(admin('get', `/api/shop/stock/${s.variantId}/history`), 200)).body.data;
    expect(history.map((h) => [h.delta, h.resultingQty, h.reason, h.userName])).toEqual([[0, null, 'set', 'Test User'], [3, 7, 'set', 'Test User'], [0, 4, 'set', 'Test User']]);
  });

  it('404s for a product that is not there', async () => {
    expect((await put('00000000-0000-4000-8000-000000000000', { hasSizes: false })).status).toBe(404);
  });
});
