// One shop per school: a second school's admin sees none of the first
// school's shop and can change none of it, on every route. Synthetic schools
// and identities only.
const {
  SCHOOL, OTHER_ADMIN, pool, as, admin, expectStatus, seedOtherSchool, addRate, newProduct, saveSizes,
} = require('../../helpers/shopFixtures');

const theirs = as(OTHER_ADMIN);
const WEBP = Buffer.from('UklGRjgAAABXRUJQVlA4ICwAAADwAQCdASoBAAEAAUAmJaACdLoB+AAETAAA/u+9V/43bjDfgu/33oDeBgAAAA==', 'base64');

/** Everything the first school's shop holds, as rows, to compare before and after. */
async function snapshot() {
  const out = {};
  for (const table of ['shop_settings', 'shop_categories', 'shop_products', 'shop_product_images', 'shop_variants', 'shop_stock_movements']) {
    out[table] = (await pool().query(`SELECT * FROM ${table} ORDER BY 1`)).rows;
  }
  return out;
}

describe("a second school's admin", () => {
  let product; let variantId; let imageId; let categoryId;

  beforeEach(async () => {
    await seedOtherSchool();
    await expectStatus(admin('put', '/api/shop/settings').send({ name: 'Falcons Shop', holdDays: 5 }), 200);
    [{ categoryId }] = (await expectStatus(admin('post', '/api/shop/categories').send({ name: 'Uniforms' }), 201)).body.data;
    const hst = await addRate(SCHOOL, 'HST', 13000);
    product = await newProduct('Hoodie');
    await expectStatus(admin('patch', `/api/shop/products/${product.productId}`).send({ priceCents: 3000, categoryId, taxRateId: hst }), 200);
    const sized = await saveSizes(product.productId, { hasSizes: false, variants: [{ stockQty: 5 }] });
    variantId = sized.variants[0].variantId;
    ({ rows: [{ image_id: imageId }] } = await pool().query(
      `INSERT INTO shop_product_images (product_id, path, thumb_path) VALUES ($1, 'A/b.webp', 'A/b-thumb.webp') RETURNING image_id`, [product.productId],
    ));
  });

  it('sees nothing of the first school', async () => {
    let res = await expectStatus(theirs('get', '/api/shop/settings'), 200);
    expect(res.body.data).toMatchObject({ name: null, displayName: 'Playground School Shop', holdDays: 7, taxRates: [] });
    expect((await expectStatus(theirs('get', '/api/shop/categories'), 200)).body.data).toEqual([]);
    res = await expectStatus(theirs('get', '/api/shop/products'), 200);
    expect(res.body.data).toEqual({ products: [], counts: { active: 0, draft: 0, archived: 0 }, shop: { path: null, open: false } });
    expect((await expectStatus(theirs('get', '/api/shop/stock'), 200)).body.data).toEqual([]);
    res = await expectStatus(theirs('get', '/api/shop/summary'), 200);
    expect(res.body.data).toEqual({
      products: { active: 0, draft: 0, archived: 0 }, lowStock: 0, soldOut: 0, lowStockAt: 3, newOrders: 0, shop: { path: null, open: false },
    });
    expect((await theirs('get', `/api/shop/products/${product.productId}`)).status).toBe(404);
    expect((await theirs('get', `/api/shop/stock/${variantId}/history`)).status).toBe(404);
  });

  it('changes nothing of the first school', async () => {
    const before = await snapshot();
    const p = `/api/shop/products/${product.productId}`;
    const attempts = [
      ['patch', `/api/shop/categories/${categoryId}`, { name: 'Mine' }, 404],
      ['delete', `/api/shop/categories/${categoryId}`, undefined, 404],
      ['put', '/api/shop/categories/order', { categoryIds: [categoryId] }, 400],
      ['patch', p, { name: 'Mine', priceCents: 100 }, 404],
      ['put', `${p}/variants`, { hasSizes: true, variants: [{ variantId, label: 'Mine', stockQty: 0 }] }, 404],
      ['post', `${p}/status`, { status: 'archived' }, 404],
      ['post', `${p}/duplicate`, undefined, 404],
      ['delete', p, undefined, 404],
      ['put', '/api/shop/products/order', { productIds: [product.productId] }, 400],
      ['patch', `${p}/images/${imageId}`, { alt: 'Mine' }, 404],
      ['delete', `${p}/images/${imageId}`, undefined, 404],
      ['put', `${p}/images/order`, { imageIds: [imageId] }, 404],
      ['post', '/api/shop/stock/adjust', { variantId, mode: 'set', quantity: 0, reason: 'count' }, 404],
      ['post', '/api/shop/stock/adjust', { variantId, mode: 'untrack', reason: 'count' }, 404],
    ];
    for (const [method, url, body, status] of attempts) {
      const res = await theirs(method, url).send(body);
      expect([method, url, res.status]).toEqual([method, url, status]);
    }
    const upload = await theirs('post', `${p}/images`).attach('image', WEBP, { filename: 'a.webp', contentType: 'image/webp' });
    expect(upload.status).toBe(404);

    // Their own product can't take the first school's category or tax rate.
    const mine = (await expectStatus(theirs('post', '/api/shop/products').send({ name: 'Cap' }), 201)).body.data;
    const hst = (await pool().query('SELECT tax_rate_id FROM tax_rates')).rows[0].tax_rate_id;
    expect((await theirs('patch', `/api/shop/products/${mine.productId}`).send({ categoryId })).status).toBe(400);
    expect((await theirs('patch', `/api/shop/products/${mine.productId}`).send({ taxRateId: hst })).status).toBe(400);
    // Nor a size of the first school's product.
    const res = await theirs('put', `/api/shop/products/${mine.productId}/variants`).send({ hasSizes: true, variants: [{ variantId, label: 'S' }] });
    expect(res.status).toBe(400);
    await expectStatus(theirs('put', '/api/shop/settings').send({ name: 'Playground Shop' }), 200);
    await expectStatus(theirs('post', '/api/shop/categories').send({ name: 'Uniforms' }), 201);

    await pool().query(`DELETE FROM shop_products WHERE school = 'PLAYGROUND'`);
    await pool().query(`DELETE FROM shop_categories WHERE school = 'PLAYGROUND'`);
    await pool().query(`DELETE FROM shop_settings WHERE school = 'PLAYGROUND'`);
    expect(await snapshot()).toEqual(before);
    // And the first school still sees its own.
    expect((await expectStatus(admin('get', '/api/shop/settings'), 200)).body.data).toMatchObject({ name: 'Falcons Shop', holdDays: 5 });
  });
});
