// Shop stock against the real schema: the list, adjustments (add, set, stop
// counting), the refusal below zero, two adjustments at once, each size's
// history and the summary's low-stock and sold-out counts. Photos use the
// Supabase driver (mocked storage), so a thumbnail is a bucket URL.
const {
  pool, admin, expectStatus, newProduct, productOnSale, saveSizes,
} = require('../../helpers/shopFixtures');

const adjust = (body) => admin('post', '/api/shop/stock/adjust').send(body);
const stockList = async () => (await expectStatus(admin('get', '/api/shop/stock'), 200)).body.data;
const history = async (variantId) => (await expectStatus(admin('get', `/api/shop/stock/${variantId}/history`), 200)).body.data;
const qtyOf = async (variantId) => (await pool().query('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [variantId])).rows[0].stock_qty;
const movementCount = async () => (await pool().query('SELECT 1 FROM shop_stock_movements')).rowCount;

/** A product with one size counting `qty` (null: not counted); returns that size's id. */
async function oneSize(name, qty) {
  const p = await newProduct(name);
  if (qty != null) await saveSizes(p.productId, { hasSizes: false, variants: [{ stockQty: qty }] });
  return p.variants[0].variantId;
}

describe('stock adjustments', () => {
  it('adds a delivery, sets after a count, and stops counting', async () => {
    const size = await oneSize('Hoodie', 3);
    let res = await expectStatus(adjust({ variantId: size, mode: 'add', quantity: 5, reason: 'delivery', note: ' <b>Box 2</b> ' }), 200);
    expect(res.body.data).toEqual({
      row: {
        variantId: size, productId: expect.any(String), productName: 'Hoodie', productStatus: 'draft', hasSizes: false,
        label: 'One size', optionValues: [], stockQty: 8, hidden: false, thumbUrl: null,
      },
      movement: {
        movementId: expect.any(String), delta: 5, resultingQty: 8, reason: 'delivery', note: 'Box 2', userName: 'Test User', createdAt: expect.any(String),
      },
    });

    res = await expectStatus(adjust({ variantId: size, mode: 'set', quantity: 2, reason: 'count' }), 200);
    expect(res.body.data.row.stockQty).toBe(2);
    expect(res.body.data.movement).toMatchObject({ delta: -6, resultingQty: 2, reason: 'count', note: null });

    res = await expectStatus(adjust({ variantId: size, mode: 'add', quantity: -2, reason: 'correction' }), 200);
    expect(res.body.data.movement).toMatchObject({ delta: -2, resultingQty: 0 });

    res = await expectStatus(adjust({ variantId: size, mode: 'untrack', reason: 'correction' }), 200);
    expect(res.body.data.row.stockQty).toBeNull();
    expect(res.body.data.movement).toMatchObject({ delta: 0, resultingQty: null, reason: 'correction' });

    res = await adjust({ variantId: size, mode: 'untrack', reason: 'correction' });
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ code: 'NOT_COUNTED', message: "This size isn't being counted." });
  });

  it('starts counting from 0 on a size that isn’t counted', async () => {
    const added = await oneSize('Cap', null);
    let res = await expectStatus(adjust({ variantId: added, mode: 'add', quantity: 4, reason: 'delivery' }), 200);
    expect(res.body.data.row.stockQty).toBe(4);
    expect(res.body.data.movement).toMatchObject({ delta: 4, resultingQty: 4 });

    const set = await oneSize('Scarf', null);
    res = await expectStatus(adjust({ variantId: set, mode: 'set', quantity: 9, reason: 'count' }), 200);
    expect(res.body.data.movement).toMatchObject({ delta: 0, resultingQty: 9 });

    const none = await oneSize('Pin', null);
    res = await adjust({ variantId: none, mode: 'add', quantity: -1, reason: 'correction' });
    expect([res.status, res.body.message]).toEqual([409, 'That would take it below zero. It has 0.']);
    expect(await qtyOf(none)).toBeNull();
  });

  it('refuses to go below zero, and changes nothing', async () => {
    const size = await oneSize('Hoodie', 3);
    const before = await movementCount();
    const res = await adjust({ variantId: size, mode: 'add', quantity: -5, reason: 'correction' });
    expect(res.status).toBe(409);
    expect(res.body).toEqual({ status: 'failed', code: 'BELOW_ZERO', message: 'That would take it below zero. It has 3.' });
    expect(await qtyOf(size)).toBe(3);
    expect(await movementCount()).toBe(before);
    await expectStatus(adjust({ variantId: size, mode: 'add', quantity: -3, reason: 'correction' }), 200);
    expect(await qtyOf(size)).toBe(0);
  });

  it('lands two adjustments made at once', async () => {
    const size = await oneSize('Hoodie', 10);
    const [a, b] = await Promise.all([
      adjust({ variantId: size, mode: 'add', quantity: 3, reason: 'delivery' }),
      adjust({ variantId: size, mode: 'add', quantity: 4, reason: 'delivery' }),
    ]);
    expect([a.status, b.status]).toEqual([200, 200]);
    expect(await qtyOf(size)).toBe(17);
    const results = [a.body.data.movement.resultingQty, b.body.data.movement.resultingQty].sort((x, y) => x - y);
    expect([[13, 17], [14, 17]]).toContainEqual(results);
    expect((await history(size)).slice(0, 2).map((m) => m.resultingQty)).toEqual([17, results[0]]);

    // Two removals at once that can't both fit: one lands, the other is refused with what is left.
    const few = await oneSize('Cap', 5);
    const both = await Promise.all([
      adjust({ variantId: few, mode: 'add', quantity: -3, reason: 'correction' }),
      adjust({ variantId: few, mode: 'add', quantity: -3, reason: 'correction' }),
    ]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect(both.find((r) => r.status === 409).body.message).toBe('That would take it below zero. It has 2.');
    expect(await qtyOf(few)).toBe(2);
  });

  it('checks what is sent', async () => {
    const size = await oneSize('Hoodie', 3);
    const cases = [
      [{ mode: 'add', quantity: 0, reason: 'delivery' }, 400, 'Enter how many to add, or a negative number to take some away.'],
      [{ mode: 'add', quantity: 1.5, reason: 'delivery' }, 400, 'Enter how many to add, or a negative number to take some away.'],
      [{ mode: 'add', reason: 'delivery' }, 400, 'Enter how many to add, or a negative number to take some away.'],
      [{ mode: 'add', quantity: 100001, reason: 'delivery' }, 400, 'Enter how many to add, or a negative number to take some away.'],
      [{ mode: 'set', quantity: -1, reason: 'count' }, 400, 'Enter how many are in stock, from 0 to 100,000.'],
      [{ mode: 'set', quantity: 100001, reason: 'count' }, 400, 'Enter how many are in stock, from 0 to 100,000.'],
      [{ mode: 'set', quantity: '4', reason: 'count' }, 400, 'Enter how many are in stock, from 0 to 100,000.'],
      [{ mode: 'swap', quantity: 1, reason: 'count' }, 400, 'Choose to add stock, set the number in stock, or stop counting.'],
      [{ mode: 'add', quantity: 1, reason: 'order' }, 400, 'Choose a reason: a delivery, a count or a correction.'],
      [{ mode: 'add', quantity: 1 }, 400, 'Choose a reason: a delivery, a count or a correction.'],
      [{ mode: 'add', quantity: 1, reason: 'delivery', note: 'x'.repeat(201) }, 400, 'Keep the note to 200 characters.'],
    ];
    for (const [body, status, message] of cases) {
      const res = await adjust({ variantId: size, ...body });
      expect([JSON.stringify(body), res.status, res.body.message]).toEqual([JSON.stringify(body), status, message]);
    }
    for (const variantId of ['nope', '00000000-0000-4000-8000-000000000000', undefined]) {
      const res = await adjust({ variantId, mode: 'add', quantity: 1, reason: 'delivery' });
      expect([res.status, res.body.message]).toEqual([404, "That size wasn't found."]);
    }
    expect(await qtyOf(size)).toBe(3);
    await expectStatus(adjust({ variantId: size, mode: 'set', quantity: 100000, reason: 'count', note: 'x'.repeat(200) }), 200);
  });

  it("refuses a size of an archived product (it isn't on the stock list)", async () => {
    const p = await newProduct('Hoodie');
    await expectStatus(admin('post', `/api/shop/products/${p.productId}/status`).send({ status: 'archived' }), 200);
    const res = await adjust({ variantId: p.variants[0].variantId, mode: 'set', quantity: 1, reason: 'count' });
    expect(res.status).toBe(409);
    expect(res.body.code).toBe('ARCHIVED');
  });
});

describe('stock list, history and summary', () => {
  it('lists every size of products not archived, by product order then size order', async () => {
    const hoodie = await productOnSale('Hoodie');
    await saveSizes(hoodie.productId, { hasSizes: true, variants: [{ label: 'S', stockQty: 2 }, { label: 'M', stockQty: null, hidden: true }] });
    const old = await newProduct('Old cap');
    await expectStatus(admin('post', `/api/shop/products/${old.productId}/status`).send({ status: 'archived' }), 200);
    const scarf = await newProduct('Scarf');
    await pool().query(
      `INSERT INTO shop_product_images (product_id, path, thumb_path, sort_order)
       VALUES ($1, 'ALHAADIACADEMY/p/second.webp', 'ALHAADIACADEMY/p/second-thumb.webp', 1),
              ($1, 'ALHAADIACADEMY/p/cover.webp', 'ALHAADIACADEMY/p/cover-thumb.webp', 0)`,
      [scarf.productId],
    );
    expect((await stockList()).map((r) => [r.productName, r.productStatus, r.hasSizes, r.label, r.stockQty, r.hidden, r.thumbUrl])).toEqual([
      ['Hoodie', 'active', true, 'S', 2, false, null],
      ['Hoodie', 'active', true, 'M', null, true, null],
      ['Scarf', 'draft', false, 'One size', null, false, 'https://mock.supabase.co/storage/v1/object/public/shop-products/ALHAADIACADEMY/p/cover-thumb.webp'],
    ]);
    await expectStatus(admin('put', '/api/shop/products/order').send({ productIds: [scarf.productId, hoodie.productId] }), 200);
    expect((await stockList()).map((r) => r.productName)).toEqual(['Scarf', 'Hoodie', 'Hoodie']);
  });

  it('keeps each size’s history, newest first, up to 50', async () => {
    const size = await oneSize('Hoodie', 0);
    await pool().query(
      `INSERT INTO shop_stock_movements (school, variant_id, delta, resulting_qty, reason, created_at)
       SELECT 'ALHAADIACADEMY', $1, 1, n, 'delivery', now() - interval '1 day' + n * interval '1 minute' FROM generate_series(1, 55) n`,
      [size],
    );
    const res = await expectStatus(adjust({ variantId: size, mode: 'set', quantity: 3, reason: 'count', note: 'Shelf count' }), 200);
    const list = await history(size);
    expect(list).toHaveLength(50);
    expect(list[0]).toEqual(res.body.data.movement);
    expect(list[0]).toMatchObject({ reason: 'count', note: 'Shelf count', userName: 'Test User' });
    // Then counting starting (the sizes save), then the older ones.
    expect(list[1]).toMatchObject({ reason: 'set', delta: 0, resultingQty: 0 });
    expect(list.slice(2, 5).map((m) => m.resultingQty)).toEqual([55, 54, 53]);
    expect(list[2].userName).toBeNull();
    expect(list[49].resultingQty).toBe(8);

    const other = await oneSize('Cap', null);
    expect(await history(other)).toEqual([]);
    expect((await admin('get', '/api/shop/stock/00000000-0000-4000-8000-000000000000/history')).status).toBe(404);
    expect((await admin('get', '/api/shop/stock/nope/history')).status).toBe(404);
  });

  it('counts products, low stock and sold-out sizes', async () => {
    const empty = (await expectStatus(admin('get', '/api/shop/summary'), 200)).body.data;
    expect(empty).toEqual({
      products: { active: 0, draft: 0, archived: 0 }, lowStock: 0, soldOut: 0, lowStockAt: 3, newOrders: 0, shop: { path: null, open: false },
    });

    const shirt = await productOnSale('T-shirt');
    await saveSizes(shirt.productId, {
      hasSizes: true,
      variants: [
        { label: 'XS', stockQty: 0 }, { label: 'S', stockQty: 1 }, { label: 'M', stockQty: 3 }, { label: 'L', stockQty: 4 },
        { label: 'XL', stockQty: null }, { label: 'XXL', stockQty: 2, hidden: true }, { label: '3XL', stockQty: 0, hidden: true },
      ],
    });
    // A draft and an archived product don't count, however low.
    const draft = await newProduct('Cap');
    await saveSizes(draft.productId, { hasSizes: false, variants: [{ stockQty: 0 }] });
    const old = await productOnSale('Old scarf');
    await saveSizes(old.productId, { hasSizes: false, variants: [{ stockQty: 1 }] });
    await expectStatus(admin('post', `/api/shop/products/${old.productId}/status`).send({ status: 'archived' }), 200);

    const res = await expectStatus(admin('get', '/api/shop/summary'), 200);
    expect(res.body.data).toEqual({
      products: { active: 1, draft: 1, archived: 1 }, lowStock: 2, soldOut: 1, lowStockAt: 3, newOrders: 0, shop: { path: null, open: false },
    });
  });
});
