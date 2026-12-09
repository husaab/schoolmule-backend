// School Shop slice 7 against the real schema: bundles. Making one (its kind,
// its items with how many, what the family chooses, the stock note, the
// saving, the checklist, the office's mistakes), a product in a bundle (it
// can't be deleted; archiving it takes the bundles on sale back to drafts),
// what the public shop shows, quotes (choosing items, an item sold out,
// limited by an item's stock, the same size bought on its own, gone), an
// order of two bundles (its lines, stock taken from the items, the charge's
// one line, tax, low stock, sold counts), the office's and the family's
// shapes, handing over a bundle's items (here and at hand out), swapping one,
// cancelling and refunding with restock, grades and limits on the bundle
// (not the items'), totals by item, slips, the CSVs, the emails, and the
// counter. Stripe and Resend are fakes.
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
  SCHOOL, OTHER_SCHOOL, OTHER_ADMIN, pool, as, admin, expectStatus, seedOtherSchool, giveRole, newProduct, patchProduct, saveSizes, addRate,
} = require('../../helpers/shopFixtures');
const {
  shopGet, quote, order, orderBody, payLink, parentToken, seedSchool, connectCards, openShop, seedFamily, publicReq,
} = require('../../helpers/storefrontFixtures');
const {
  chargeOf, stockOf, movements, outbox, job, detail, orderReq, orderRow,
} = require('../../helpers/shopOfficeFixtures');
const shopEmails = require('../../../services/shop/orderEmails');

const HANDOUT = { userId: '550e8400-e29b-41d4-a716-446655440077', username: 'Door Person', email: 'door@test.com', role: 'TEACHER' };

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

// ─── Helpers ─────────────────────────────────────────────────────────

const SIZE = (values) => ({ name: 'Size', values });

/** An ordinary product (a draft unless `onSale`) with options and combinations; answers it with `v`: label → variantId. */
async function item(name, {
  priceCents = null, options = [], variants = [], onSale = false, ...extra
} = {}) {
  const p = await newProduct(name);
  if (priceCents != null || Object.keys(extra).length) await patchProduct(p.productId, { ...(priceCents != null ? { priceCents } : {}), ...extra });
  let saved = await saveSizes(p.productId, { options, variants });
  if (onSale) saved = (await expectStatus(admin('post', `/api/shop/products/${p.productId}/status`).send({ status: 'active' }), 200)).body.data;
  return { ...saved, v: Object.fromEntries(saved.variants.map((x) => [x.label, x.variantId])) };
}

const newBundle = async (name) => (await expectStatus(admin('post', '/api/shop/products').send({ name, kind: 'bundle' }), 201)).body.data;
const putItems = (bundleId, items, who = admin) => who('put', `/api/shop/products/${bundleId}/items`).send({ items });
const setStatus = (productId, status) => admin('post', `/api/shop/products/${productId}/status`).send({ status });

/**
 * The polo (Youth S 10, Youth M 2, Youth L hidden and cheaper), the kilt (a
 * draft, sold nowhere else: 6 not counted, 8 with its own lower price and 4
 * in stock), the agenda (families only, no options, 5 in stock), and the
 * Grade 1 starter kit: a polo, a kilt and two agendas for $70, HST 13%.
 */
async function kit({ onSale = true, bundle: bundleExtra = {} } = {}) {
  const hst = await addRate(SCHOOL, 'HST', 13000);
  const polo = await item('Polo shirt', {
    priceCents: 2800,
    onSale: true,
    options: [SIZE(['Youth S', 'Youth M', 'Youth L'])],
    variants: [{ optionValues: ['Youth S'], stockQty: 10 }, { optionValues: ['Youth M'], stockQty: 2 }, { optionValues: ['Youth L'], hidden: true, priceCents: 1000 }],
  });
  const kilt = await item('Kilt', {
    priceCents: 3500,
    options: [SIZE(['6', '8'])],
    variants: [{ optionValues: ['6'] }, { optionValues: ['8'], priceCents: 3000, stockQty: 4 }],
  });
  const agenda = await item('Agenda', { priceCents: 1200, whoCanOrder: 'families', variants: [{ stockQty: 5 }] });
  const b = await newBundle('Grade 1 starter kit');
  await patchProduct(b.productId, { priceCents: 7000, taxRateId: hst, ...bundleExtra });
  let bundle = (await expectStatus(putItems(b.productId, [
    { productId: polo.productId, quantity: 1 }, { productId: kilt.productId, quantity: 1 }, { productId: agenda.productId, quantity: 2 },
  ]), 200)).body.data;
  if (onSale) bundle = (await expectStatus(setStatus(b.productId, 'active'), 200)).body.data;
  const itemId = Object.fromEntries(bundle.items.map((i) => [i.name, i.itemId]));
  return {
    hst, polo, kilt, agenda, bundle, itemId, kitV: bundle.variants[0].variantId,
  };
}

/** A cart line of the kit with the polo and kilt chosen (the agenda needs no choice). */
const kitLine = (k, { quantity = 1, polo = 'Youth S', kilt = '8', ...over } = {}) => ({
  variantId: k.kitV,
  quantity,
  choices: [
    ...(polo ? [{ itemId: k.itemId['Polo shirt'], variantId: k.polo.v[polo] }] : []),
    ...(kilt ? [{ itemId: k.itemId.Kilt, variantId: k.kilt.v[kilt] }] : []),
  ],
  ...over,
});

const priced = async (items, token) => (await expectStatus(quote(items, token), 200)).body.data;
const problems = (q) => q.lines.map((l) => l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity]);

/** The quote, then a guest's order (pay at the office) at its total; answers the order's row. */
async function placed(items, over = {}, token = undefined) {
  const q = await priced(items, token);
  const res = await expectStatus(order(orderBody({ items, expectedTotalCents: q.totalCents, ...over }), token), 201);
  return (await pool().query('SELECT * FROM shop_orders WHERE public_token = $1', [res.body.data.token])).rows[0];
}
const orderLines = async (orderId) => (await pool().query(
  `SELECT line_id, kind, parent_line_id, product_name, variant_label, quantity, unit_price_cents, amount_cents, tax_cents, sort_order, handed_over_qty
     FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order`, [orderId],
)).rows;
/** A CSV's rows as cells (quoted cells may hold commas). */
const csvRows = (text) => text.split('\r\n').filter(Boolean).map((line) => {
  const cells = [];
  let cell = '';
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    const ch = line[i];
    if (quoted && ch === '"' && line[i + 1] === '"') { cell += '"'; i += 1; } else if (ch === '"') quoted = !quoted;
    else if (ch === ',' && !quoted) { cells.push(cell); cell = ''; } else cell += ch;
  }
  cells.push(cell);
  return cells;
});
const chargeLines = async (orderId) => (await pool().query(
  `SELECT cl.label, cl.quantity, cl.unit_amount_cents, cl.amount_cents, cl.tax_cents, cl.sort_order
     FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1 ORDER BY cl.sort_order`, [orderId],
)).rows;

// ─── The catalogue ───────────────────────────────────────────────────

describe('making a bundle', () => {
  it('is made as a bundle: one variant, no items, what it needs; its kind never changes, and it has no options or stock of its own', async () => {
    const b = await newBundle('Grade 1 starter kit');
    expect(b).toMatchObject({
      kind: 'bundle', status: 'draft', items: [], savingCents: null, inBundles: [], hasSizes: false, options: [],
      saleProblems: ['Give it a price.', 'Add at least one item.'],
    });
    expect(b.variants.map((v) => [v.label, v.stockQty, v.hidden])).toEqual([['One size', null, false]]);
    const plain = await newProduct('Gym shorts');
    expect([plain.kind, plain.items, plain.inBundles]).toEqual(['product', [], []]);

    const bad = await admin('post', '/api/shop/products').send({ name: 'A gift', kind: 'gift' });
    expect([bad.status, bad.body.message]).toEqual([400, 'Choose a product or a bundle.']);
    expect((await patchProduct(b.productId, { kind: 'product', name: 'Starter kit' })).kind).toBe('bundle');

    const options = await admin('put', `/api/shop/products/${b.productId}/variants`).send({ options: [SIZE(['S'])], variants: [{ optionValues: ['S'] }] });
    expect([options.status, options.body.code, options.body.message]).toEqual([409, 'IS_A_BUNDLE', 'A bundle has no options of its own. Its items do.']);
    const old = await admin('put', `/api/shop/products/${b.productId}/variants`).send({ hasSizes: false, variants: [{ stockQty: 5 }] });
    expect([old.status, old.body.code]).toEqual([409, 'IS_A_BUNDLE']);
    const notOne = await putItems(plain.productId, [{ productId: b.productId, quantity: 1 }]);
    expect([notOne.status, notOne.body.code, notOne.body.message]).toEqual([409, 'NOT_A_BUNDLE', 'Only a bundle has items.']);

    // Stock never lists it, and its variant can't be counted.
    const stock = (await expectStatus(admin('get', '/api/shop/stock'), 200)).body.data;
    expect(stock.some((r) => r.productId === b.productId)).toBe(false);
    expect(stock.some((r) => r.productId === plain.productId)).toBe(true);
    const adjust = await admin('post', '/api/shop/stock/adjust').send({ variantId: b.variants[0].variantId, mode: 'set', quantity: 5, reason: 'count' });
    expect([adjust.status, adjust.body.code, adjust.body.message]).toEqual([409, 'IS_A_BUNDLE', 'A bundle has no stock of its own. Its items do.']);
  });

  it('its items: in order, how many, what the family will choose (no hidden ones), the stock note, the saving; each item knows its bundles', async () => {
    const k = await kit({ onSale: false });
    expect(k.bundle.items).toEqual([
      {
        itemId: expect.any(String), productId: k.polo.productId, name: 'Polo shirt', thumbUrl: null, quantity: 1, status: 'active',
        options: [SIZE(['Youth S', 'Youth M'])], combinations: 2, stockLine: 'Youth M low',
      },
      {
        itemId: expect.any(String), productId: k.kilt.productId, name: 'Kilt', thumbUrl: null, quantity: 1, status: 'draft',
        options: [SIZE(['6', '8'])], combinations: 2, stockLine: 'All in stock',
      },
      {
        itemId: expect.any(String), productId: k.agenda.productId, name: 'Agenda', thumbUrl: null, quantity: 2, status: 'draft',
        options: [], combinations: 1, stockLine: 'In stock',
      },
    ]);
    // On their own: the cheapest that can be chosen (Youth L is hidden), 2800 + 3000 + 2 × 1200 = 8200, for 7000.
    expect([k.bundle.savingCents, k.bundle.saleProblems]).toEqual([1200, []]);
    expect((await patchProduct(k.bundle.productId, { priceCents: 9000 })).savingCents).toBeNull();

    const polo = (await expectStatus(admin('get', `/api/shop/products/${k.polo.productId}`), 200)).body.data;
    expect(polo.inBundles).toEqual([{ productId: k.bundle.productId, name: 'Grade 1 starter kit', status: 'draft' }]);
    expect([polo.canDelete, polo.items, polo.savingCents]).toEqual([false, [], null]);

    // The stock note follows the item's combinations at the school's low mark.
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.polo.v['Youth M'], mode: 'set', quantity: 0, reason: 'count' }), 200);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.polo.v['Youth S'], mode: 'set', quantity: 3, reason: 'count' }), 200);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.agenda.v['One size'], mode: 'set', quantity: 1, reason: 'count' }), 200);
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.kilt.v['8'], mode: 'untrack', reason: 'count' }), 200);
    const after = (await expectStatus(admin('get', `/api/shop/products/${k.bundle.productId}`), 200)).body.data;
    expect(after.items.map((i) => i.stockLine)).toEqual(['Youth M sold out · 1 other low', 'Not counted', 'Sold out']);

    // Reordered, one count changed, one taken out: the items keep their ids.
    const [poloItem, kiltItem] = after.items;
    const saved = (await expectStatus(putItems(k.bundle.productId, [
      { itemId: kiltItem.itemId, productId: k.kilt.productId, quantity: 2 }, { itemId: poloItem.itemId, productId: k.polo.productId, quantity: 1 },
    ]), 200)).body.data;
    expect(saved.items.map((i) => [i.itemId, i.name, i.quantity])).toEqual([[kiltItem.itemId, 'Kilt', 2], [poloItem.itemId, 'Polo shirt', 1]]);
    expect((await expectStatus(admin('get', `/api/shop/products/${k.agenda.productId}`), 200)).body.data.inBundles).toEqual([]);
  });

  it('refuses the office\'s mistakes in its own words', async () => {
    await seedOtherSchool();
    const k = await kit({ onSale: false });
    const other = await newBundle('Spirit pack');
    const shorts = await item('Gym shorts', { priceCents: 1500 });
    await expectStatus(setStatus(shorts.productId, 'archived'), 200);
    const theirs = (await expectStatus(as(OTHER_ADMIN)('post', '/api/shop/products').send({ name: 'Their cap' }), 201)).body.data;
    const id = k.bundle.productId;
    const say = async (items) => {
      const res = await putItems(id, items);
      return [res.status, res.body.message];
    };
    const p = (productId, quantity = 1) => ({ productId, quantity });
    expect(await say(null)).toEqual([400, 'Send the items as a list.']);
    expect(await say([])).toEqual([400, 'Add at least one item.']);
    expect(await say(Array.from({ length: 13 }, () => p(k.polo.productId)))).toEqual([400, 'A bundle can have up to 12 items.']);
    expect(await say([p(k.polo.productId, 11)])).toEqual([400, 'Choose how many of each item, from 1 to 10.']);
    expect(await say([p(k.polo.productId, 0)])).toEqual([400, 'Choose how many of each item, from 1 to 10.']);
    expect(await say([p(other.productId)])).toEqual([400, "A bundle can't contain another bundle."]);
    expect(await say([p(id)])).toEqual([400, "A bundle can't contain another bundle."]);
    expect(await say([p(shorts.productId)])).toEqual([400, 'Gym shorts is archived. Restore it first.']);
    expect(await say([p(k.polo.productId), p(k.kilt.productId), p(k.polo.productId, 2)])).toEqual([400, 'Add Polo shirt once and set how many.']);
    expect(await say([p(theirs.productId)])).toEqual([400, "One of those products isn't in your shop. Reload the page and try again."]);
    expect(await say([p(crypto.randomUUID())])).toEqual([400, "One of those products isn't in your shop. Reload the page and try again."]);
    expect(await say([{ itemId: crypto.randomUUID(), ...p(k.polo.productId) }])).toEqual([400, "One of those items isn't part of this bundle. Reload the page and try again."]);
    expect(await say(['polo'])).toEqual([400, 'Send each item with its product and how many.']);
    // Nothing changed.
    expect((await expectStatus(admin('get', `/api/shop/products/${id}`), 200)).body.data.items.map((i) => i.name)).toEqual(['Polo shirt', 'Kilt', 'Agenda']);
    // Another school's admin can't touch it.
    expect((await putItems(id, [p(theirs.productId)], as(OTHER_ADMIN))).status).toBe(404);
  });

  it('goes on sale only with a price, an item, and every item there with something to choose; one on sale can\'t be broken', async () => {
    const k = await kit({ onSale: false });
    const shorts = await item('Gym shorts', { priceCents: 1500, options: [SIZE(['S'])], variants: [{ optionValues: ['S'], hidden: true }] });
    const b = await newBundle('Spirit pack');
    const refused = await setStatus(b.productId, 'active');
    expect([refused.status, refused.body.code, refused.body.data.problems]).toEqual([400, 'NOT_READY', ['Give it a price.', 'Add at least one item.']]);
    await patchProduct(b.productId, { priceCents: 4000 });
    let pack = (await expectStatus(putItems(b.productId, [{ productId: shorts.productId, quantity: 1 }, { productId: k.polo.productId, quantity: 1 }]), 200)).body.data;
    expect(pack.saleProblems).toEqual(['Gym shorts has nothing that can be chosen.']);
    await saveSizes(shorts.productId, { options: [SIZE(['S'])], variants: [{ variantId: shorts.v.S, optionValues: ['S'], hidden: false }] });
    pack = (await expectStatus(setStatus(b.productId, 'active'), 200)).body.data;
    expect([pack.status, pack.bundlesOffSale]).toEqual(['active', []]);

    // On sale: an item with nothing to choose, or no price, would break it.
    const empty = await item('Scarf', { priceCents: 900, options: [SIZE(['One'])], variants: [{ optionValues: ['One'], hidden: true }] });
    const broke = await putItems(b.productId, [{ productId: k.polo.productId, quantity: 1 }, { productId: empty.productId, quantity: 1 }]);
    expect([broke.status, broke.body.code, broke.body.message]).toEqual([400, 'WOULD_BREAK_SALE', 'Scarf has nothing that can be chosen.']);
    const price = await admin('patch', `/api/shop/products/${b.productId}`).send({ priceCents: null });
    expect([price.status, price.body.code]).toEqual([400, 'WOULD_BREAK_SALE']);
    // A bundle takes the product's details: grades, a limit, who can order, most per order.
    const edited = await patchProduct(b.productId, {
      grades: ['1', '2'], limitQty: 1, limitPer: 'student', maxPerOrder: 3, whoCanOrder: 'families', description: 'Everything for Grade 1.',
    });
    expect([edited.limitLine, edited.maxPerOrder, edited.whoCanOrder, edited.status]).toEqual(['For Grades 1 and 2 · 1 per student', 3, 'families', 'active']);
  });

  it('a product in a bundle can\'t be deleted; archiving it takes the bundles on sale that hold it back to drafts, and says which', async () => {
    const k = await kit();
    const draftPack = await newBundle('Spirit pack');
    await expectStatus(putItems(draftPack.productId, [{ productId: k.polo.productId, quantity: 2 }]), 200);

    const del = await admin('delete', `/api/shop/products/${k.polo.productId}`);
    expect([del.status, del.body.code, del.body.message]).toEqual([409, 'IN_A_BUNDLE', 'It is part of Grade 1 starter kit and Spirit pack. Take it out of the bundles first.']);
    const one = await admin('delete', `/api/shop/products/${k.kilt.productId}`);
    expect(one.body.message).toBe('It is part of Grade 1 starter kit. Take it out of the bundle first.');

    const archived = (await expectStatus(setStatus(k.polo.productId, 'archived'), 200)).body.data;
    expect([archived.status, archived.bundlesOffSale]).toEqual(['archived', ['Grade 1 starter kit']]);
    const bundle = (await expectStatus(admin('get', `/api/shop/products/${k.bundle.productId}`), 200)).body.data;
    expect([bundle.status, bundle.saleProblems]).toEqual(['draft', ['Polo shirt is archived. Restore it or take it out.']]);
    expect(bundle.items[0].status).toBe('archived');
    const again = await setStatus(k.bundle.productId, 'active');
    expect([again.status, again.body.message]).toEqual([400, 'Polo shirt is archived. Restore it or take it out.']);
    // Archiving a product in no bundle (or archived twice) takes nothing off sale.
    expect((await expectStatus(setStatus(k.polo.productId, 'archived'), 200)).body.data.bundlesOffSale).toEqual([]);
    const lone = await item('Water bottle', { priceCents: 1000 });
    expect((await expectStatus(setStatus(lone.productId, 'archived'), 200)).body.data.bundlesOffSale).toEqual([]);
  });

  it('the list filters by kind; duplicating a bundle copies its items; a bundle never ordered can be deleted, freeing its items', async () => {
    const k = await kit();
    const bundles = (await expectStatus(admin('get', '/api/shop/products?kind=bundle'), 200)).body.data;
    expect(bundles.products.map((p) => p.name)).toEqual(['Grade 1 starter kit']);
    const products = (await expectStatus(admin('get', '/api/shop/products?kind=product'), 200)).body.data;
    expect(products.products.map((p) => p.name).sort()).toEqual(['Agenda', 'Kilt', 'Polo shirt']);
    const bad = await admin('get', '/api/shop/products?kind=gift');
    expect([bad.status, bad.body.message]).toEqual([400, 'Show products or bundles.']);

    const copy = (await expectStatus(admin('post', `/api/shop/products/${k.bundle.productId}/duplicate`), 201)).body.data;
    expect([copy.kind, copy.status, copy.name]).toEqual(['bundle', 'draft', 'Copy of Grade 1 starter kit']);
    expect(copy.items.map((i) => [i.productId, i.quantity])).toEqual(k.bundle.items.map((i) => [i.productId, i.quantity]));
    expect(copy.items.map((i) => i.itemId).some((idx) => k.bundle.items.some((o) => o.itemId === idx))).toBe(false);

    await expectStatus(admin('delete', `/api/shop/products/${copy.productId}`), 200);
    await expectStatus(admin('delete', `/api/shop/products/${k.bundle.productId}`), 200);
    expect((await pool().query('SELECT count(*)::int AS n FROM shop_bundle_items')).rows[0].n).toBe(0);
    await expectStatus(admin('delete', `/api/shop/products/${k.agenda.productId}`), 200);
  });
});

// ─── The public shop and quotes ──────────────────────────────────────

describe('the public shop', () => {
  it('a bundle shows its items with what can be chosen, each combination\'s stock judged for one bundle, the price and the saving', async () => {
    const k = await kit();
    await openShop();
    const shop = (await expectStatus(shopGet(), 200)).body.data;
    const p = shop.products.find((x) => x.productId === k.bundle.productId);
    expect(p).toMatchObject({
      kind: 'bundle', name: 'Grade 1 starter kit', hasSizes: false, options: [], savingCents: 1200, blocked: null,
      priceRange: { minCents: 7000, maxCents: 7000 }, tax: { name: 'HST', rateMilli: 13000 },
    });
    // Its one variant: 2 bundles at most (5 agendas, two each).
    expect(p.variants).toEqual([{
      variantId: k.kitV, label: 'One size', priceCents: 7000, stock: 'in', left: null, maxQuantity: 2, optionValues: [],
    }]);
    expect(p.items).toEqual([
      {
        itemId: k.itemId['Polo shirt'], productId: k.polo.productId, name: 'Polo shirt', thumbUrl: null, quantity: 1, options: [SIZE(['Youth S', 'Youth M'])],
        variants: [
          {
            variantId: k.polo.v['Youth S'], optionValues: ['Youth S'], label: 'Youth S', stock: 'in', left: null,
          },
          {
            variantId: k.polo.v['Youth M'], optionValues: ['Youth M'], label: 'Youth M', stock: 'low', left: 2,
          },
        ],
      },
      {
        itemId: k.itemId.Kilt, productId: k.kilt.productId, name: 'Kilt', thumbUrl: null, quantity: 1, options: [SIZE(['6', '8'])],
        variants: [
          {
            variantId: k.kilt.v['6'], optionValues: ['6'], label: '6', stock: 'in', left: null,
          },
          {
            variantId: k.kilt.v['8'], optionValues: ['8'], label: '8', stock: 'in', left: null,
          },
        ],
      },
      {
        itemId: k.itemId.Agenda, productId: k.agenda.productId, name: 'Agenda', thumbUrl: null, quantity: 2, options: [],
        variants: [{
          variantId: k.agenda.v['One size'], optionValues: [], label: 'One size', stock: 'low', left: 2,
        }],
      },
    ]);
    // The items' own "signed-in families" doesn't apply inside; an ordinary product says kind too.
    expect(shop.products.find((x) => x.productId === k.polo.productId)).toMatchObject({ kind: 'product', items: [], savingCents: null });
    expect(JSON.stringify(p)).not.toMatch(/"stockQty"/);

    // An item that can't make one bundle: sold out.
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.agenda.v['One size'], mode: 'set', quantity: 1, reason: 'count' }), 200);
    const out = (await expectStatus(shopGet(), 200)).body.data.products.find((x) => x.productId === k.bundle.productId);
    expect([out.blocked, out.variants[0].stock, out.variants[0].maxQuantity, out.items[2].variants[0].stock]).toEqual(['sold_out', 'out', 0, 'out']);

    // An item with nothing to choose any more: the bundle can't be ordered, so it isn't shown.
    await saveSizes(k.kilt.productId, {
      options: [SIZE(['6', '8'])], variants: [{ variantId: k.kilt.v['6'], optionValues: ['6'], hidden: true }, { variantId: k.kilt.v['8'], optionValues: ['8'], hidden: true }],
    });
    expect((await expectStatus(shopGet(), 200)).body.data.products.some((x) => x.productId === k.bundle.productId)).toBe(false);
  });

  it('grades and a limit on the bundle make it "Sign in to order" for a guest', async () => {
    const k = await kit({ bundle: { grades: ['1', '2', '3'] } });
    await openShop();
    const p = (await expectStatus(shopGet(), 200)).body.data.products.find((x) => x.productId === k.bundle.productId);
    expect([p.blocked, p.limitLine]).toEqual(['sign_in', 'For Grades 1 to 3']);
    expect(problems(await priced([kitLine(k)]))).toEqual([['SIGN_IN', 'Sign in to order this.', undefined]]);
  });
});

describe('quotes', () => {
  it('choosing items: CHOOSE_ITEMS names the first still to choose, the parts say it per item; an item without options needs no choice', async () => {
    const k = await kit();
    await openShop();
    const none = await priced([{ variantId: k.kitV, quantity: 1 }]);
    expect(problems(none)).toEqual([['CHOOSE_ITEMS', 'Choose a size for Polo shirt.', undefined]]);
    expect(none.lines[0]).toMatchObject({
      kind: 'bundle', name: 'Grade 1 starter kit', sizeLabel: null, unitPriceCents: 7000, quantity: 1, amountCents: 7000, maxQuantity: 10,
    });
    expect(none.lines[0].parts).toEqual([
      {
        itemId: k.itemId['Polo shirt'], name: 'Polo shirt', label: null, quantity: 1, variantId: null, problem: 'Choose a size for Polo shirt.',
      },
      {
        itemId: k.itemId.Kilt, name: 'Kilt', label: null, quantity: 1, variantId: null, problem: 'Choose a size for Kilt.',
      },
      {
        itemId: k.itemId.Agenda, name: 'Agenda', label: null, quantity: 2, variantId: k.agenda.v['One size'], problem: null,
      },
    ]);
    expect([none.canOrder, none.totalCents]).toEqual([false, 0]);

    // Only the kilt left to choose; a hidden combination (Youth L) is a choice to make again.
    expect(problems(await priced([kitLine(k, { kilt: null })]))).toEqual([['CHOOSE_ITEMS', 'Choose a size for Kilt.', undefined]]);
    expect(problems(await priced([kitLine(k, { polo: 'Youth L' })]))).toEqual([['CHOOSE_ITEMS', 'Choose a size for Polo shirt.', undefined]]);
    // A choice naming another product's size is no choice either.
    const wrong = kitLine(k);
    wrong.choices[0].variantId = k.kilt.v['6'];
    expect(problems(await priced([wrong]))).toEqual([['CHOOSE_ITEMS', 'Choose a size for Polo shirt.', undefined]]);

    // Everything chosen: priced and taxed as the bundle (HST 13% on $70 × 2), the parts their counts times the bundles.
    const two = await priced([kitLine(k, { quantity: 2 })]);
    expect(problems(two)).toEqual([null]);
    expect(two.lines[0].parts.map((x) => [x.name, x.label, x.quantity, x.variantId, x.problem])).toEqual([
      ['Polo shirt', 'Youth S', 2, k.polo.v['Youth S'], null], ['Kilt', '8', 2, k.kilt.v['8'], null], ['Agenda', null, 4, k.agenda.v['One size'], null],
    ]);
    expect([two.subtotalCents, two.taxCents, two.totalCents, two.canOrder]).toEqual([14000, 1820, 15820, true]);
    expect(two.taxSummary).toEqual([{ name: 'HST', rateMilli: 13000, cents: 1820, included: false }]);
  });

  it('two lines of the same bundle with different choices stay two; the same choices are one line', async () => {
    const k = await kit();
    await openShop();
    const q = await priced([kitLine(k), kitLine(k, { polo: 'Youth M' }), kitLine(k)]);
    expect(q.lines.map((l) => [l.quantity, l.parts[0].label])).toEqual([[2, 'Youth S'], [1, 'Youth M']]);
    // Two lines take 3 × 2 agendas of 5: each is told what it could give the others.
    expect(problems(q)).toEqual([['LIMITED', 'You can order up to 2 of these.', 1], ['LIMITED', 'You can order up to 2 of these.', 0]]);
    const bad = await quote([{ variantId: k.kitV, quantity: 1, choices: 'Youth S' }]);
    expect([bad.status, bad.body.message]).toEqual([400, "Send a bundle's choices as a list of its items and their sizes."]);
    const twice = await quote([{ variantId: k.kitV, quantity: 1, choices: [{ itemId: k.itemId.Kilt, variantId: k.kilt.v['6'] }, { itemId: k.itemId.Kilt, variantId: k.kilt.v['8'] }] }]);
    expect([twice.status, twice.body.message]).toEqual([400, 'Choose one size for each item of a bundle.']);
  });

  it('stock by item: sold out and limited name the item (what is left in the shop, from 1 to 3), the same size bought on its own counts too', async () => {
    const k = await kit();
    await openShop();
    // 2 Youth M left: 3 bundles with it.
    expect(problems(await priced([kitLine(k, { polo: 'Youth M', quantity: 3 })])))
      .toEqual([['LIMITED', 'Only 2 of Polo shirt · Youth M left.', 2]]);
    const limited = await priced([kitLine(k, { polo: 'Youth M', quantity: 3 })]);
    expect(limited.lines[0].parts.map((x) => x.problem)).toEqual(['Only 2 of Polo shirt · Youth M left.', null, null]);
    // 5 agendas, two a bundle: 3 bundles is too many, said as a limit (5 is more than 3).
    expect(problems(await priced([kitLine(k, { quantity: 3 })]))).toEqual([['LIMITED', 'You can order up to 2 of these.', 2]]);
    // The polo bought on its own takes from the same Youth S (10): 9 of them leave room for one bundle.
    const both = await priced([{ variantId: k.polo.v['Youth S'], quantity: 9 }, kitLine(k, { quantity: 2 })]);
    expect(problems(both)).toEqual([['LIMITED', 'You can order up to 10 of these.', 8], ['LIMITED', 'You can order up to 2 of these.', 1]]);
    expect(problems(await priced([{ variantId: k.polo.v['Youth S'], quantity: 8 }, kitLine(k, { quantity: 2 })]))).toEqual([null, null]);

    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.polo.v['Youth M'], mode: 'set', quantity: 0, reason: 'count' }), 200);
    const out = await priced([kitLine(k, { polo: 'Youth M' })]);
    expect(problems(out)).toEqual([['SOLD_OUT', 'Polo shirt · Youth M is sold out.', undefined]]);
    expect(out.lines[0].parts[0].problem).toBe('Polo shirt · Youth M is sold out.');
    // An item counting two needs two of the same combination: one agenda left can't make a bundle.
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.agenda.v['One size'], mode: 'set', quantity: 1, reason: 'count' }), 200);
    expect(problems(await priced([kitLine(k)]))).toEqual([['SOLD_OUT', 'Agenda is sold out.', undefined]]);
  });

  it('gone when the bundle is, or an item\'s product was archived; a draft item sells inside it', async () => {
    const k = await kit();
    await openShop();
    expect(problems(await priced([kitLine(k)]))).toEqual([null]);
    await expectStatus(setStatus(k.bundle.productId, 'draft'), 200);
    const gone = await priced([kitLine(k)]);
    expect(problems(gone)).toEqual([['GONE', 'This item is no longer in the shop.', undefined]]);
    expect([gone.lines[0].kind, gone.lines[0].parts]).toEqual(['bundle', []]);
    await expectStatus(setStatus(k.bundle.productId, 'active'), 200);
    // The kilt (a draft) is in it; archiving the polo takes the bundle off sale, so it is gone either way.
    await expectStatus(setStatus(k.polo.productId, 'archived'), 200);
    expect(problems(await priced([kitLine(k)]))).toEqual([['GONE', 'This item is no longer in the shop.', undefined]]);
    // An ordinary line says its kind.
    expect((await priced([{ variantId: k.agenda.v['One size'], quantity: 1 }])).lines[0].kind).toBe('item');
  });
});

// ─── Orders ──────────────────────────────────────────────────────────

describe('an order with bundles', () => {
  it('one bundle line with the price and tax, its parts under it, stock taken from the items once per size, the charge\'s one line', async () => {
    const k = await kit();
    await openShop();
    const items = [kitLine(k, { quantity: 2 }), { variantId: k.polo.v['Youth S'], quantity: 1 }];
    const o = await placed(items);
    expect([o.subtotal_cents, o.tax_cents, o.total_cents]).toEqual([16800, 1820, 18620]);

    const ls = await orderLines(o.order_id);
    const bundleLine = ls[0];
    expect(ls.map((l) => [l.kind, l.parent_line_id === bundleLine.line_id, l.product_name, l.variant_label, l.quantity, l.unit_price_cents, l.amount_cents, l.tax_cents, l.sort_order])).toEqual([
      ['bundle', false, 'Grade 1 starter kit', null, 2, 7000, 14000, 1820, 0],
      ['part', true, 'Polo shirt', 'Youth S', 2, 0, 0, 0, 1],
      ['part', true, 'Kilt', '8', 2, 0, 0, 0, 2],
      ['part', true, 'Agenda', null, 4, 0, 0, 0, 3],
      ['item', false, 'Polo shirt', 'Youth S', 1, 2800, 2800, 0, 4],
    ]);
    // The charge: one line for the bundle (its place the order line's), one for the polo.
    expect(await chargeLines(o.order_id)).toEqual([
      {
        label: 'Grade 1 starter kit', quantity: 2, unit_amount_cents: 7000, amount_cents: 14000, tax_cents: 1820, sort_order: 0,
      },
      {
        label: 'Polo shirt · Youth S', quantity: 1, unit_amount_cents: 2800, amount_cents: 2800, tax_cents: 0, sort_order: 4,
      },
    ]);
    expect((await chargeOf(o.order_id)).amount_cents).toBe(18620);
    // Stock: Youth S 10 → 7 in one movement, kilt 8 4 → 2, agendas 5 → 1; kilt 6 untouched, nothing on the bundle's variant.
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.kilt.v['8']), await stockOf(k.agenda.v['One size']), await stockOf(k.kitV)]).toEqual([7, 2, 1, null]);
    const moves = (await pool().query('SELECT variant_id, delta, reason FROM shop_stock_movements WHERE order_id = $1 ORDER BY variant_id', [o.order_id])).rows;
    expect(moves.map((m) => [m.variant_id, m.delta, m.reason])).toEqual(
      [[k.polo.v['Youth S'], -3, 'order'], [k.kilt.v['8'], -2, 'order'], [k.agenda.v['One size'], -4, 'order']].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    );
    // The office's low-stock email names the items' sizes that crossed the mark.
    const low = await job('shop_low_stock');
    expect(low.payload.sizes.map((x) => [x.name, x.sizeLabel, x.left]).sort()).toEqual([['Agenda', null, 1], ['Kilt', '8', 2]]);
    // Sold counts: items under their own products and sizes, the bundle in bundles.
    const polo = (await expectStatus(admin('get', `/api/shop/products/${k.polo.productId}`), 200)).body.data;
    const bundle = (await expectStatus(admin('get', `/api/shop/products/${k.bundle.productId}`), 200)).body.data;
    expect([polo.soldCount, polo.variants.find((v) => v.label === 'Youth S').soldCount, bundle.soldCount, bundle.canDelete]).toEqual([3, 3, 2, false]);
    const events = (await pool().query("SELECT detail FROM shop_order_events WHERE order_id = $1 AND kind = 'placed'", [o.order_id])).rows;
    expect(events[0].detail.items).toBe(9);
  });

  it('four families race for the last kilt in 8 inside the kit: exactly one gets it, and the others take nothing of the other items', async () => {
    const k = await kit();
    await openShop();
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.kilt.v['8'], mode: 'set', quantity: 1, reason: 'count' }), 200);
    const items = [kitLine(k)];
    const q = await priced(items);
    const all = await Promise.all([1, 2, 3, 4].map((n) => order(orderBody({
      items, expectedTotalCents: q.totalCents, buyer: { name: `Racer ${n}`, email: `racer${n}@example.com` },
    }))));
    expect(all.map((x) => x.status).sort()).toEqual([201, 409, 409, 409]);
    expect(all.filter((x) => x.status === 409).every((x) => ['OUT_OF_STOCK', 'CART_CHANGED'].includes(x.body.code))).toBe(true);
    // Only the winner's items left the shelf.
    expect([await stockOf(k.kilt.v['8']), await stockOf(k.polo.v['Youth S']), await stockOf(k.agenda.v['One size'])]).toEqual([0, 9, 3]);
    expect((await pool().query("SELECT count(*)::int AS n FROM shop_stock_movements WHERE reason = 'order'")).rows[0].n).toBe(3);
  });

  it('the office\'s order, slips, hand out, the family\'s page and My orders read a bundle as its name with its items under it', async () => {
    const k = await kit();
    await openShop();
    const { 'Aisha Khan': aisha } = await seedFamily(['Aisha Khan']);
    const o = await placed([kitLine(k), { variantId: k.polo.v['Youth S'], quantity: 1 }], { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined }, parentToken());
    const d = await detail(o.order_id);
    const [b, p1, p2, p3, single] = d.lines;
    expect(d.lines.map((l) => [l.kind, l.parentLineId, l.name, l.sizeLabel, l.quantity, l.amountCents, l.handedOver, l.canSwap])).toEqual([
      ['bundle', null, 'Grade 1 starter kit', null, 1, 7000, 0, false],
      ['part', b.lineId, 'Polo shirt', 'Youth S', 1, 0, 0, true],
      ['part', b.lineId, 'Kilt', '8', 1, 0, 0, true],
      ['part', b.lineId, 'Agenda', null, 2, 0, 0, false],
      ['item', null, 'Polo shirt', 'Youth S', 1, 2800, 0, true],
    ]);
    expect([p1.studentName, p2.studentName, p3.studentName, single.studentName]).toEqual(['Aisha Khan', 'Aisha Khan', 'Aisha Khan', 'Aisha Khan']);
    expect([d.itemCount, d.handedOverCount, d.itemsSummary]).toEqual([5, 0, 'Grade 1 starter kit (Polo shirt · Youth S, Kilt · 8, Agenda × 2) · Polo shirt · Youth S']);
    expect(d.history[0].text).toBe('Placed by Sara Khan · 5 items, $107.10 · to pay at the office');
    expect(d.taxSummary).toEqual([{ name: 'HST', rateMilli: 13000, cents: 910, included: false }]);
    const row = (await expectStatus(admin('get', '/api/shop/orders'), 200)).body.data.orders.find((x) => x.orderId === o.order_id);
    expect([row.itemCount, row.itemsSummary]).toEqual([5, d.itemsSummary]);

    const slip = (await expectStatus(admin('get', `/api/shop/orders/slips?ids=${o.order_id}`), 200)).body.data.slips[0];
    expect(slip.lines.map((l) => [l.kind, l.parentLineId, l.name, l.quantity])).toEqual([
      ['bundle', null, 'Grade 1 starter kit', 1], ['part', slip.lines[0].lineId, 'Polo shirt', 1], ['part', slip.lines[0].lineId, 'Kilt', 1],
      ['part', slip.lines[0].lineId, 'Agenda', 2], ['item', null, 'Polo shirt', 1],
    ]);

    await giveRole(HANDOUT, ['shop.handout']);
    const ho = (await expectStatus(as(HANDOUT)('get', '/api/shop/handout/orders'), 200)).body.data.orders.find((x) => x.orderId === o.order_id);
    expect([ho.itemCount, ho.handedOverCount, ho.lines.map((l) => [l.kind, l.parentLineId === null])]).toEqual([5, 0, [
      ['bundle', true], ['part', false], ['part', false], ['part', false], ['item', true],
    ]]);

    // The family's page: the bundle is one entry with its price, its items under it.
    const page = (await expectStatus(payLink(o.public_token), 200)).body.data;
    expect(page.order.items).toEqual([
      {
        name: 'Grade 1 starter kit', sizeLabel: null, quantity: 1, unitPriceCents: 7000, amountCents: 7000, thumbUrl: null, studentName: 'Aisha Khan', handedOver: 0, kind: 'bundle',
        listAmountCents: null, discountCents: 0, discountLabel: null,
        parts: [
          {
            name: 'Polo shirt', sizeLabel: 'Youth S', quantity: 1, handedOver: 0, thumbUrl: null,
          },
          {
            name: 'Kilt', sizeLabel: '8', quantity: 1, handedOver: 0, thumbUrl: null,
          },
          {
            name: 'Agenda', sizeLabel: null, quantity: 2, handedOver: 0, thumbUrl: null,
          },
        ],
      },
      {
        name: 'Polo shirt', sizeLabel: 'Youth S', quantity: 1, unitPriceCents: 2800, amountCents: 2800, thumbUrl: null, studentName: 'Aisha Khan', handedOver: 0, kind: 'item',
        listAmountCents: null, discountCents: 0, discountLabel: null,
      },
    ]);
    expect(page.lines.map((l) => [l.label, l.quantity, l.amountCents])).toEqual([['Grade 1 starter kit', 1, 7000], ['Polo shirt · Youth S', 1, 2800]]);

    const mine = (await expectStatus(publicReq('get', '/api/parent-portal/shop', parentToken()), 200)).body.data.orders[0];
    expect([mine.itemsSummary, mine.itemCount, mine.forWhom]).toEqual([d.itemsSummary, 5, 'Aisha']);
    void aisha;
  });

  it('handing over is done on the items: the bundle\'s line refused, counted as the whole bundles its items make; the same at hand out', async () => {
    const k = await kit();
    await openShop();
    const o = await placed([kitLine(k, { quantity: 2 })]);
    const d0 = await detail(o.order_id);
    const [b, polo, kilt, agenda] = d0.lines;
    const put = (lines) => orderReq('put', o.order_id, '/handed-over').send({ lines });
    const refused = await put([{ lineId: b.lineId, handedOver: 1 }]);
    expect([refused.status, refused.body.code, refused.body.message]).toEqual([400, 'IS_A_BUNDLE', "Tick the bundle's items."]);

    let d = (await expectStatus(put([{ lineId: polo.lineId, handedOver: 2 }, { lineId: kilt.lineId, handedOver: 1 }, { lineId: agenda.lineId, handedOver: 4 }]), 200)).body.data;
    expect([d.lines[0].handedOver, d.handedOverCount, d.status]).toEqual([1, 7, 'new']);
    expect(d.history.pop().text).toBe('Handed over by Office Admin: Polo shirt · Youth S × 2, Kilt · 8, Agenda × 4');
    d = (await expectStatus(put([{ lineId: kilt.lineId, handedOver: 2 }]), 200)).body.data;
    expect([d.lines[0].handedOver, d.handedOverCount, d.status]).toEqual([2, 8, 'handed_over']);
    d = (await expectStatus(put([{ lineId: agenda.lineId, handedOver: 3 }]), 200)).body.data;
    expect([d.lines[0].handedOver, d.status]).toEqual([1, 'ready']);
    const tooMany = await put([{ lineId: agenda.lineId, handedOver: 5 }]);
    expect([tooMany.status, tooMany.body.code]).toEqual([409, 'TOO_MANY']);

    // Hand out: paid first, then the rest at once.
    await expectStatus(orderReq('post', o.order_id, '/payment').send({ kind: 'cash' }), 200);
    await giveRole(HANDOUT, ['shop.handout']);
    const ho = (await expectStatus(as(HANDOUT)('put', `/api/shop/handout/orders/${o.order_id}/handed-over`).send({ all: true }), 200)).body.data;
    expect([ho.status, ho.itemCount, ho.handedOverCount, ho.lines[0].handedOver]).toEqual(['handed_over', 8, 8, 2]);
    const viaHandout = await as(HANDOUT)('put', `/api/shop/handout/orders/${o.order_id}/handed-over`).send({ lines: [{ lineId: b.lineId, handedOver: 0 }] });
    expect([viaHandout.status, viaHandout.body.message]).toEqual([400, "Tick the bundle's items."]);
    expect((await orderLines(o.order_id)).map((l) => l.handed_over_qty)).toEqual([2, 2, 2, 4]);
  });

  it('swapping an item of a bundle: any other combination of its product, whatever its price, in stock; stock both ways; never the bundle\'s line', async () => {
    const k = await kit();
    await openShop();
    // Youth M gets its own, higher price: inside the bundle it doesn't matter.
    await saveSizes(k.polo.productId, {
      options: [SIZE(['Youth S', 'Youth M', 'Youth L'])],
      variants: [
        { variantId: k.polo.v['Youth S'], optionValues: ['Youth S'] }, { variantId: k.polo.v['Youth M'], optionValues: ['Youth M'], priceCents: 3500 },
        { variantId: k.polo.v['Youth L'], optionValues: ['Youth L'], hidden: true },
      ],
    });
    await expectStatus(admin('post', '/api/shop/stock/adjust').send({ variantId: k.kilt.v['8'], mode: 'set', quantity: 0, reason: 'count' }), 200);
    const o = await placed([kitLine(k, { kilt: '6' })]);
    const [b, polo, kilt] = (await detail(o.order_id)).lines;
    const opts = (await expectStatus(orderReq('get', o.order_id, `/swap-options/${polo.lineId}`), 200)).body.data.options;
    expect(opts.map((x) => [x.label, x.samePrice, x.stock])).toEqual([['Youth M', true, 'low']]);
    expect((await expectStatus(orderReq('get', o.order_id, `/swap-options/${b.lineId}`), 200)).body.data.options).toEqual([]);

    const bundleSwap = await orderReq('post', o.order_id, '/swap').send({ lineId: b.lineId, variantId: k.kitV });
    expect([bundleSwap.status, bundleSwap.body.code, bundleSwap.body.message]).toEqual([409, 'IS_A_BUNDLE', "Swap one of the bundle's items instead."]);
    const out = await orderReq('post', o.order_id, '/swap').send({ lineId: kilt.lineId, variantId: k.kilt.v['8'] });
    expect([out.status, out.body.code]).toEqual([409, 'OUT_OF_STOCK']);

    const before = [await stockOf(k.polo.v['Youth S']), await stockOf(k.polo.v['Youth M'])];
    const d = (await expectStatus(orderReq('post', o.order_id, '/swap').send({ lineId: polo.lineId, variantId: k.polo.v['Youth M'] }), 200)).body.data;
    expect([d.lines[1].sizeLabel, d.lines[1].amountCents, d.lines[0].amountCents]).toEqual(['Youth M', 0, 7000]);
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.polo.v['Youth M'])]).toEqual([before[0] + 1, before[1] - 1]);
    expect((await chargeLines(o.order_id)).map((l) => l.label)).toEqual(['Grade 1 starter kit']);
    expect(d.history.pop().text).toBe('Polo shirt: Youth S swapped for Youth M by Office Admin');
    expect(d.itemsSummary).toBe('Grade 1 starter kit (Polo shirt · Youth M, Kilt · 6, Agenda × 2)');
  });

  it('cancelling with "put the items back in stock" returns the items\' stock; without it, none', async () => {
    const k = await kit();
    await openShop();
    const o = await placed([kitLine(k, { quantity: 2 })]);
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.kilt.v['8']), await stockOf(k.agenda.v['One size'])]).toEqual([8, 2, 1]);
    const [, polo] = (await detail(o.order_id)).lines;
    // One polo already handed over stays with the family.
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ lines: [{ lineId: polo.lineId, handedOver: 1 }] }), 200);
    const d = (await expectStatus(orderReq('post', o.order_id, '/cancel').send({ restock: true, notify: false }), 200)).body.data;
    expect([d.status, d.history.pop().text]).toEqual(['cancelled', 'Cancelled by Office Admin · items put back in stock']);
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.kilt.v['8']), await stockOf(k.agenda.v['One size'])]).toEqual([9, 4, 5]);
    expect((await movements(k.agenda.v['One size'])).pop()).toEqual({
      delta: 4, resulting_qty: 5, reason: 'cancel', order_id: o.order_id,
    });

    const kept = await placed([kitLine(k)]);
    await expectStatus(orderReq('post', kept.order_id, '/cancel').send({ restock: false, notify: false }), 200);
    expect(await stockOf(k.agenda.v['One size'])).toBe(3);
  });

  it('a full card refund with "put the items back" returns the items\' stock (handed over ones too)', async () => {
    const k = await kit();
    await connectCards();
    await openShop();
    const o = await placed([kitLine(k)], { method: 'card' });
    const c = await chargeOf(o.order_id);
    mockClient.retrieveCheckoutSession.mockResolvedValueOnce({
      id: c.checkout_session_id,
      status: 'complete',
      payment_status: 'paid',
      amount_total: c.amount_cents,
      client_reference_id: c.charge_id,
      metadata: { charge_id: c.charge_id },
      payment_intent: { id: 'pi_1', latest_charge: { id: 'ch_1', payment_method_details: { card: { brand: 'visa', last4: '4242' } }, balance_transaction: { fee: 100 } } },
    });
    await expectStatus(payLink(o.public_token, `?session_id=${c.checkout_session_id}`), 200);
    expect((await orderRow(o.order_id)).status).toBe('new');
    await expectStatus(orderReq('put', o.order_id, '/handed-over').send({ all: true }), 200);
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.agenda.v['One size'])]).toEqual([9, 3]);
    mockClient.createRefund.mockResolvedValueOnce({ id: 're_1', amount: c.amount_cents, status: 'succeeded', charge: 'ch_1' });
    await expectStatus(admin('post', `/api/payments/charges/${c.charge_id}/refund`).send({ restock: true }), 200);
    expect(await orderRow(o.order_id)).toMatchObject({ status: 'cancelled', cancel_reason: 'refunded' });
    expect([await stockOf(k.polo.v['Youth S']), await stockOf(k.kilt.v['8']), await stockOf(k.agenda.v['One size'])]).toEqual([10, 4, 5]);
  });
});

// ─── Grades and limits ───────────────────────────────────────────────

describe('grades and limits', () => {
  it('apply to the bundle (a limit counts bundles); the items\' own limits don\'t apply inside it, nor count it', async () => {
    const k = await kit({ bundle: { grades: ['1', '2', '3'], limitQty: 1, limitPer: 'student' } });
    // The polo has its own limit: 1 per student.
    await patchProduct(k.polo.productId, { limitQty: 1, limitPer: 'student' });
    await openShop();
    const ids = await seedFamily(['Noor Haddad', 'Zayd Haddad']);
    await pool().query(`UPDATE students SET grade = '2' WHERE student_id = $1`, [ids['Zayd Haddad']]);
    const token = parentToken();
    const forNoor = kitLine(k, { studentId: ids['Noor Haddad'] });
    const forZayd = kitLine(k, { studentId: ids['Zayd Haddad'] });
    expect(problems(await priced([forNoor], token))).toEqual([['NOT_FOR_GRADE', 'This is for Grades 1 to 3. Noor is in Grade 5.', undefined]]);
    expect(problems(await priced([{ ...forZayd, quantity: 2 }], token))).toEqual([['LIMIT_REACHED', 'You can order 1 per student.', 1]]);
    await placed([forZayd], { buyer: { name: 'Sara Khan', email: 'sara.khan@example.com' }, student: undefined }, token);
    expect(problems(await priced([forZayd], token))).toEqual([['LIMIT_REACHED', 'You can order 1 per student. Zayd already has one.', undefined]]);
    // Zayd's bundle held a polo: his own polo limit still has room.
    expect(problems(await priced([{ variantId: k.polo.v['Youth S'], quantity: 1, studentId: ids['Zayd Haddad'] }], token))).toEqual([null]);
  });
});

// ─── Totals, CSVs, emails ────────────────────────────────────────────

describe('totals, CSVs and emails', () => {
  it('totals by item count the items under their own products and list the bundles sold; the CSVs say the bundle beside its items', async () => {
    const k = await kit();
    await openShop();
    const o = await placed([kitLine(k, { quantity: 2 }), { variantId: k.polo.v['Youth S'], quantity: 1 }]);
    const t = (await expectStatus(admin('get', '/api/shop/reports/items'), 200)).body.data;
    expect(t.items.map((i) => [i.name, i.sizeLabel, i.ordered, i.amountCents])).toEqual([
      ['Agenda', null, 4, 0], ['Kilt', '8', 2, 0], ['Polo shirt', 'Youth S', 3, 2800],
    ]);
    expect(t.totals).toEqual({
      ordered: 9, handedOver: 0, toHandOver: 9, amountCents: 2800,
    });
    expect(t.bundles).toEqual([{
      productId: k.bundle.productId, name: 'Grade 1 starter kit', ordered: 2, amountCents: 14000,
    }]);
    const totalsCsv = await admin('get', '/api/shop/reports/items.csv');
    expect(totalsCsv.text.split('\r\n').slice(-4)).toEqual(['', 'Bundle,,Sold,,,Amount', 'Grade 1 starter kit,,2,,,$140.00', '']);

    const [header, ...rows] = csvRows((await admin('get', '/api/shop/orders.csv')).text);
    // Slice 8 adds "List amount", "Discount", "Why" and "Code" after "In bundle".
    expect([header.length, header[23], header.slice(24)]).toEqual([28, 'In bundle', ['List amount', 'Discount', 'Why', 'Code']]);
    expect(rows.map((r) => [r[8], r[9], r[10], r[13], r[23]])).toEqual([
      ['Grade 1 starter kit', '', '2', '$140.00', ''],
      ['Polo shirt', 'Youth S', '2', '$0.00', 'Grade 1 starter kit'],
      ['Kilt', '8', '2', '$0.00', 'Grade 1 starter kit'],
      ['Agenda', '', '4', '$0.00', 'Grade 1 starter kit'],
      ['Polo shirt', 'Youth S', '1', '$28.00', ''],
    ]);
    void o;
  });

  it('the emails read a bundle as its name and price with its items under it, and count its items', async () => {
    const k = await kit();
    await openShop();
    const o = await placed([kitLine(k)]);
    const received = await shopEmails.receivedHandler.build(await job('shop_order_received'));
    expect(received.message.html).toContain('1 × Grade 1 starter kit');
    expect(received.message.html).toContain('&nbsp;&nbsp;&nbsp;&nbsp;1 × Polo shirt · Youth S<br>&nbsp;&nbsp;&nbsp;&nbsp;1 × Kilt · 8<br>&nbsp;&nbsp;&nbsp;&nbsp;2 × Agenda');
    const placedMail = await shopEmails.placedHandler.build((await outbox()).length && await job('shop_order_new'));
    expect(placedMail.message.subject).toBe(`New order #${o.order_number}: 4 items, $79.10`);
  });
});

// ─── The counter ─────────────────────────────────────────────────────

describe('the counter', () => {
  it('sells a bundle, choosing each item\'s combination (closed shop, a draft bundle with a price is fine there)', async () => {
    const k = await kit({ onSale: false });
    const items = [kitLine(k, { quantity: 1 })];
    const none = (await expectStatus(admin('post', '/api/shop/orders/quote').send({ items: [{ variantId: k.kitV, quantity: 1 }] }), 200)).body.data;
    expect(problems(none)).toEqual([['CHOOSE_ITEMS', 'Choose a size for Polo shirt.', undefined]]);
    const q = (await expectStatus(admin('post', '/api/shop/orders/quote').send({ items }), 200)).body.data;
    expect([problems(q), q.totalCents, q.lines[0].kind, q.lines[0].parts.map((p) => p.label)]).toEqual([[null], 7910, 'bundle', ['Youth S', '8', null]]);
    const d = (await expectStatus(admin('post', '/api/shop/orders').send({
      clientKey: crypto.randomUUID(), items, buyer: { name: 'Dana Walk-in' }, handover: 'now', payment: { method: 'cash' }, expectedTotalCents: q.totalCents,
    }), 201)).body.data;
    expect([d.channel, d.status, d.payment, d.itemCount, d.handedOverCount]).toEqual(['counter', 'handed_over', 'paid', 4, 4]);
    expect(d.lines.map((l) => [l.kind, l.quantity, l.handedOver])).toEqual([['bundle', 1, 1], ['part', 1, 1], ['part', 1, 1], ['part', 2, 2]]);
    expect(d.history.map((h) => h.text)).toContain('Handed over by Office Admin: Polo shirt · Youth S, Kilt · 8, Agenda × 2');
    expect(await stockOf(k.agenda.v['One size'])).toBe(3);
    // An item's stock still counts at the counter: "Only 3 of Agenda left." (two a bundle).
    const many = (await expectStatus(admin('post', '/api/shop/orders/quote').send({ items: [kitLine(k, { quantity: 2 })] }), 200)).body.data;
    expect(problems(many)).toEqual([['LIMITED', 'Only 3 of Agenda left.', 1]]);
    void OTHER_SCHOOL;
  });
});
