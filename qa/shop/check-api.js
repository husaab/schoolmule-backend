#!/usr/bin/env node
// qa/shop/check-api.js
//
// One automated run over the whole School Shop through the real API of the
// kit's backend (slices 1 to 8): the catalogue, photos, stock, opening the
// shop, the staff preview, what guests and parents see, quotes, orders by
// card and at the office (no limit per network), the office's order tools,
// refunds, the timed jobs, the parent's shop and My orders, permissions and
// the other school, the shop's banner, the low-stock email, the hand-out
// screen, selling at the counter and the pay link, options (a product in
// sizes and colours) and limits on who can buy (grades, per student, per
// family), bundles (slice 7: one price for several items, each with its own
// choice), discounts (slice 8: staff prices, the sibling percent, codes), and
// the emails each event queues.
//
//   node qa/shop/check-api.js
//
// Needs the kit's backend running (node qa/shop/start-backend.js). Each run
// makes its own products (named "QA <run> …"), archives them at the end and
// puts the shop's settings back as it found them. Orders stay (that is
// what a shop keeps). Exit code 1 when anything FAILED.
//
// The card checks need the Stripe sandbox (qa.env) and Chrome (puppeteer,
// installed with the backend), which pays on Stripe's own page with the test
// card 4242 4242 4242 4242. Without them they say SKIPPED.

const crypto = require('crypto');
const path = require('path');
const { execFileSync } = require('child_process');
const sharp = require('sharp');
const bcrypt = require('bcrypt');
const config = require('./lib/config');
const { pool } = require('./lib/db');
const { Api, someNetwork, assertKitBackend } = require('./lib/api');
const { Report, Skip, expect, expectEqual } = require('./lib/report');
const { payOnStripePage } = require('./lib/stripePay');
const fixtures = require('./lib/fixtures');
const { photo } = fixtures;
const { SCHOOL, OTHER_SCHOOL, PEOPLE, STUDENTS, TAX, PASSWORD, person } = require('./lib/seed');

const cfg = config.load();
const api = new Api(cfg);
const db = pool(cfg);
const r = new Report('check-api', cfg.outDir);
const RUN = crypto.randomBytes(2).toString('hex');
const QA = (name) => `QA ${RUN} ${name}`;
const SLUG = SCHOOL.slug;
const pub = `/shop/public/${SLUG}`;
const money = (c) => `$${(c / 100).toFixed(2)}`;
const addedTax = (cents) => Math.round((cents * TAX.rateMilli) / 100000);
const includedTax = (cents) => cents - Math.round((cents * 100000) / (100000 + TAX.rateMilli));
const torontoDay = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });
const yesterday = () => torontoDay(new Date(Date.now() - 86400000));

const state = { products: [], otherProducts: [], orders: {}, stripe: false, chrome: true, settingsBefore: null, tempParent: null };

const q = async (text, params = []) => (await db.query(text, params)).rows;
const one = async (text, params = []) => (await q(text, params))[0] || null;
const stockOf = async (variantId) => (await one('SELECT stock_qty FROM shop_variants WHERE variant_id = $1', [variantId]))?.stock_qty;
const emailCount = async (subjectId, kind) => Number((await one('SELECT count(*)::int AS n FROM email_outbox WHERE subject_id = $1 AND kind = $2', [subjectId, kind])).n);
const emailsTo = async (subjectId, kind) => (await q('SELECT recipient_email FROM email_outbox WHERE subject_id = $1 AND kind = $2 ORDER BY recipient_email', [subjectId, kind])).map((x) => x.recipient_email);
const orderRow = async (orderId) => one('SELECT * FROM shop_orders WHERE order_id = $1', [orderId]);

// ─── Helpers that act like the website ───────────────────────────────

function upload(productId, buffer, filename, type, alt) {
  const form = new FormData();
  form.append('image', new Blob([buffer], { type }), filename);
  if (alt) form.append('alt', alt);
  return api.call('POST', `/shop/products/${productId}/images`, { form, as: 'admin' });
}

/** A product made the way the office makes one (lib/fixtures.js), remembered so the run can archive it at the end. */
async function makeProduct({ list = state.products, ...spec }) {
  const saved = await fixtures.makeProduct(api, spec);
  list.push(saved.productId);
  return saved;
}

const quote = (items, opts = {}) => api.call('POST', `${pub}/quote`, { body: { items }, ip: someNetwork(), ...opts });

/** Places an order as a guest (default) or as a signed-in parent (`as`). */
function placeOrder(items, over = {}, opts = {}) {
  const body = {
    clientKey: crypto.randomUUID(),
    items,
    buyer: { name: 'Dana Guest', email: 'dana.guest@example.com', phone: '416 555 0100' },
    student: { name: 'Sam Guest', grade: '4' },
    fulfilment: 'pickup',
    method: 'office',
    note: 'Please pack it flat.',
    ...over,
  };
  return api.call('POST', `${pub}/orders`, { body, ip: opts.ip || someNetwork(), as: opts.as });
}

/** Quotes (with the children the items name, as the website does), then orders at the quoted total. Answers { quote, res, order }. */
async function quoteAndOrder(items, over = {}, opts = {}) {
  const qr = await quote(items, { as: opts.as });
  if (qr.status !== 200) throw new Error(`quote answered ${qr.status} ${qr.message || ''}`);
  const res = await placeOrder(items, { expectedTotalCents: qr.data.totalCents, ...over }, opts);
  if (res.status !== 201) throw new Error(`order answered ${res.status} ${res.code || ''} ${res.message || ''}`);
  const row = await one('SELECT * FROM shop_orders WHERE public_token = $1', [res.data.token]);
  return { quote: qr.data, res, order: row };
}

const orderPage = (token, opts = {}) => api.call('GET', `/registration/public/payments/${token}${opts.sessionId ? `?session_id=${opts.sessionId}` : ''}`, { as: opts.as, ip: someNetwork() });

function runJob(...args) {
  return execFileSync(process.execPath, [path.join(__dirname, 'jobs.js'), ...args], { encoding: 'utf8', env: { ...process.env } }).trim();
}

// ─── The run ─────────────────────────────────────────────────────────

async function preflight() {
  r.section('Before anything: is this the kit\'s backend?');
  await assertKitBackend(cfg, db);
  r.pass('The backend on the kit\'s port uses the kit\'s database and the kit\'s sign-in', cfg.apiUrl);
  for (const p of PEOPLE) {
    await r.check(`Real sign-in works for ${p.email}`, async () => {
      await api.login(p.key);
      return `${p.what}`;
    });
  }
  const settings = await api.ok('GET', '/shop/settings', { as: 'admin' });
  state.stripe = settings.canTakeCards;
  state.settingsBefore = settings;
  r.pass('Shop settings answer', `cards ${state.stripe ? 'can' : 'can NOT'} be taken (Stripe sandbox ${state.stripe ? 'on' : 'off'})`);

  // Tidy up after earlier runs: their products go to the archive, here and at the other school.
  for (const as of ['admin', 'otherAdmin']) await fixtures.archiveEarlierRuns(api, as);
  state.startedAt = (await one('SELECT now() AS t')).t;
  // A known starting point for the shop's settings (put back at the end).
  await api.ok('PUT', '/shop/settings', {
    as: 'admin',
    body: {
      isOpen: false, name: null, intro: 'Uniforms and spirit wear, made by the QA kit.', closedMessage: 'Back in September.', whoCanOrder: 'anyone',
      offerPickup: true, offerSendHome: true, pickupNote: 'Pick up at the front office, 8 to 4.', allowOffline: true, holdDays: 7,
      notifyMode: 'each', notifyExtraEmails: ['orders@maple.example'], taxMode: 'added', lowStockAlerts: true, lowStockAt: 3, siblingPercent: null,
    },
  });
}

async function catalogue() {
  r.section('1. The catalogue (Products, photos, sizes, stock)');
  const s = await api.ok('GET', '/shop/settings', { as: 'admin' });
  await r.check('Shop settings list the school\'s tax rates', async () => {
    const hst = s.taxRates.find((t) => t.name === TAX.name);
    expect(hst && hst.rateMilli === TAX.rateMilli, `no ${TAX.name} 13% in ${JSON.stringify(s.taxRates)}`);
    expect(s.displayName === `${SCHOOL.name} Shop`, `display name is "${s.displayName}"`);
    return `${hst.name} 13%, shop called "${s.displayName}"`;
  });

  // Categories
  let catId;
  await r.check('Categories: add, a duplicate refused, rename, reorder, remove', async () => {
    const created = await api.call('POST', '/shop/categories', { body: { name: QA('Uniforms') }, as: 'admin' });
    expectEqual(created.status, 201, 'adding a category');
    catId = created.data.find((c) => c.name === QA('Uniforms')).categoryId;
    const dup = await api.call('POST', '/shop/categories', { body: { name: QA('uniforms').toLowerCase() }, as: 'admin' });
    expect(dup.status === 409 && /already have a category/.test(dup.message), `duplicate answered ${dup.status} "${dup.message}"`);
    const spare = await api.ok('POST', '/shop/categories', { body: { name: QA('Spare') }, as: 'admin' });
    const spareId = spare.find((c) => c.name === QA('Spare')).categoryId;
    const renamed = await api.ok('PATCH', `/shop/categories/${spareId}`, { body: { name: QA('Spare 2') }, as: 'admin' });
    expect(renamed.some((c) => c.name === QA('Spare 2')), 'rename not seen');
    const ordered = await api.ok('PUT', '/shop/categories/order', { body: { categoryIds: [spareId, catId] }, as: 'admin' });
    const ids = ordered.map((c) => c.categoryId);
    expect(ids.indexOf(spareId) < ids.indexOf(catId), 'reorder not kept');
    const after = await api.ok('DELETE', `/shop/categories/${spareId}`, { as: 'admin' });
    expect(!after.some((c) => c.categoryId === spareId), 'still there after removing');
    return `"${dup.message}"`;
  });

  // A scratch product for the rules
  const scratch = await api.ok('POST', '/shop/products', { body: { name: QA('Scratch') }, as: 'admin' });
  state.products.push(scratch.productId);
  const sp = `/shop/products/${scratch.productId}`;
  await r.check('A new product is a draft with one size, "One size", and says what it needs', async () => {
    expectEqual(scratch.status, 'draft', 'status');
    expectEqual(scratch.variants.map((v) => v.label), ['One size'], 'sizes');
    expect(scratch.saleProblems[0] === 'Give it a price.', `problems: ${JSON.stringify(scratch.saleProblems)}`);
    return scratch.saleProblems.join(' ');
  });
  await r.check('Putting it on sale too early is refused (NOT_READY)', async () => {
    const res = await api.call('POST', `${sp}/status`, { body: { status: 'active' }, as: 'admin' });
    expect(res.status === 400 && res.code === 'NOT_READY' && res.data.problems.includes('Give it a price.'), `answered ${res.status} ${res.code} ${JSON.stringify(res.data)}`);
    return res.message;
  });
  await r.check('Bad details are refused: price, date, category, name', async () => {
    const price = await api.call('PATCH', sp, { body: { priceCents: 10 }, as: 'admin' });
    expect(price.status === 400 && price.message === 'Enter a price between $0.50 and $10,000.00.', `price: ${price.status} ${price.message}`);
    const date = await api.call('PATCH', sp, { body: { orderBy: '2026-02-30' }, as: 'admin' });
    expect(date.status === 400, `date: ${date.status}`);
    const cat = await api.call('PATCH', sp, { body: { categoryId: crypto.randomUUID() }, as: 'admin' });
    expect(cat.status === 400, `category: ${cat.status}`);
    const name = await api.call('PATCH', sp, { body: { name: '' }, as: 'admin' });
    expect(name.status === 400, `name: ${name.status}`);
    return `"${price.message}"`;
  });
  let scratchSaved;
  await r.check('Details and sizes are saved (own prices, stock counted or not, a duplicate size name refused)', async () => {
    await api.ok('PATCH', sp, { body: { priceCents: 600000, description: 'A product for checking the rules.', categoryId: catId, taxRateId: TAX.taxRateId, maxPerOrder: 5 }, as: 'admin' });
    const dup = await api.call('PUT', `${sp}/variants`, { body: { hasSizes: true, variants: [{ label: 'Tall', priceCents: null, stockQty: null, hidden: false }, { label: 'tall', priceCents: null, stockQty: null, hidden: false }] }, as: 'admin' });
    expect(dup.status === 400 && /two sizes called/.test(dup.message), `duplicate sizes: ${dup.status} ${dup.message}`);
    scratchSaved = await api.ok('PUT', `${sp}/variants`, { body: { hasSizes: true, variants: [{ label: 'Tall', priceCents: null, stockQty: 26, hidden: false }, { label: 'Short', priceCents: 550000, stockQty: null, hidden: false }] }, as: 'admin' });
    const tall = scratchSaved.variants.find((v) => v.label === 'Tall');
    const short = scratchSaved.variants.find((v) => v.label === 'Short');
    expectEqual([tall.effectivePriceCents, tall.stockQty, short.effectivePriceCents, short.stockQty], [600000, 26, 550000, null], 'prices and stock');
    expectEqual(scratchSaved.priceRange, { minCents: 550000, maxCents: 600000 }, 'price range');
    expect(scratchSaved.tax && scratchSaved.tax.name === TAX.name, 'tax not shown on the product');
    expect(scratchSaved.categoryName === QA('Uniforms'), `category is ${scratchSaved.categoryName}`);
    return `"${dup.message}"`;
  });
  const tallId = scratchSaved.variants.find((v) => v.label === 'Tall').variantId;

  // Photos
  await r.check('Photos: a big JPEG becomes a 1600px WebP and a 480px thumbnail, served from the kit\'s disk', async () => {
    const res = await upload(scratch.productId, await photo(3000, 2000, '#1e88a8'), 'front.jpg', 'image/jpeg', 'Front of it');
    expectEqual(res.status, 201, 'upload');
    const img = res.data.images[0];
    expectEqual(img.alt, 'Front of it', 'alt text');
    const sizes = [];
    for (const u of [img.url, img.thumbUrl]) {
      const got = await fetch(u);
      expect(got.ok && /webp/.test(got.headers.get('content-type') || ''), `${u} answered ${got.status} ${got.headers.get('content-type')}`);
      const meta = await sharp(Buffer.from(await got.arrayBuffer())).metadata();
      sizes.push(`${meta.width}x${meta.height}`);
    }
    expectEqual(sizes, ['1600x1067', '480x320'], 'sizes');
    return sizes.join(' and ');
  });
  await r.check('Photos: a PNG is taken; a text file, a fake JPEG and one over 8 MB are refused', async () => {
    const png = await upload(scratch.productId, await photo(600, 900, '#f5a623', 'png'), 'back.png', 'image/png');
    expectEqual(png.status, 201, 'PNG');
    const text = await upload(scratch.productId, Buffer.from('not a photo'), 'notes.txt', 'text/plain');
    expect(text.status === 400 && text.message === 'Use a JPEG, PNG or WebP photo.', `text file: ${text.status} ${text.message}`);
    const fake = await upload(scratch.productId, Buffer.from('not a photo at all'), 'fake.jpg', 'image/jpeg');
    expect(fake.status === 400, `fake JPEG: ${fake.status} ${fake.message}`);
    const big = await upload(scratch.productId, crypto.randomBytes(9 * 1024 * 1024), 'huge.jpg', 'image/jpeg');
    expect(big.status === 413 && big.message === 'That photo is over 8 MB.', `9 MB: ${big.status} ${big.message}`);
    return `"${text.message}" / "${big.message}"`;
  });
  await r.check('Photos: up to 6, then "A product can have up to 6 photos."; reorder, alt text, remove', async () => {
    let p = await api.ok('GET', sp, { as: 'admin' });
    for (let i = p.images.length; i < 6; i += 1) await upload(scratch.productId, await photo(300, 300, '#2bb3a0'), `${i}.jpg`, 'image/jpeg');
    const seventh = await upload(scratch.productId, await photo(300, 300, '#000000'), '7.jpg', 'image/jpeg');
    expect(seventh.status === 409 && seventh.message === 'A product can have up to 6 photos.', `7th: ${seventh.status} ${seventh.message}`);
    p = await api.ok('GET', sp, { as: 'admin' });
    const [a, b] = p.images;
    p = await api.ok('PUT', `${sp}/images/order`, { body: { imageIds: [b.imageId, a.imageId, ...p.images.slice(2).map((i) => i.imageId)] }, as: 'admin' });
    expectEqual(p.images[0].imageId, b.imageId, 'the cover after reordering');
    p = await api.ok('PATCH', `${sp}/images/${b.imageId}`, { body: { alt: 'The back' }, as: 'admin' });
    expectEqual(p.images[0].alt, 'The back', 'alt text');
    p = await api.ok('DELETE', `${sp}/images/${a.imageId}`, { as: 'admin' });
    expectEqual(p.images.length, 5, 'photos after removing one');
    const gone = await fetch(a.url);
    expectEqual(gone.status, 404, 'the removed photo\'s file');
    return '6 kept, the 7th refused, the removed file answers 404';
  });

  await r.check('On sale; an edit that would break the sale is refused (WOULD_BREAK_SALE)', async () => {
    const on = await api.ok('POST', `${sp}/status`, { body: { status: 'active' }, as: 'admin' });
    expectEqual(on.status, 'active', 'status');
    const broke = await api.call('PATCH', sp, { body: { priceCents: null }, as: 'admin' });
    expect(broke.status === 400 && broke.code === 'WOULD_BREAK_SALE', `answered ${broke.status} ${broke.code}`);
    return `"${broke.message}"`;
  });

  // Stock
  await r.check('Stock: below zero is refused with what is left', async () => {
    const res = await api.call('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'add', quantity: -30, reason: 'correction' }, as: 'admin' });
    expect(res.status === 409 && res.message === 'That would take it below zero. It has 26.', `answered ${res.status} "${res.message}"`);
    return `"${res.message}"`;
  });
  await r.check('Stock: five adjustments at once (each -6 from 26): four go through, one is refused, none is lost', async () => {
    const all = await Promise.all([1, 2, 3, 4, 5].map(() => api.call('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'add', quantity: -6, reason: 'correction', note: 'At once' }, as: 'admin' })));
    const codes = all.map((x) => x.status).sort();
    expectEqual(codes, [200, 200, 200, 200, 409], 'answers');
    expectEqual(await stockOf(tallId), 2, 'stock left');
    return `answers ${codes.join(',')}, 2 left`;
  });
  await r.check('Stock: a delivery, a count, stop counting, and counting again from 0; history newest first', async () => {
    const add = await api.ok('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'add', quantity: 24, reason: 'delivery', note: 'Fall delivery' }, as: 'admin' });
    expectEqual([add.row.stockQty, add.movement.delta, add.movement.reason], [26, 24, 'delivery'], 'delivery');
    const set = await api.ok('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'set', quantity: 40, reason: 'count' }, as: 'admin' });
    expectEqual(set.row.stockQty, 40, 'after a count');
    const untrack = await api.ok('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'untrack', reason: 'correction' }, as: 'admin' });
    expectEqual(untrack.row.stockQty, null, 'stopped counting');
    const again = await api.ok('POST', '/shop/stock/adjust', { body: { variantId: tallId, mode: 'add', quantity: 5, reason: 'delivery' }, as: 'admin' });
    expectEqual(again.row.stockQty, 5, 'counting again');
    const hist = await api.ok('GET', `/shop/stock/${tallId}/history`, { as: 'admin' });
    expectEqual(hist[0].resultingQty, 5, 'newest first');
    expect(hist[0].userName === 'Sara Ahmed', `who: ${hist[0].userName}`);
    return hist.slice(0, 5).map((h) => `${h.reason} ${h.delta}→${h.resultingQty ?? '-'}`).join(' | ');
  });
  await r.check('Stock list and the summary answer', async () => {
    const rows = await api.ok('GET', '/shop/stock', { as: 'admin' });
    expect(rows.some((x) => x.variantId === tallId), 'scratch size not in the stock list');
    const summary = await api.ok('GET', '/shop/summary', { as: 'admin' });
    expect(['active', 'draft', 'archived'].every((k) => Number.isInteger(summary.products[k])), 'product counts');
    expect(Number.isInteger(summary.lowStock) && Number.isInteger(summary.soldOut) && Number.isInteger(summary.newOrders), 'low, sold out, new orders');
    expect(summary.shop && summary.shop.path === `/${SLUG}/shop`, `shop: ${JSON.stringify(summary.shop)}`);
    return `on sale ${summary.products.active}, low ${summary.lowStock}, sold out ${summary.soldOut}, new orders ${summary.newOrders}`;
  });

  await r.check('Duplicate (a draft copy: sizes and prices, no stock counted, no photos), archive, restore, delete', async () => {
    const copy = await api.call('POST', `${sp}/duplicate`, { as: 'admin' });
    expectEqual(copy.status, 201, 'duplicate');
    state.products.push(copy.data.productId);
    expectEqual([copy.data.name, copy.data.status, copy.data.images.length], [`Copy of ${QA('Scratch')}`, 'draft', 0], 'the copy');
    expect(copy.data.variants.every((v) => v.stockQty === null), 'stock counted on the copy');
    const cp = `/shop/products/${copy.data.productId}`;
    expectEqual((await api.ok('POST', `${cp}/status`, { body: { status: 'archived' }, as: 'admin' })).status, 'archived', 'archive');
    expectEqual((await api.ok('POST', `${cp}/status`, { body: { status: 'draft' }, as: 'admin' })).status, 'draft', 'restore');
    const bad = await api.call('POST', `${cp}/status`, { body: { status: 'sideways' }, as: 'admin' });
    expectEqual(bad.status, 400, 'a status that doesn\'t exist');
    const del = await api.ok('DELETE', cp, { as: 'admin' });
    expectEqual(del, { deleted: true }, 'delete');
    expectEqual((await api.call('GET', cp, { as: 'admin' })).status, 404, 'after deleting');
    return `"${copy.data.name}"`;
  });

  // The products the rest of the run uses.
  const polo = await makeProduct({
    name: QA('Polo shirt, navy'), priceCents: 2800, taxRateId: TAX.taxRateId, extra: { categoryId: catId, maxPerOrder: 10 },
    variants: [
      { label: 'Youth XS', priceCents: null, stockQty: 0, hidden: false },
      { label: 'Youth S', priceCents: null, stockQty: 10, hidden: false },
      { label: 'Youth M', priceCents: null, stockQty: 2, hidden: false },
      { label: 'Adult L', priceCents: 3200, stockQty: null, hidden: false },
      { label: 'Old size', priceCents: null, stockQty: 4, hidden: true },
    ],
  });
  const agenda = await makeProduct({ name: QA('Agenda'), priceCents: 1200, variants: [{ label: 'One size', priceCents: null, stockQty: 50, hidden: false }], extra: { whoCanOrder: 'families', maxPerOrder: 3 } });
  const trip = await makeProduct({ name: QA('Field trip T-shirt'), priceCents: 1500, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }] });
  await api.ok('PATCH', `/shop/products/${trip.productId}`, { body: { orderBy: yesterday(), availabilityNote: 'Ordered for the trip' }, as: 'admin' });
  const bottle = await makeProduct({ name: QA('Water bottle'), priceCents: 1000, taxRateId: TAX.taxRateId, variants: [{ label: 'One size', priceCents: null, stockQty: 1, hidden: false }] });
  const hoodie = await makeProduct({
    name: QA('Spirit hoodie'), priceCents: 3500, variants: [
      { label: 'Youth S', priceCents: null, stockQty: 0, hidden: false },
      { label: 'Youth M', priceCents: null, stockQty: 6, hidden: false },
      { label: 'Youth L', priceCents: null, stockQty: 6, hidden: false },
      { label: 'Adult M', priceCents: 4500, stockQty: 6, hidden: false },
    ],
  });
  Object.assign(state, { polo, agenda, trip, bottle, hoodie, scratch: { productId: scratch.productId, tallId } });

  await r.check('Products list: filters, search, counts, the shop\'s link; reorder two products', async () => {
    const list = await api.ok('GET', `/shop/products?status=active&q=${encodeURIComponent(QA(''))}`, { as: 'admin' });
    const names = list.products.map((p) => p.name);
    for (const p of [polo, agenda, trip, bottle, hoodie]) expect(names.includes(p.name), `${p.name} not listed`);
    expect(list.products.every((p) => p.status === 'active'), 'a product that isn\'t on sale is in the On sale tab');
    expect(['active', 'draft', 'archived'].every((k) => Number.isInteger(list.counts[k])), 'counts');
    expectEqual(list.shop.path, `/${SLUG}/shop`, 'shop path');
    const swapped = await api.ok('PUT', '/shop/products/order', { body: { productIds: [agenda.productId, polo.productId] }, as: 'admin' });
    const ids = swapped.products.map((p) => p.productId);
    expect(ids.indexOf(agenda.productId) < ids.indexOf(polo.productId), 'reorder not kept');
    await api.ok('PUT', '/shop/products/order', { body: { productIds: [polo.productId, agenda.productId] }, as: 'admin' });
    return `${list.products.length} on sale match "QA ${RUN}"; counts ${JSON.stringify(list.counts)}`;
  });
}

async function opening() {
  r.section('2. Shop settings and opening the shop');
  // The other school's shop: the "can't open" rules (it has no Stripe).
  await api.ok('PUT', '/shop/settings', { as: 'otherAdmin', body: { isOpen: false, allowOffline: true } });
  await r.check('Opening with nothing on sale is refused (CANT_OPEN), other school', async () => {
    const res = await api.call('PUT', '/shop/settings', { body: { isOpen: true }, as: 'otherAdmin' });
    expect(res.status === 409 && res.code === 'CANT_OPEN', `answered ${res.status} ${res.code}`);
    expectEqual(res.data.problems, ['Put at least one product on sale first.'], 'problems');
    return `"${res.message}"`;
  });
  await r.check('With no cards and paying at the office off: both problems, and a product can\'t go on sale', async () => {
    await api.ok('PUT', '/shop/settings', { body: { allowOffline: false }, as: 'otherAdmin' });
    const res = await api.call('PUT', '/shop/settings', { body: { isOpen: true }, as: 'otherAdmin' });
    expect(res.status === 409 && res.data.problems.length === 2 && /way to be paid/.test(res.data.problems[1]), `answered ${res.status} ${JSON.stringify(res.data)}`);
    const p = await makeProduct({ name: QA('Cedar cap'), priceCents: 1800, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }], as: 'otherAdmin', onSale: false, list: state.otherProducts });
    const refused = await api.call('POST', `/shop/products/${p.productId}/status`, { body: { status: 'active' }, as: 'otherAdmin' });
    expect(refused.status === 400 && refused.code === 'NOT_READY' && /way to be paid/.test(refused.message), `put on sale: ${refused.status} ${refused.message}`);
    state.cedarCap = p;
    return `"${res.data.problems[1]}"`;
  });
  await r.check('While open without cards, paying at the office can\'t be turned off (NO_WAY_TO_PAY)', async () => {
    await api.ok('PUT', '/shop/settings', { body: { allowOffline: true }, as: 'otherAdmin' });
    await api.ok('POST', `/shop/products/${state.cedarCap.productId}/status`, { body: { status: 'active' }, as: 'otherAdmin' });
    const opened = await api.ok('PUT', '/shop/settings', { body: { isOpen: true }, as: 'otherAdmin' });
    expect(opened.isOpen, 'did not open');
    const res = await api.call('PUT', '/shop/settings', { body: { allowOffline: false }, as: 'otherAdmin' });
    expect(res.status === 409 && res.code === 'NO_WAY_TO_PAY', `answered ${res.status} ${res.code}`);
    return `"${res.message}"`;
  });
  await r.check('Settings refuse bad values (extra emails, no way to get it, hold days, a long name)', async () => {
    const email = await api.call('PUT', '/shop/settings', { body: { notifyExtraEmails: ['ok@maple.example', 'not-an-email'] }, as: 'admin' });
    expect(email.status === 400 && /not-an-email/.test(email.message), `emails: ${email.status} ${email.message}`);
    const neither = await api.call('PUT', '/shop/settings', { body: { offerPickup: false, offerSendHome: false }, as: 'admin' });
    expect(neither.status === 400 && neither.message === 'Choose at least one way for families to get their order.', `neither: ${neither.status} ${neither.message}`);
    const hold = await api.call('PUT', '/shop/settings', { body: { holdDays: 0 }, as: 'admin' });
    expectEqual(hold.status, 400, 'hold days 0');
    const long = await api.call('PUT', '/shop/settings', { body: { name: 'x'.repeat(81) }, as: 'admin' });
    expectEqual(long.status, 400, 'an 81-character name');
    return `"${email.message}"`;
  });
  await r.check('The office opens the test school\'s shop', async () => {
    const s = await api.ok('PUT', '/shop/settings', { body: { isOpen: true }, as: 'office' });
    expect(s.isOpen && s.shopPath === `/${SLUG}/shop` && s.productsOnSale >= 5, `open ${s.isOpen}, path ${s.shopPath}, on sale ${s.productsOnSale}`);
    return `${s.shopPath}, ${s.productsOnSale} on sale`;
  });
  await r.check('The QR code for the shop\'s link', async () => {
    const qr = await api.ok('GET', '/shop/settings/qr', { as: 'office' });
    expect(/<svg/.test(qr.svg) && qr.url.endsWith(`/${SLUG}/shop`), `svg ${qr.svg.slice(0, 20)} url ${qr.url}`);
    return qr.url;
  });
}

async function storefront() {
  r.section('3. What families see (the public shop, the staff preview)');
  const { polo, agenda, trip, bottle } = state;
  const guest = await api.ok('GET', pub, { ip: someNetwork() });
  const find = (shop, p) => shop.products.find((x) => x.productId === p.productId);
  await r.check('A guest sees the open shop and its products on sale', async () => {
    expect(guest.open && guest.canTakeOrders && !guest.preview, `open ${guest.open}, canTakeOrders ${guest.canTakeOrders}, preview ${guest.preview}`);
    expect(!guest.viewer.signedIn && guest.viewer.ordersPath === null, `viewer ${JSON.stringify(guest.viewer)}`);
    expectEqual([guest.schoolName, guest.name], [SCHOOL.name, `${SCHOOL.name} Shop`], 'names');
    expect(guest.paying.office === true && guest.paying.card === state.stripe && guest.paying.holdDays === 7, `paying ${JSON.stringify(guest.paying)}`);
    return `${guest.products.length} products, paying ${JSON.stringify(guest.paying)}`;
  });
  await r.check('Sizes: hidden ones left out, sold out, "only 2 left", no stock number above 3 anywhere', async () => {
    const p = find(guest, polo);
    const labels = p.variants.map((v) => v.label);
    expect(!labels.includes('Old size'), 'the hidden size is shown');
    const by = Object.fromEntries(p.variants.map((v) => [v.label, v]));
    expectEqual([by['Youth XS'].stock, by['Youth XS'].maxQuantity], ['out', 0], 'Youth XS');
    expectEqual([by['Youth M'].stock, by['Youth M'].left], ['low', 2], 'Youth M');
    expectEqual([by['Youth S'].stock, by['Youth S'].left, by['Youth S'].maxQuantity], ['in', null, 10], 'Youth S');
    expectEqual([by['Adult L'].stock, by['Adult L'].priceCents], ['in', 3200], 'Adult L');
    expectEqual(p.priceRange, { minCents: 2800, maxCents: 3200 }, 'price range');
    const text = JSON.stringify(guest);
    expect(!/"stockQty"/.test(text) && !/"left":([4-9]|\d\d)/.test(text), 'a stock number above 3 is in the public answer');
    return labels.join(', ');
  });
  await r.check('Families-only, ordering closed and sold out are marked for a guest', async () => {
    expectEqual(find(guest, agenda).blocked, 'sign_in', 'families-only agenda');
    expectEqual(find(guest, trip).blocked, 'closed', 'order-by date passed');
    expectEqual(find(guest, polo).blocked, null, 'polo');
    return 'sign_in, closed';
  });
  await r.check('A signed-in parent: her name, her two children, families-only can be ordered, My orders link', async () => {
    const shop = await api.ok('GET', pub, { as: 'parent', ip: someNetwork() });
    expect(shop.viewer.signedIn && shop.viewer.email === person('parent').email, `viewer ${JSON.stringify(shop.viewer)}`);
    expectEqual(shop.viewer.children.map((c) => c.name).sort(), ['Noor Haddad', 'Zayd Haddad'], 'children');
    expectEqual(shop.viewer.ordersPath, '/parent/shop', 'ordersPath');
    expectEqual(find(shop, agenda).blocked, null, 'agenda for a parent');
    return shop.viewer.children.map((c) => `${c.name} (${c.grade})`).join(', ');
  });
  await r.check('Staff aren\'t a signed-in family (staff of this school are staff: slice 8); another school\'s people are guests', async () => {
    const asAdmin = await api.ok('GET', pub, { as: 'admin', ip: someNetwork() });
    const asOther = await api.ok('GET', pub, { as: 'otherAdmin', ip: someNetwork() });
    expect(!asAdmin.viewer.signedIn && asAdmin.viewer.ordersPath === null && !asAdmin.preview && asAdmin.viewer.staff === true, `admin viewer ${JSON.stringify(asAdmin.viewer)}`);
    expect(!asOther.viewer.signedIn && asOther.viewer.staff === false, 'other school admin is signed in or staff here');
    return 'viewer.signedIn false; staff true here, false at the other school';
  });
  await r.check('The whole shop set to families only: a guest sees "Sign in to order" on everything', async () => {
    await api.ok('PUT', '/shop/settings', { body: { whoCanOrder: 'families' }, as: 'admin' });
    try {
      const shop = await api.ok('GET', pub, { ip: someNetwork() });
      const ours = shop.products.filter((p) => p.name.startsWith(QA('')) && p.productId !== trip.productId);
      expect(ours.length > 0 && ours.every((p) => p.blocked === 'sign_in'), `blocked: ${ours.map((p) => p.blocked).join(',')}`);
      const qr = await quote([{ variantId: polo.v['Youth S'], quantity: 1 }]);
      expectEqual(qr.data.lines[0].problem && qr.data.lines[0].problem.code, 'SIGN_IN', 'quote problem');
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { whoCanOrder: 'anyone' }, as: 'admin' });
    }
  });
  await r.check('Closed: a guest sees only the name and the closed message; the office can preview it; nobody can order', async () => {
    await api.ok('PUT', '/shop/settings', { body: { isOpen: false }, as: 'admin' });
    try {
      const shut = await api.ok('GET', pub, { ip: someNetwork() });
      expect(!shut.open && shut.products.length === 0 && shut.closedMessage === 'Back in September.' && !shut.preview, `guest: open ${shut.open}, ${shut.products.length} products, "${shut.closedMessage}"`);
      for (const who of ['admin', 'office']) {
        const preview = await api.ok('GET', pub, { as: who, ip: someNetwork() });
        expect(preview.preview && !preview.open && !preview.canTakeOrders && preview.products.length > 0, `${who}: preview ${preview.preview}, ${preview.products.length} products`);
      }
      const teacher = await api.ok('GET', pub, { as: 'teacher', ip: someNetwork() });
      expect(!teacher.preview && teacher.products.length === 0, 'a teacher without Shop gets the preview');
      const qp = await quote([{ variantId: polo.v['Youth S'], quantity: 1 }], { as: 'admin' });
      expectEqual(qp.status, 200, 'a quote in the preview');
      const qg = await quote([{ variantId: polo.v['Youth S'], quantity: 1 }]);
      expectEqual([qg.status, qg.code], [403, 'SHOP_CLOSED'], 'a guest\'s quote while closed');
      const ord = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { expectedTotalCents: 3164 }, { as: 'admin' });
      expectEqual([ord.status, ord.code], [403, 'SHOP_CLOSED'], 'an order while closed');
      return `"${ord.message}"`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { isOpen: true }, as: 'admin' });
    }
  });
  await r.check('An unknown link name answers "School not found"', async () => {
    const res = await api.call('GET', '/shop/public/no-such-school-qa', { ip: someNetwork() });
    expect(res.status === 404 && res.message === 'School not found', `answered ${res.status} ${res.message}`);
  });
  void bottle;
}

async function quotes() {
  r.section('4. Quotes (pricing a cart, and every problem)');
  const { polo, agenda, trip } = state;
  await r.check('A cart is priced from the catalogue, tax added on top', async () => {
    const res = await quote([{ variantId: polo.v['Youth S'], quantity: 2 }, { variantId: polo.v['Adult L'], quantity: 1 }]);
    const d = res.data;
    const tax = addedTax(5600) + addedTax(3200);
    expectEqual([d.subtotalCents, d.taxCents, d.totalCents, d.canOrder], [8800, tax, 8800 + tax, true], 'subtotal, tax, total, canOrder');
    expectEqual(d.taxSummary.map((t) => [t.name, t.included]), [[TAX.name, false]], 'tax summary');
    return `${money(d.subtotalCents)} + ${money(d.taxCents)} = ${money(d.totalCents)}`;
  });
  await r.check('The same size twice is one line', async () => {
    const res = await quote([{ variantId: polo.v['Youth S'], quantity: 1 }, { variantId: polo.v['Youth S'], quantity: 2 }]);
    expectEqual(res.data.lines.map((l) => l.quantity), [3], 'lines');
  });
  await r.check('Tax included in the price (the shop\'s setting)', async () => {
    await api.ok('PUT', '/shop/settings', { body: { taxMode: 'included' }, as: 'admin' });
    try {
      const d = (await quote([{ variantId: polo.v['Youth S'], quantity: 1 }])).data;
      expectEqual([d.subtotalCents, d.taxCents, d.totalCents, d.taxSummary[0].included], [2800, includedTax(2800), 2800, true], 'subtotal, tax, total, included');
      return `${money(d.totalCents)} with ${money(d.taxCents)} HST included`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { taxMode: 'added' }, as: 'admin' });
    }
  });
  await r.check('Every problem, in place: limited by stock, sign in, gone, hidden, sold out, closed', async () => {
    const res = await quote([
      { variantId: polo.v['Youth M'], quantity: 3 },
      { variantId: agenda.v['One size'], quantity: 1 },
      { variantId: polo.v['Old size'], quantity: 1 },
      { variantId: crypto.randomUUID(), quantity: 1 },
      { variantId: polo.v['Youth XS'], quantity: 1 },
      { variantId: trip.v['One size'], quantity: 1 },
    ]);
    const p = res.data.lines.map((l) => l.problem);
    expectEqual(p.map((x) => x && x.code), ['LIMITED', 'SIGN_IN', 'GONE', 'GONE', 'SOLD_OUT', 'CLOSED'], 'codes');
    expectEqual(p.map((x) => x.message), ['Only 2 left.', 'Sign in to order this.', 'This item is no longer in the shop.', 'This item is no longer in the shop.', 'Sold out.', 'Ordering has closed for this.'], 'messages');
    expectEqual(p[0].availableQuantity, 2, 'what to lower it to');
    expect(res.data.canOrder === false && res.data.totalCents === 0, `canOrder ${res.data.canOrder}, total ${res.data.totalCents}`);
    return p.map((x) => x.code).join(', ');
  });
  await r.check('The product\'s own limit: "You can order up to 3 of these." (a parent, the agenda)', async () => {
    const res = await quote([{ variantId: agenda.v['One size'], quantity: 4 }], { as: 'parent' });
    const pr = res.data.lines[0].problem;
    expect(pr && pr.code === 'LIMITED' && pr.message === 'You can order up to 3 of these.' && pr.availableQuantity === 3, `problem ${JSON.stringify(pr)}`);
    return `"${pr.message}"`;
  });
  await r.check('A cart over $10,000 is refused', async () => {
    const res = await quote([{ variantId: state.scratch.tallId, quantity: 2 }]);
    expectEqual(res.status, 400, 'answer');
    return `"${res.message}"`;
  });
}

async function orders() {
  r.section('5. Placing orders (at the office and by card)');
  const { polo, agenda, bottle, hoodie } = state;
  const items = [{ variantId: polo.v['Youth S'], quantity: 2 }, { variantId: polo.v['Adult L'], quantity: 1 }];
  const tax = addedTax(5600) + addedTax(3200);
  const total = 8800 + tax;

  await r.check('The total the family saw must match, or nothing is saved and the fresh quote comes back (CART_CHANGED)', async () => {
    const res = await placeOrder(items, { expectedTotalCents: 1 });
    expect(res.status === 409 && res.code === 'CART_CHANGED' && res.data.quote.totalCents === total, `answered ${res.status} ${res.code}`);
    return `"${res.message}"`;
  });

  let o1;
  await r.check('A guest orders to pay at the office: the number, the stock taken, the lines and the charge saved', async () => {
    const before = await stockOf(polo.v['Youth S']);
    const key = crypto.randomUUID();
    const res = await placeOrder(items, { expectedTotalCents: total, clientKey: key });
    expect(res.status === 201 && res.data.method === 'office' && res.data.payment === null && res.data.payPath === `/pay/${res.data.token}`, `answered ${res.status} ${JSON.stringify(res.data)}`);
    o1 = await one('SELECT * FROM shop_orders WHERE public_token = $1', [res.data.token]);
    state.orders.o1 = o1;
    expect(o1.order_number >= 1001 && o1.status === 'new' && o1.total_cents === total && o1.tax_cents === tax, `order row ${o1.order_number} ${o1.status} ${o1.total_cents}`);
    expect(o1.hold_until && Math.abs(new Date(o1.hold_until) - Date.now() - 7 * 86400000) < 120000, 'held for 7 days');
    expectEqual(await stockOf(polo.v['Youth S']), before - 2, 'Youth S stock');
    const moves = await q('SELECT reason, delta FROM shop_stock_movements WHERE order_id = $1', [o1.order_id]);
    expectEqual(moves.map((m) => [m.reason, m.delta]), [['order', -2]], 'stock movements (Adult L isn\'t counted)');
    const lines = await q('SELECT product_name, variant_label, quantity, unit_price_cents, tax_cents, tax_name FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [o1.order_id]);
    expectEqual(lines.map((l) => [l.variant_label, l.quantity, l.unit_price_cents, l.tax_name]), [['Youth S', 2, 2800, TAX.name], ['Adult L', 1, 3200, TAX.name]], 'order lines');
    const charge = await one('SELECT * FROM charges WHERE shop_order_id = $1', [o1.order_id]);
    expect(charge && charge.source_type === 'shop_order' && charge.amount_cents === total && charge.status === 'unpaid' && charge.description === `${SCHOOL.name} Shop order #${o1.order_number}`, `charge ${JSON.stringify(charge && { s: charge.source_type, a: charge.amount_cents, d: charge.description })}`);
    const clines = await q('SELECT quantity, unit_amount_cents, label FROM charge_lines WHERE charge_id = $1 ORDER BY sort_order', [charge.charge_id]);
    expectEqual(clines.map((l) => [l.quantity, l.unit_amount_cents]), [[2, 2800], [1, 3200]], 'charge lines');
    const again = await placeOrder(items, { expectedTotalCents: total, clientKey: key });
    expect(again.status === 200 && again.data.orderNumber === o1.order_number, `the same request again answered ${again.status} #${again.data && again.data.orderNumber}`);
    expectEqual(Number((await one('SELECT count(*)::int AS n FROM shop_orders WHERE client_key = $1', [key])).n), 1, 'orders with that key');
    return `#${o1.order_number}, ${money(total)}; the same request again answered 200 with #${again.data.orderNumber}`;
  });
  await r.check('Its emails: the receipt to the family, the new-order email to Shop holders and the extra address', async () => {
    expectEqual(await emailCount(o1.order_id, 'shop_order_received'), 1, 'receipt');
    const to = await emailsTo(o1.order_id, 'shop_order_new');
    expectEqual(to, ['nadia.shop@maple.example', 'orders@maple.example', 'sara.admin@maple.example'], 'new-order recipients (Finance and the teacher get none)');
    return to.join(', ');
  });
  await r.check('The family\'s order page', async () => {
    const page = await orderPage(o1.public_token);
    const o = page.data.order;
    expect(page.status === 200 && o.orderNumber === o1.order_number && o.status === 'new' && o.method === 'office' && o.fulfilment === 'pickup', `page ${page.status} ${JSON.stringify(o && { n: o.orderNumber, s: o.status })}`);
    expect(o.holdUntil && o.pickupNote === 'Pick up at the front office, 8 to 4.' && o.studentName === 'Sam Guest' && o.items.length === 2 && o.mine === false, `holdUntil ${o.holdUntil}, pickupNote ${o.pickupNote}, student ${o.studentName}, mine ${o.mine}`);
    expect(page.data.balanceCents === total && o.shopPath === `/${SLUG}/shop`, `balance ${page.data.balanceCents}`);
    return `"${page.data.formTitle}", ${o.items.map((i) => `${i.quantity}× ${i.sizeLabel}`).join(', ')}, ${money(page.data.balanceCents)} to pay`;
  });

  await r.check('A parent orders for her two children (each line names a child), sent home', async () => {
    const shop = await api.ok('GET', pub, { as: 'parent', ip: someNetwork() });
    const noor = shop.viewer.children.find((c) => c.name === 'Noor Haddad');
    const zayd = shop.viewer.children.find((c) => c.name === 'Zayd Haddad');
    const placed = await quoteAndOrder(
      [{ variantId: agenda.v['One size'], quantity: 2, studentId: noor.studentId }, { variantId: polo.v['Youth S'], quantity: 1, studentId: zayd.studentId }],
      { buyer: { name: 'Layla Haddad', email: person('parent').email }, student: undefined, fulfilment: 'send_home', note: null },
      { as: 'parent' },
    );
    state.orders.o2 = placed.order;
    const lines = await q('SELECT student_name FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [placed.order.order_id]);
    expectEqual(lines.map((l) => l.student_name), ['Noor Haddad', 'Zayd Haddad'], 'children on the lines');
    expectEqual(placed.order.parent_user_id, person('parent').userId, 'the order is the parent\'s');
    return `#${placed.order.order_number}, ${money(placed.order.total_cents)}`;
  });
  await r.check('A parent with one child: a line without a child is that child\'s', async () => {
    const placed = await quoteAndOrder([{ variantId: agenda.v['One size'], quantity: 1 }], { buyer: { name: 'Karim Saleh', email: person('parent2').email }, student: undefined }, { as: 'parent2' });
    state.orders.o3 = placed.order;
    const line = await one('SELECT student_name FROM shop_order_lines WHERE order_id = $1', [placed.order.order_id]);
    expectEqual(line.student_name, 'Mina Saleh', 'child');
    return `#${placed.order.order_number}`;
  });

  await r.check('Wrong details are refused with the field\'s own sentence', async () => {
    const one1 = [{ variantId: polo.v['Youth S'], quantity: 1 }];
    const t = 2800 + addedTax(2800);
    const noStudent = await placeOrder(one1, { expectedTotalCents: t, student: { name: '' } });
    expect(noStudent.status === 400 && noStudent.message === 'Add the student\'s name so the school knows who it\'s for.', `no student: ${noStudent.status} ${noStudent.message}`);
    const how = await placeOrder(one1, { expectedTotalCents: t, fulfilment: 'drone' });
    expect(how.status === 400 && how.message === 'Choose how you\'d like to get your order.', `fulfilment: ${how.status} ${how.message}`);
    const email = await placeOrder(one1, { expectedTotalCents: t, buyer: { name: 'X', email: 'not an email' } });
    expectEqual(email.status, 400, 'a bad email');
    const childGuest = await placeOrder([{ ...one1[0], studentId: STUDENTS[0].studentId }], { expectedTotalCents: t });
    expect(childGuest.status === 401 && childGuest.code === 'SIGN_IN_AGAIN', `a child without signing in: ${childGuest.status} ${childGuest.code}`);
    const notHers = await placeOrder([{ ...one1[0], studentId: STUDENTS[2].studentId }], { expectedTotalCents: t, buyer: { name: 'Layla', email: person('parent').email } }, { as: 'parent' });
    expect(notHers.status === 403 && notHers.message === 'That child isn\'t linked to your account at this school.', `someone else's child: ${notHers.status} ${notHers.message}`);
    const many = await placeOrder(Array.from({ length: 21 }, () => ({ variantId: crypto.randomUUID(), quantity: 1 })), { expectedTotalCents: t });
    expectEqual(many.status, 400, '21 different items');
    const key = await placeOrder(one1, { expectedTotalCents: t, clientKey: 'nope' });
    expectEqual(key.status, 400, 'a bad clientKey');
    return 'student name, fulfilment, email, child (401 and 403), 21 items, key';
  });
  await r.check('The honeypot: a bot that fills the hidden "website" field is answered as if it worked, and nothing is saved', async () => {
    const before = Number((await one("SELECT count(*)::int AS n FROM shop_orders WHERE buyer_email = 'bot@example.com'")).n);
    const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { expectedTotalCents: 3164, buyer: { name: 'Bot', email: 'bot@example.com' }, website: 'http://spam.example' });
    const after = Number((await one("SELECT count(*)::int AS n FROM shop_orders WHERE buyer_email = 'bot@example.com'")).n);
    expect(res.status === 200 && after === before, `answered ${res.status}, orders ${before}→${after}`);
  });
  await r.check('No limit per network: 30 orders in a row from one network (a school event on the school\'s Wi-Fi) are all taken', async () => {
    const ip = someNetwork();
    const one2 = [{ variantId: polo.v['Adult L'], quantity: 1 }];
    const t = 3200 + addedTax(3200);
    const answers = [];
    for (let i = 0; i < 30; i += 1) {
      const res = await placeOrder(one2, { expectedTotalCents: t, buyer: { name: `Fair Family ${i + 1}`, email: `fair${i + 1}@example.com` } }, { ip });
      answers.push(res.status);
    }
    expectEqual(answers.filter((x) => x !== 201), [], 'answers that weren\'t 201');
    const reads = await Promise.all(Array.from({ length: 130 }, () => api.call('GET', pub, { ip })));
    expectEqual(reads.filter((x) => x.status !== 200).length, 0, 'reads from the same network refused');
    return '30 × 201 and 130 reads from one network';
  });

  await r.check('Four families race for the last water bottle: exactly one gets it', async () => {
    const one2 = [{ variantId: bottle.v['One size'], quantity: 1 }];
    const t = 1000 + addedTax(1000);
    const all = await Promise.all([1, 2, 3, 4].map((n) => placeOrder(one2, { expectedTotalCents: t, buyer: { name: `Racer ${n}`, email: `racer${n}@example.com` } })));
    const won = all.filter((x) => x.status === 201);
    const lost = all.filter((x) => x.status === 409 && ['OUT_OF_STOCK', 'CART_CHANGED'].includes(x.code));
    expect(won.length === 1 && lost.length === 3, `answers ${all.map((x) => `${x.status} ${x.code || ''}`).join(', ')}`);
    expectEqual(await stockOf(bottle.v['One size']), 0, 'stock left');
    state.orders.bottle = await one('SELECT * FROM shop_orders WHERE public_token = $1', [won[0].data.token]);
    const shop = await api.ok('GET', pub, { ip: someNetwork() });
    expectEqual(shop.products.find((p) => p.productId === bottle.productId).blocked, 'sold_out', 'the bottle in the shop now');
    return `1 × 201, then ${lost.map((x) => x.code).join(', ')}; "${lost.find((x) => x.code === 'OUT_OF_STOCK')?.message || lost[0].message}"`;
  });

  // Two more office orders for the office's tools.
  const o4 = await quoteAndOrder([{ variantId: hoodie.v['Youth M'], quantity: 1 }], { buyer: { name: 'Omar Ali', email: 'omar.family@example.com' }, student: { name: 'Omar Ali Jr', grade: '6' } });
  const o5 = await quoteAndOrder([{ variantId: hoodie.v['Youth L'], quantity: 2 }], { buyer: { name: 'Aisha Khan', email: 'aisha.family@example.com' }, student: { name: 'Aisha Khan', grade: '1' } });
  const o6 = await quoteAndOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { buyer: { name: 'Hana Malik', email: 'hana.family@example.com' }, student: { name: 'Hana Malik', grade: 'SK' } });
  Object.assign(state.orders, { o4: o4.order, o5: o5.order, o6: o6.order });

  // Card orders
  if (!state.stripe) {
    await r.check('Without Stripe, paying by card is refused (PAYMENTS_UNAVAILABLE)', async () => {
      const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { expectedTotalCents: 3164, method: 'card' });
      expect(res.status === 409 && res.code === 'PAYMENTS_UNAVAILABLE', `answered ${res.status} ${res.code}`);
      return `"${res.message}"`;
    });
    for (const name of ['A card order opens Stripe\'s payment inside the page', 'A card order is held for an hour and the office doesn\'t see it yet', 'Not paid in time (its page opened late): cancelled, stock back, its charge gone, no email', 'Not paid in time (the five-minute sweep): cancelled and Stripe\'s page closed', 'Paid on Stripe\'s page: recorded when the family comes back, both emails once, no ledger receipt']) {
      r.skip(name, 'no Stripe sandbox in qa.env');
    }
    return;
  }
  let c1;
  await r.check('A card order opens Stripe\'s payment inside the page', async () => {
    const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { expectedTotalCents: 3164, method: 'card', ui: 'embedded', buyer: { name: 'Card Guest', email: 'card.guest@example.com' } });
    expect(res.status === 201 && res.data.method === 'card' && res.data.payment && res.data.payment.clientSecret && /^acct_/.test(res.data.payment.stripeAccountId || ''), `answered ${res.status} ${JSON.stringify(res.data && { m: res.data.method, p: Boolean(res.data.payment) })}`);
    c1 = await one('SELECT * FROM shop_orders WHERE public_token = $1', [res.data.token]);
    state.orders.c1 = c1;
    return `#${c1.order_number}, a client secret for the school's Stripe account`;
  });
  await r.check('A card order is held for an hour and the office doesn\'t see it yet', async () => {
    expect(c1.status === 'awaiting_payment' && Math.abs(new Date(c1.pay_by) - Date.now() - 3600000) < 180000, `status ${c1.status}, pay_by ${c1.pay_by}`);
    const page = await orderPage(c1.public_token);
    expect(page.data.order.status === 'awaiting_payment' && page.data.order.payBy && page.data.canPayOnline, `page ${JSON.stringify(page.data.order && { s: page.data.order.status })}`);
    const list = await api.ok('GET', `/shop/orders?q=${c1.order_number}`, { as: 'office' });
    expect(!list.orders.some((o) => o.orderId === c1.order_id), 'listed for the office');
    expectEqual(await emailCount(c1.order_id, 'shop_order_received'), 0, 'emails before paying');
  });
  await r.check('Not paid in time (its page opened late): cancelled, stock back, its charge gone, no email', async () => {
    const before = await stockOf(polo.v['Youth S']);
    await db.query("UPDATE shop_orders SET pay_by = now() - interval '10 minutes' WHERE order_id = $1", [c1.order_id]);
    const page = await orderPage(c1.public_token);
    const o = page.data && page.data.order;
    expect(page.status === 200 && o.status === 'cancelled' && o.cancelReason === 'unpaid' && page.data.balanceCents === 0, `page ${page.status} ${JSON.stringify(o && { s: o.status, r: o.cancelReason })}`);
    const pay = await api.call('POST', `/registration/public/payments/${c1.public_token}/checkout`, { body: { ui: 'embedded' }, ip: someNetwork() });
    expect(pay.status === 409 && pay.code === 'ORDER_CANCELLED', `paying it now: ${pay.status} ${pay.code}`);
    expectEqual(await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [c1.order_id]), null, 'its charge');
    expectEqual(await stockOf(polo.v['Youth S']), before + 1, 'stock back');
    const moves = (await q('SELECT reason FROM shop_stock_movements WHERE order_id = $1 ORDER BY created_at', [c1.order_id])).map((m) => m.reason);
    expectEqual(moves, ['order', 'expire'], 'stock movements');
    expectEqual(Number((await one('SELECT count(*)::int AS n FROM email_outbox WHERE subject_id = $1', [c1.order_id])).n), 0, 'emails');
    return `"${pay.message}"`;
  });
  await r.check('Not paid in time (the five-minute sweep): cancelled and Stripe\'s page closed', async () => {
    const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { expectedTotalCents: 3164, method: 'card', ui: 'hosted', buyer: { name: 'Slow Guest', email: 'slow.guest@example.com' } });
    expect(res.status === 201 && res.data.payment && res.data.payment.url, `answered ${res.status}`);
    const c2 = await one('SELECT * FROM shop_orders WHERE public_token = $1', [res.data.token]);
    await db.query("UPDATE shop_orders SET pay_by = now() - interval '10 minutes' WHERE order_id = $1", [c2.order_id]);
    const out = runJob('sweep');
    const after = await orderRow(c2.order_id);
    expect(after.status === 'cancelled' && after.cancel_reason === 'unpaid', `after the sweep: ${after.status} (${out})`);
    return out;
  });
  let c3;
  await r.check('Paid on Stripe\'s page: recorded when the family comes back, both emails once, no ledger receipt', async () => {
    const shop = await api.ok('GET', pub, { as: 'parent', ip: someNetwork() });
    const noor = shop.viewer.children.find((c) => c.name === 'Noor Haddad');
    const items2 = [{ variantId: polo.v['Youth M'], quantity: 1, studentId: noor.studentId }, { variantId: agenda.v['One size'], quantity: 1, studentId: noor.studentId }];
    const placed = await quoteAndOrder(items2, { method: 'card', ui: 'hosted', buyer: { name: 'Layla Haddad', email: person('parent').email }, student: undefined }, { as: 'parent' });
    c3 = placed.order;
    state.orders.c3 = c3;
    // While it waits, the parent sees it in My orders with "finish paying".
    const mine = await api.ok('GET', '/parent-portal/shop', { as: 'parent' });
    const listed = mine.orders.find((o) => o.orderNumber === c3.order_number);
    expect(listed && listed.status === 'awaiting_payment' && listed.payBy, `My orders while waiting: ${JSON.stringify(listed)}`);
    let sessionId;
    try {
      sessionId = await payOnStripePage(placed.res.data.payment.url, { frontendUrl: cfg.webUrl, headless: cfg.headless, screenshot: path.join(cfg.outDir, 'api-stripe-page.png') });
    } catch (error) {
      if (error.noChrome) { state.chrome = false; throw new Skip(error.message); }
      throw error;
    }
    const page = await orderPage(c3.public_token, { sessionId, as: 'parent' });
    const o = page.data.order;
    expect(o.status === 'new' && page.data.status === 'paid' && page.data.balanceCents === 0 && o.mine === true, `after paying: ${JSON.stringify({ s: o.status, p: page.data.status, b: page.data.balanceCents, mine: o.mine })}`);
    const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [c3.order_id]);
    expectEqual([await emailCount(c3.order_id, 'shop_order_received'), (await emailsTo(c3.order_id, 'shop_order_new')).length, await emailCount(charge.charge_id, 'payment_receipt')], [1, 3, 0], 'received, new (3 addresses), ledger receipt');
    const again = await orderPage(c3.public_token, { sessionId });
    expectEqual(again.data.order.status, 'new', 'opening the page again');
    expectEqual([await emailCount(c3.order_id, 'shop_order_received')], [1], 'received after opening it again');
    return `#${c3.order_number} paid by card in the sandbox`;
  });
}

async function office() {
  r.section('6. The office runs orders (as the person with only the Shop permission)');
  const { o1, o2, o3, o4, o5, o6 } = state.orders;
  const { polo, hoodie, agenda } = state;
  const op = (o) => `/shop/orders/${o.order_id}`;

  await r.check('The Orders list: who is listed, counts, tiles, search, tabs', async () => {
    const list = await api.ok('GET', '/shop/orders', { as: 'office' });
    const ids = list.orders.map((o) => o.orderId);
    for (const o of [o1, o2, o3, o4, o5, o6]) expect(ids.includes(o.order_id), `#${o.order_number} not listed`);
    if (state.orders.c1) expect(!ids.includes(state.orders.c1.order_id), 'a never-paid card order is listed');
    expect(['new', 'ready', 'handed_over', 'cancelled', 'all'].every((k) => Number.isInteger(list.counts[k])), 'counts');
    expect(['newOrders', 'readyWaiting', 'toCollectCents', 'toCollectOrders', 'soldThisMonthCents', 'soldThisMonthOrders'].every((k) => Number.isInteger(list.tiles[k])), 'tiles');
    const row = list.orders.find((o) => o.orderId === o1.order_id);
    expect(row.guest && row.payment === 'to_pay' && row.forWhom === 'Sam Guest, Grade 4' && row.itemCount === 3, `row ${JSON.stringify(row)}`);
    const byNumber = await api.ok('GET', `/shop/orders?q=${encodeURIComponent(`#${o1.order_number}`)}`, { as: 'office' });
    expectEqual(byNumber.orders.map((o) => o.orderNumber), [o1.order_number], 'search by #number');
    const byStudent = await api.ok('GET', '/shop/orders?q=Zayd', { as: 'office' });
    expect(byStudent.orders.some((o) => o.orderId === o2.order_id), 'search by a student\'s name');
    const byEmail = await api.ok('GET', '/shop/orders?q=omar.family', { as: 'office' });
    expect(byEmail.orders.some((o) => o.orderId === o4.order_id), 'search by email');
    const tab = await api.ok('GET', '/shop/orders?status=new', { as: 'office' });
    expect(tab.orders.every((o) => o.status === 'new'), 'New tab');
    const summary = await api.ok('GET', '/shop/summary', { as: 'office' });
    expectEqual(summary.newOrders, list.counts.new, 'the count beside Shop in the menu');
    return `counts ${JSON.stringify(list.counts)}; "${row.itemsSummary}"`;
  });
  await r.check('One order: who, what, the payment, the history and what can be done', async () => {
    const d = await api.ok('GET', op(o1), { as: 'office' });
    expect(d.buyerEmail === 'dana.guest@example.com' && d.note === 'Please pack it flat.' && d.lines.length === 2 && d.orderPath === `/pay/${o1.public_token}`, `detail ${JSON.stringify({ e: d.buyerEmail, n: d.note })}`);
    expect(d.can.ready && d.can.recordPayment && d.can.cancel && !d.can.backToNew, `can ${JSON.stringify(d.can)}`);
    expect(d.history.length >= 1 && typeof d.history[0].text === 'string', 'history');
    return `can: ${Object.entries(d.can).filter(([, v]) => v).map(([k]) => k).join(', ')}; "${d.history[0].text}"`;
  });
  await r.check('Mark ready (emails the family once), refused twice, back to new, ready again without the email', async () => {
    let d = await api.ok('POST', `${op(o1)}/ready`, { body: { notify: true }, as: 'office' });
    expect(d.status === 'ready' && d.readyAt, `status ${d.status}`);
    const twice = await api.call('POST', `${op(o1)}/ready`, { body: {}, as: 'office' });
    expect(twice.status === 409 && twice.code === 'NOT_NEW', `ready twice: ${twice.status} ${twice.code}`);
    d = await api.ok('POST', `${op(o1)}/back-to-new`, { as: 'office' });
    expectEqual(d.status, 'new', 'back to new');
    const back = await api.call('POST', `${op(o1)}/back-to-new`, { as: 'office' });
    expect(back.status === 409 && back.code === 'NOT_READY', `back twice: ${back.status} ${back.code}`);
    d = await api.ok('POST', `${op(o1)}/ready`, { body: { notify: false }, as: 'office' });
    expectEqual(d.status, 'ready', 'ready again');
    expectEqual(await emailCount(o1.order_id, 'shop_order_ready'), 1, 'ready emails');
    return `"${twice.message}" / "${back.message}"`;
  });
  await r.check('Handing over item by item, too many refused, three "mark the rest" at once, one taken back', async () => {
    let d = await api.ok('GET', op(o1), { as: 'office' });
    const youthS = d.lines.find((l) => l.sizeLabel === 'Youth S');
    d = await api.ok('PUT', `${op(o1)}/handed-over`, { body: { lines: [{ lineId: youthS.lineId, handedOver: 1 }] }, as: 'office' });
    expect(d.handedOverCount === 1 && d.lines.find((l) => l.lineId === youthS.lineId).handedOverBy === 'Nadia Rahman', `handed ${d.handedOverCount}`);
    const tooMany = await api.call('PUT', `${op(o1)}/handed-over`, { body: { lines: [{ lineId: youthS.lineId, handedOver: 5 }] }, as: 'office' });
    expect(tooMany.status === 409 && tooMany.code === 'TOO_MANY', `five of two: ${tooMany.status} ${tooMany.code}`);
    const swapped = await api.call('POST', `${op(o1)}/swap`, { body: { lineId: youthS.lineId, variantId: polo.v['Youth M'] }, as: 'office' });
    expect(swapped.status === 409 && swapped.code === 'HANDED_OVER', `swapping a handed-over line: ${swapped.status} ${swapped.code}`);
    const race = await Promise.all([1, 2, 3].map(() => api.call('PUT', `${op(o1)}/handed-over`, { body: { all: true }, as: 'office' })));
    d = await api.ok('GET', op(o1), { as: 'office' });
    expect(d.status === 'handed_over' && d.handedOverCount === 3, `after three at once (${race.map((x) => x.status).join(',')}): ${d.status} ${d.handedOverCount}/3`);
    d = await api.ok('PUT', `${op(o1)}/handed-over`, { body: { lines: [{ lineId: youthS.lineId, handedOver: 1 }] }, as: 'office' });
    expect(d.status === 'ready' && d.handedOverCount === 2, `one taken back: ${d.status} ${d.handedOverCount}`);
    return `answers to three at once: ${race.map((x) => x.status).join(',')}; "${tooMany.message}"`;
  });
  await r.check('Swap a size: other sizes listed with why not; different price, sold out and the same size refused; stock moves both ways', async () => {
    const d0 = await api.ok('GET', op(o4), { as: 'office' });
    const line = d0.lines[0];
    const opts = await api.ok('GET', `${op(o4)}/swap-options/${line.lineId}`, { as: 'office' });
    const by = Object.fromEntries(opts.options.map((o) => [o.label, o]));
    expect(by['Adult M'] && by['Adult M'].samePrice === false && by['Youth S'].stock === 'out' && by['Youth L'].samePrice, `options ${JSON.stringify(opts.options)}`);
    const dear = await api.call('POST', `${op(o4)}/swap`, { body: { lineId: line.lineId, variantId: hoodie.v['Adult M'] }, as: 'office' });
    expect(dear.status === 409 && dear.code === 'DIFFERENT_PRICE', `different price: ${dear.status} ${dear.code}`);
    const out = await api.call('POST', `${op(o4)}/swap`, { body: { lineId: line.lineId, variantId: hoodie.v['Youth S'] }, as: 'office' });
    expect(out.status === 409 && out.code === 'OUT_OF_STOCK', `sold out: ${out.status} ${out.code}`);
    const same = await api.call('POST', `${op(o4)}/swap`, { body: { lineId: line.lineId, variantId: hoodie.v['Youth M'] }, as: 'office' });
    expect(same.status === 409 && same.code === 'SAME_SIZE', `same size: ${same.status} ${same.code}`);
    const [m0, l0] = [await stockOf(hoodie.v['Youth M']), await stockOf(hoodie.v['Youth L'])];
    const d = await api.ok('POST', `${op(o4)}/swap`, { body: { lineId: line.lineId, variantId: hoodie.v['Youth L'] }, as: 'office' });
    expectEqual(d.lines[0].sizeLabel, 'Youth L', 'the line\'s size');
    expectEqual([await stockOf(hoodie.v['Youth M']), await stockOf(hoodie.v['Youth L'])], [m0 + 1, l0 - 1], 'stock (Youth M, Youth L)');
    const label = await one('SELECT cl.label FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1', [o4.order_id]);
    expect(/Youth L$/.test(label.label), `the charge line reads "${label.label}"`);
    const moves = (await q("SELECT delta FROM shop_stock_movements WHERE order_id = $1 AND reason = 'swap' ORDER BY delta", [o4.order_id])).map((m) => m.delta);
    expectEqual(moves, [-1, 1], 'swap movements');
    return `"${dear.message}"`;
  });
  await r.check('The office note', async () => {
    const d = await api.ok('PUT', `${op(o2)}/note`, { body: { officeNote: 'Dad collects on Friday.' }, as: 'office' });
    expectEqual(d.officeNote, 'Dad collects on Friday.', 'note');
  });
  await r.check('Cash at the counter: more than owed refused, the exact amount paid, nothing left to pay, the ledger\'s receipt', async () => {
    const owed = o2.total_cents;
    const much = await api.call('POST', `${op(o2)}/payment`, { body: { kind: 'cash', amountCents: owed + 100 }, as: 'office' });
    expect(much.status === 409 && much.code === 'TOO_MUCH' && much.message.includes(money(owed)), `too much: ${much.status} ${much.code} ${much.message}`);
    const d = await api.ok('POST', `${op(o2)}/payment`, { body: { kind: 'cash', amountCents: owed, note: 'Counter, exact change' }, as: 'office' });
    expect(d.payment === 'paid' && d.balanceCents === 0 && !d.can.recordPayment, `after: ${d.payment} ${d.balanceCents}`);
    const again = await api.call('POST', `${op(o2)}/payment`, { body: { kind: 'cash', amountCents: 100 }, as: 'office' });
    expect(again.status === 409 && again.code === 'NOTHING_OWED', `again: ${again.status} ${again.code}`);
    const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [o2.order_id]);
    expectEqual(await emailCount(charge.charge_id, 'payment_receipt'), 1, 'the ledger\'s receipt');
    return `"${much.message}"`;
  });
  await r.check('A paid order can\'t be cancelled here (PAID)', async () => {
    const res = await api.call('POST', `${op(o2)}/cancel`, { body: {}, as: 'office' });
    expect(res.status === 409 && res.code === 'PAID', `answered ${res.status} ${res.code}`);
    return `"${res.message}"`;
  });
  await r.check('Cancel an unpaid order: the family emailed, stock back, its charge gone; then every change refused', async () => {
    const before = await stockOf(agenda.v['One size']);
    const d = await api.ok('POST', `${op(o3)}/cancel`, { body: { note: 'We ran out of this colour.', restock: true, notify: true }, as: 'office' });
    expect(d.status === 'cancelled' && d.cancelReason === 'office' && d.chargeId === null && d.cancelNote === 'We ran out of this colour.', `after: ${d.status} ${d.cancelReason} ${d.chargeId}`);
    expectEqual(await stockOf(agenda.v['One size']), before + 1, 'agenda stock');
    expectEqual(await emailCount(o3.order_id, 'shop_order_cancelled'), 1, 'cancelled email');
    const ready = await api.call('POST', `${op(o3)}/ready`, { body: {}, as: 'office' });
    expect(ready.status === 409 && ready.code === 'CANCELLED', `ready after cancelling: ${ready.status} ${ready.code}`);
    const page = await orderPage(o3.public_token);
    expect(page.status === 200 && page.data.order.status === 'cancelled' && page.data.order.cancelReason === 'office' && page.data.order.cancelNote === 'We ran out of this colour.', 'the family\'s page');
  });
  await r.check('Cancel without putting the items back and without the email', async () => {
    const before = await stockOf(polo.v['Youth S']);
    const d = await api.ok('POST', `${op(o6)}/cancel`, { body: { restock: false, notify: false }, as: 'office' });
    expectEqual(d.status, 'cancelled', 'status');
    expectEqual(await stockOf(polo.v['Youth S']), before, 'stock unchanged');
    expectEqual(await emailCount(o6.order_id, 'shop_order_cancelled'), 0, 'cancelled email');
  });
  await r.check('Email the family again (received; "ready" refused before it is ready)', async () => {
    const sent = await api.ok('POST', `${op(o1)}/resend`, { body: { kind: 'received' }, as: 'office' });
    expectEqual(sent, { sent: true }, 'answer');
    expectEqual(await emailCount(o1.order_id, 'shop_order_received'), 2, 'received emails');
    const early = await api.call('POST', `${op(o5)}/resend`, { body: { kind: 'ready' }, as: 'office' });
    expect(early.status === 409 && early.code === 'NOT_SENT_YET', `ready before ready: ${early.status} ${early.code}`);
    return `"${early.message}"`;
  });
  await r.check('Mark several ready at once (one already ready is skipped)', async () => {
    const res = await api.ok('POST', '/shop/orders/bulk/ready', { body: { orderIds: [o4.order_id, o5.order_id, o1.order_id], notify: true }, as: 'office' });
    expectEqual(res, { ready: 2, skipped: 1 }, 'answer');
    expectEqual([await emailCount(o4.order_id, 'shop_order_ready'), await emailCount(o5.order_id, 'shop_order_ready')], [1, 1], 'ready emails');
  });
  await r.check('Packing slips (chosen orders, or a tab), sorted by grade', async () => {
    const chosen = await api.ok('GET', `/shop/orders/slips?ids=${[o1, o4, o5].map((o) => o.order_id).join(',')}`, { as: 'office' });
    expectEqual(chosen.slips.length, 3, 'slips');
    expect(chosen.shopName === `${SCHOOL.name} Shop` && chosen.schoolName === SCHOOL.name, `names ${chosen.shopName} / ${chosen.schoolName}`);
    expectEqual(chosen.slips.map((s) => s.orderNumber), [o5.order_number, o1.order_number, o4.order_number], 'order (grade 1, 4, 6)');
    const tab = await api.ok('GET', '/shop/orders/slips?status=ready', { as: 'office' });
    expect(tab.slips.length >= 2, 'ready tab slips');
    return chosen.slips.map((s) => `#${s.orderNumber} ${s.forWhom} (${s.payment})`).join(' | ');
  });
  await r.check('Totals by item add up, and both CSV downloads', async () => {
    const t = await api.ok('GET', '/shop/reports/items', { as: 'office' });
    expect(t.items.every((i) => i.toHandOver === i.ordered - i.handedOver), 'to hand over = ordered − handed over');
    const sum = (k) => t.items.reduce((n, i) => n + i[k], 0);
    expectEqual([t.totals.ordered, t.totals.handedOver, t.totals.toHandOver, t.totals.amountCents], [sum('ordered'), sum('handedOver'), sum('toHandOver'), sum('amountCents')], 'totals');
    const ys = t.items.find((i) => i.variantId === polo.v['Youth S']);
    expect(ys && ys.ordered > 0, 'Youth S in the totals');
    const csv = await api.call('GET', '/shop/orders.csv', { as: 'office' });
    expect(csv.status === 200 && /text\/csv/.test(csv.type) && csv.text.includes(String(o1.order_number)), `orders.csv ${csv.status} ${csv.type}`);
    const csv2 = await api.call('GET', '/shop/reports/items.csv', { as: 'office' });
    expect(csv2.status === 200 && /text\/csv/.test(csv2.type) && csv2.text.split('\n').length > 1, `items.csv ${csv2.status}`);
    return `${t.from} to ${t.to}: ${t.totals.ordered} ordered; orders.csv starts "${csv.text.split('\n')[0].slice(0, 70)}…"`;
  });
  await r.check('An order of another school, or one that doesn\'t exist, is "Order not found"', async () => {
    const missing = await api.call('GET', `/shop/orders/${crypto.randomUUID()}`, { as: 'office' });
    const other = await api.call('GET', op(o1), { as: 'otherAdmin' });
    expect(missing.status === 404 && other.status === 404 && other.message === 'Order not found', `missing ${missing.status}, other school ${other.status}`);
  });
  await r.check('An ordered product can\'t be deleted (HAS_ORDERS); sold counts read real orders', async () => {
    const del = await api.call('DELETE', `/shop/products/${polo.productId}`, { as: 'admin' });
    expect(del.status === 409 && del.code === 'HAS_ORDERS', `delete: ${del.status} ${del.code}`);
    const p = await api.ok('GET', `/shop/products/${polo.productId}`, { as: 'admin' });
    const sold = await one(`SELECT COALESCE(SUM(l.quantity), 0)::int AS n FROM shop_order_lines l JOIN shop_orders o ON o.order_id = l.order_id
      WHERE l.variant_id = $1 AND o.status <> 'cancelled'`, [polo.v['Youth S']]);
    expectEqual(p.variants.find((v) => v.label === 'Youth S').soldCount, sold.n, 'Youth S sold count');
    expect(!p.canDelete && p.soldCount > 0, `canDelete ${p.canDelete}, sold ${p.soldCount}`);
    return `"${del.message}"; sold ${p.soldCount}`;
  });
}

async function refunds() {
  r.section('7. Finance → Payments, and refunds');
  const { o2, c3 } = state.orders;
  // A shop order's charge in the ledger, and who may refund it (no Stripe needed).
  const o2charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [o2.order_id]);
  await r.check('A shop charge in the ledger names its order (the Finance person)', async () => {
    const c = await api.ok('GET', `/payments/charges/${o2charge.charge_id}`, { as: 'finance' });
    const status = (await orderRow(o2.order_id)).status;
    expect(c.sourceType === 'shop_order' && c.orderStatus === status && c.shopOrderId === o2.order_id && c.orderNumber === o2.order_number && c.publicToken === o2.public_token, `charge ${JSON.stringify({ s: c.sourceType, o: c.orderStatus, n: c.orderNumber })}`);
    expect(c.lines.every((l) => Number.isInteger(l.quantity)) && c.lines.some((l) => l.quantity === 2), `lines ${JSON.stringify(c.lines.map((l) => l.quantity))}`);
    // Found by its order number (the run places more shop orders than one page holds).
    const list = await api.ok('GET', `/payments/charges?source=shop&limit=100&q=${encodeURIComponent(`order #${o2.order_number}`)}`, { as: 'finance' });
    const rows = list.charges || list.items || list;
    expect(Array.isArray(rows) && rows.some((x) => x.chargeId === o2charge.charge_id), 'not in the ledger\'s Shop filter');
    return c.lines.map((l) => `${l.quantity} × ${l.label}`).join('; ');
  });
  await r.check('The office (Shop only) can\'t refund', async () => {
    const res = await api.call('POST', `/payments/charges/${o2charge.charge_id}/refund`, { body: { amountCents: 100 }, as: 'office' });
    expectEqual(res.status, 403, 'answer');
  });

  const paid = c3 && (await one('SELECT status FROM charges WHERE shop_order_id = $1', [c3.order_id]))?.status === 'paid';
  const names = ['A part refund leaves the order as it is', 'A full refund with "put the items back" cancels the order and returns its stock'];
  if (!state.stripe || !paid) {
    for (const n of names) r.skip(n, !state.stripe ? 'no Stripe sandbox in qa.env' : 'no card order was paid in this run');
    return;
  }
  const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [c3.order_id]);
  const cp = `/payments/charges/${charge.charge_id}`;
  await r.check(names[0], async () => {
    const c = await api.ok('POST', `${cp}/refund`, { body: { amountCents: 100, note: 'A small mark on it' }, as: 'finance' });
    expect(c.status === 'partially_refunded', `charge ${c.status}`);
    const d = await api.ok('GET', `/shop/orders/${c3.order_id}`, { as: 'admin' });
    expect(d.status === 'new' && d.payment === 'part_refunded' && d.history.some((h) => h.kind === 'refunded'), `order ${d.status} ${d.payment}`);
    return d.history.filter((h) => h.kind === 'refunded').map((h) => h.text).join(' | ');
  });
  await r.check(names[1], async () => {
    const { polo, agenda } = state;
    const before = [await stockOf(polo.v['Youth M']), await stockOf(agenda.v['One size'])];
    const c = await api.ok('POST', `${cp}/refund`, { body: { note: 'Returned', restock: true }, as: 'finance' });
    expect(c.status === 'refunded', `charge ${c.status}`);
    const d = await api.ok('GET', `/shop/orders/${c3.order_id}`, { as: 'admin' });
    expect(d.status === 'cancelled' && d.cancelReason === 'refunded' && d.payment === 'refunded', `order ${d.status} ${d.cancelReason} ${d.payment}`);
    expectEqual([await stockOf(polo.v['Youth M']), await stockOf(agenda.v['One size'])], [before[0] + 1, before[1] + 1], 'stock (Youth M, agenda)');
    expectEqual(await emailCount(charge.charge_id, 'payment_refund'), 2, 'refund emails (one per refund)');
    const page = await orderPage(c3.public_token);
    expectEqual([page.data.order.status, page.data.order.cancelReason], ['cancelled', 'refunded'], 'the family\'s page');
  });
}

async function timedJobs() {
  r.section('8. The timed jobs (run by hand with jobs.js)');
  const { polo } = state;
  const make = async (name) => (await quoteAndOrder([{ variantId: polo.v['Adult L'], quantity: 1 }], { buyer: { name, email: `${name.toLowerCase().replace(/\W+/g, '.')}@example.com` } })).order;
  await r.check('An unpaid office order two days before its hold runs out: one reminder, never two', async () => {
    const o = await make('Remind Me');
    runJob('age-office', String(o.order_number), '--reminder');
    const out = runJob('hourly');
    expectEqual(await emailCount(o.order_id, 'shop_order_reminder'), 1, 'reminders');
    expect((await orderRow(o.order_id)).reminded_at, 'reminded_at not set');
    runJob('hourly');
    expectEqual(await emailCount(o.order_id, 'shop_order_reminder'), 1, 'reminders after a second pass');
    return out;
  });
  await r.check('Its hold runs out: cancelled, stock back, its charge gone, the family emailed', async () => {
    const o = await make('Too Late');
    const keep = await make('Half Collected');
    const dk = await api.ok('GET', `/shop/orders/${keep.order_id}`, { as: 'office' });
    await api.ok('PUT', `/shop/orders/${keep.order_id}/handed-over`, { body: { lines: [{ lineId: dk.lines[0].lineId, handedOver: 1 }] }, as: 'office' });
    runJob('age-office', String(o.order_number), '--expired');
    runJob('age-office', String(keep.order_number), '--expired');
    const out = runJob('hourly');
    const after = await orderRow(o.order_id);
    expect(after.status === 'cancelled' && after.cancel_reason === 'hold_expired' && after.charge_id === null, `after: ${after.status} ${after.cancel_reason}`);
    expectEqual(await emailCount(o.order_id, 'shop_order_cancelled'), 1, 'cancelled emails');
    expectEqual((await orderRow(keep.order_id)).status, 'handed_over', 'an order with something handed over is left for the office');
    const page = await orderPage(o.public_token);
    expectEqual(page.data.order.cancelReason, 'hold_expired', 'the family\'s page');
    return out;
  });
  await r.check('The daily summary instead of one email per order: queued once, never twice', async () => {
    await api.ok('PUT', '/shop/settings', { body: { notifyMode: 'daily' }, as: 'admin' });
    try {
      const o = await make('Daily Summary');
      expectEqual(await emailCount(o.order_id, 'shop_order_new'), 0, 'new-order emails while on the daily summary');
      expectEqual(await emailCount(o.order_id, 'shop_order_received'), 1, 'the family still gets theirs');
      const before = Number((await one("SELECT count(*)::int AS n FROM email_outbox WHERE kind = 'shop_daily_summary' AND school = $1", [SCHOOL.code])).n);
      const out = runJob('summary');
      const after = Number((await one("SELECT count(*)::int AS n FROM email_outbox WHERE kind = 'shop_daily_summary' AND school = $1", [SCHOOL.code])).n);
      expectEqual(after - before, 3, 'summaries queued (Sara, Nadia, the extra address)');
      const newest = await one("SELECT payload FROM email_outbox WHERE kind = 'shop_daily_summary' AND school = $1 ORDER BY created_at DESC LIMIT 1", [SCHOOL.code]);
      expect(JSON.stringify(newest.payload).includes(o.order_id), 'the order isn\'t in the summary');
      runJob('summary', '--at', new Date(Date.now() + 3600000).toISOString());
      const again = Number((await one("SELECT count(*)::int AS n FROM email_outbox WHERE kind = 'shop_daily_summary' AND school = $1", [SCHOOL.code])).n);
      expectEqual(again, after, 'summaries after running it again');
      return out;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { notifyMode: 'each' }, as: 'admin' });
    }
  });
}

async function families() {
  r.section('9. Families\' side (the parent\'s Shop page and My orders)');
  const { o1, o2, o3, c1, c3 } = state.orders;
  await r.check('The parent\'s shop: open, her own orders only, the right words', async () => {
    const s = await api.ok('GET', '/parent-portal/shop', { as: 'parent' });
    expect(s.show && s.open && s.canTakeOrders && s.shopPath === `/${SLUG}/shop` && s.schoolSlug === SLUG, `shop ${JSON.stringify({ show: s.show, open: s.open, path: s.shopPath })}`);
    const numbers = s.orders.map((o) => o.orderNumber);
    expect(numbers.includes(o2.order_number), 'her office order isn\'t listed');
    expect(!numbers.includes(o1.order_number) && !numbers.includes(o3.order_number), 'a guest\'s or another parent\'s order is listed');
    const mine = s.orders.find((o) => o.orderNumber === o2.order_number);
    expect(mine.payment === 'paid' && mine.forWhom === 'Noor · Zayd' && mine.orderPath === `/pay/${o2.public_token}` && mine.token === o2.public_token, `row ${JSON.stringify(mine)}`);
    if (c3) {
      const refunded = s.orders.find((o) => o.orderNumber === c3.order_number);
      expect(refunded && refunded.status === 'cancelled', `the refunded card order: ${JSON.stringify(refunded)}`);
    }
    return `${s.orders.length} order(s); "${mine.itemsSummary}" for ${mine.forWhom}`;
  });
  await r.check('A card order she never paid for isn\'t listed', async () => {
    if (!state.stripe) throw new Skip('no Stripe sandbox in qa.env');
    const placed = await quoteAndOrder([{ variantId: state.agenda.v['One size'], quantity: 1 }], { method: 'card', ui: 'hosted', buyer: { name: 'Layla Haddad', email: person('parent').email }, student: undefined }, { as: 'parent' });
    await db.query("UPDATE shop_orders SET pay_by = now() - interval '10 minutes' WHERE order_id = $1", [placed.order.order_id]);
    await orderPage(placed.order.public_token);
    expectEqual((await orderRow(placed.order.order_id)).status, 'cancelled', 'status');
    const s = await api.ok('GET', '/parent-portal/shop', { as: 'parent' });
    expect(!s.orders.some((o) => o.orderNumber === placed.order.order_number), 'listed');
    void c1;
  });
  await r.check('The other parent sees only his (cancelled by the school)', async () => {
    const s = await api.ok('GET', '/parent-portal/shop', { as: 'parent2' });
    const his = s.orders.find((o) => o.orderNumber === o3.order_number);
    expect(his && his.status === 'cancelled' && his.cancelReason === 'office', `row ${JSON.stringify(his)}`);
    expect(!s.orders.some((o) => o.orderNumber === o2.order_number), 'sees the other parent\'s order');
  });
  await r.check('A parent with no orders: Shop shows while the shop is open, and not while it is closed', async () => {
    const email = `qa.parent.${RUN}@maple.example`;
    const userId = crypto.randomUUID();
    await db.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2::text, $2::text, $3, 'Temp', 'Parent', $4, 'PARENT', true, true)`,
      [userId, email, await bcrypt.hash(PASSWORD, 10), SCHOOL.code],
    );
    await db.query("INSERT INTO parent_students (student_id, parent_id, parent_email, relation, school) VALUES ($1, $2, $3, 'Parent', $4)", [STUDENTS[3].studentId, userId, email, SCHOOL.code]);
    state.tempParent = userId;
    const login = await api.call('POST', '/auth/login', { body: { email, password: PASSWORD } });
    const token = login.data.token;
    const open = await api.ok('GET', '/parent-portal/shop', { token });
    expect(open.show && open.orders.length === 0, `open: show ${open.show}, ${open.orders.length} orders`);
    await api.ok('PUT', '/shop/settings', { body: { isOpen: false }, as: 'admin' });
    try {
      const shut = await api.ok('GET', '/parent-portal/shop', { token });
      expect(!shut.show && !shut.open && shut.closedMessage === 'Back in September.', `closed: show ${shut.show}`);
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { isOpen: true }, as: 'admin' });
    }
  });
  await r.check('Staff and teachers can\'t use the parent\'s shop route (403)', async () => {
    const admin = await api.call('GET', '/parent-portal/shop', { as: 'admin' });
    const teacher = await api.call('GET', '/parent-portal/shop', { as: 'teacher' });
    expect(admin.status === 403 && teacher.status === 403, `admin ${admin.status}, teacher ${teacher.status}`);
    return `"${admin.message}"`;
  });
  await r.check('"mine" on the order page: true for the parent who placed it, false for anyone else', async () => {
    const as = async (who) => (await orderPage(o2.public_token, { as: who })).data.order.mine;
    expectEqual([await as('parent'), await as(undefined), await as('parent2'), await as('admin')], [true, false, false, false], 'mine for her, a guest, another parent, staff');
  });
}

async function permissions() {
  r.section('10. Permissions and the other school');
  const { polo } = state;
  const { o1 } = state.orders;
  const status = async (method, p, as, body) => (await api.call(method, p, { as, body })).status;
  await r.check('Without signing in: 401', async () => {
    expectEqual((await api.call('GET', '/shop/settings')).status, 401, 'GET /shop/settings');
  });
  await r.check('A teacher without the Shop permission: 403 everywhere in the office\'s shop', async () => {
    expectEqual([await status('GET', '/shop/products', 'teacher'), await status('GET', '/shop/orders', 'teacher'), await status('PUT', '/shop/settings', 'teacher', { isOpen: false }), await status('POST', '/shop/stock/adjust', 'teacher', {})], [403, 403, 403, 403], 'products, orders, settings, stock');
  });
  await r.check('The Shop-only office person: the shop yes, Finance → Payments no', async () => {
    expectEqual([await status('GET', '/shop/products', 'office'), await status('GET', '/shop/orders', 'office'), await status('GET', '/payments/charges', 'office')], [200, 200, 403], 'products, orders, payments');
  });
  await r.check('The Finance person: Finance → Payments yes, the shop no', async () => {
    expectEqual([await status('GET', '/payments/charges?source=shop', 'finance'), await status('GET', '/shop/products', 'finance'), await status('GET', '/shop/orders', 'finance')], [200, 403, 403], 'payments, products, orders');
  });
  await r.check('A parent: 403 in the office\'s shop', async () => {
    expectEqual(await status('GET', '/shop/products', 'parent'), 403, 'GET /shop/products');
  });
  await r.check('The other school\'s admin can\'t see or touch this school\'s products and orders', async () => {
    expectEqual([await status('GET', `/shop/products/${polo.productId}`, 'otherAdmin'), await status('PATCH', `/shop/products/${polo.productId}`, 'otherAdmin', { name: 'Taken' }), await status('GET', `/shop/orders/${o1.order_id}`, 'otherAdmin')], [404, 404, 404], 'product, edit, order');
    const theirs = await api.ok('GET', '/shop/products', { as: 'otherAdmin' });
    expect(!theirs.products.some((p) => p.productId === polo.productId), 'this school\'s product in their list');
    const orders = await api.ok('GET', '/shop/orders', { as: 'otherAdmin' });
    expect(!orders.orders.some((o) => o.orderId === o1.order_id), 'this school\'s order in their list');
    const cedar = await api.ok('GET', `/shop/public/${OTHER_SCHOOL.slug}`, { ip: someNetwork() });
    expect(!cedar.products.some((p) => p.productId === polo.productId), 'this school\'s product in their shop');
    expect(cedar.products.some((p) => p.productId === state.cedarCap.productId), 'their own product missing from their shop');
    const ours = await api.ok('GET', pub, { ip: someNetwork() });
    expect(!ours.products.some((p) => p.productId === state.cedarCap.productId), 'their product in this school\'s shop');
    const cross = await quote([{ variantId: state.cedarCap.v['One size'], quantity: 1 }]);
    expectEqual(cross.data.lines[0].problem.code, 'GONE', 'their size in this school\'s cart');
  });
}

// ─── Slice 5: office extras ──────────────────────────────────────────

const bannerForm = (buffer, filename = 'banner.jpg', type = 'image/jpeg') => {
  const form = new FormData();
  form.append('image', new Blob([buffer], { type }), filename);
  return form;
};
const shopEmailCount = async (kind) => Number((await one('SELECT count(*)::int AS n FROM email_outbox WHERE kind = $1 AND school = $2', [kind, SCHOOL.code])).n);

async function banner() {
  r.section('11. The shop\'s banner');
  const before = (await api.ok('GET', '/shop/settings', { as: 'admin' })).bannerUrl;
  if (before) r.write('NOTE: the shop had a banner before this run. The run replaces it and removes it at the end (the kit can\'t put the old picture back).');
  let first;
  await r.check('A wide JPEG becomes a WebP 2000 px wide and an 800 px copy for phones; the public shop carries both', async () => {
    const res = await api.call('POST', '/shop/settings/banner', { form: bannerForm(await photo(3600, 1200, '#1f8fb0')), as: 'office' });
    expectEqual(res.status, 200, 'upload');
    first = res.data;
    expect(first.bannerUrl.includes(`/${SCHOOL.code}/banner/`), `stored at ${first.bannerUrl}`);
    const sizes = [];
    for (const u of [first.bannerUrl, first.bannerSmallUrl]) {
      const got = await fetch(u);
      expect(got.ok, `${u} answered ${got.status}`);
      const meta = await sharp(Buffer.from(await got.arrayBuffer())).metadata();
      sizes.push(`${meta.format} ${meta.width}x${meta.height}`);
    }
    expectEqual(sizes, ['webp 2000x667', 'webp 800x267'], 'the two copies');
    const shop = await api.ok('GET', pub, { ip: someNetwork() });
    expectEqual([shop.bannerUrl, shop.bannerSmallUrl], [first.bannerUrl, first.bannerSmallUrl], 'the public shop');
    return sizes.join(' and ');
  });
  await r.check('A new banner replaces the old one (its files gone); a text file and one over 8 MB are refused; Remove clears it', async () => {
    const next = await api.ok('POST', '/shop/settings/banner', { form: bannerForm(await photo(1800, 600, '#f5a623', 'png'), 'banner.png', 'image/png'), as: 'admin' });
    expect(next.bannerUrl !== first.bannerUrl, 'the same file after a new upload');
    expectEqual([(await fetch(first.bannerUrl)).status, (await fetch(first.bannerSmallUrl)).status], [404, 404], 'the old files');
    const text = await api.call('POST', '/shop/settings/banner', { form: bannerForm(Buffer.from('not a picture'), 'notes.txt', 'text/plain'), as: 'admin' });
    expect(text.status === 400 && text.code === 'NOT_A_PHOTO', `a text file: ${text.status} ${text.code}`);
    const big = await api.call('POST', '/shop/settings/banner', { form: bannerForm(crypto.randomBytes(9 * 1024 * 1024)), as: 'admin' });
    expect(big.status === 413 && big.code === 'PHOTO_TOO_BIG', `9 MB: ${big.status} ${big.code}`);
    expectEqual((await api.ok('GET', '/shop/settings', { as: 'admin' })).bannerUrl, next.bannerUrl, 'the banner after the refusals');
    expectEqual((await api.call('DELETE', '/shop/settings/banner', { as: 'teacher' })).status, 403, 'a teacher removing it');
    const gone = await api.ok('DELETE', '/shop/settings/banner', { as: 'admin' });
    expectEqual([gone.bannerUrl, gone.bannerSmallUrl], [null, null], 'after Remove');
    expectEqual((await fetch(next.bannerUrl)).status, 404, 'the removed file');
    expectEqual((await api.ok('GET', pub, { ip: someNetwork() })).bannerUrl, null, 'the public shop after Remove');
    return `"${text.message}"`;
  });
}

async function lowStock() {
  r.section('12. The low-stock email');
  const cap = await makeProduct({ name: QA('Low cap'), priceCents: 1500, variants: [{ label: 'One size', priceCents: null, stockQty: 4, hidden: false }] });
  const v = cap.v['One size'];
  const buy = async (quantity) => (await quoteAndOrder([{ variantId: v, quantity }], { buyer: { name: 'Low Stock Family', email: 'low.family@example.com' } })).order;
  const office = ['nadia.shop@maple.example', 'orders@maple.example', 'sara.admin@maple.example'];
  await r.check('An order that takes a size to the mark (3 left) emails the office once; the next order doesn\'t', async () => {
    const a = await buy(1);
    expectEqual(await emailsTo(a.order_id, 'shop_low_stock'), office, 'recipients (Shop holders and the extra address; not the hand-out person)');
    const b = await buy(1);
    expectEqual(await emailCount(b.order_id, 'shop_low_stock'), 0, 'for the next order (already at the mark)');
    return office.join(', ');
  });
  await r.check('The office\'s own adjustments send nothing; after the stock is back above the mark, the next crossing sends it again', async () => {
    const before = await shopEmailCount('shop_low_stock');
    await api.ok('POST', '/shop/stock/adjust', { body: { variantId: v, mode: 'set', quantity: 1, reason: 'count' }, as: 'office' });
    await api.ok('POST', '/shop/stock/adjust', { body: { variantId: v, mode: 'set', quantity: 6, reason: 'delivery' }, as: 'office' });
    expectEqual(await shopEmailCount('shop_low_stock'), before, 'emails from the adjustments');
    const c = await buy(6);
    expectEqual((await emailsTo(c.order_id, 'shop_low_stock')).length, 3, 'emails for the new crossing (to sold out)');
    return `stock ${await stockOf(v)}`;
  });
  await r.check('Turned off in Shop settings: none; the mark must be 1 to 50', async () => {
    await api.ok('PUT', '/shop/settings', { body: { lowStockAlerts: false }, as: 'admin' });
    try {
      await api.ok('POST', '/shop/stock/adjust', { body: { variantId: v, mode: 'set', quantity: 10, reason: 'delivery' }, as: 'admin' });
      const d = await buy(8);
      expectEqual(await emailCount(d.order_id, 'shop_low_stock'), 0, 'with it off');
      const bad = await api.call('PUT', '/shop/settings', { body: { lowStockAt: 51 }, as: 'admin' });
      expect(bad.status === 400 && bad.message === 'Choose a number from 1 to 50.', `51: ${bad.status} ${bad.message}`);
      return `"${bad.message}"`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { lowStockAlerts: true }, as: 'admin' });
    }
  });
  await r.check('The office\'s "low" follows the school\'s mark (the summary says lowStockAt); families still see "Only N left" from 3', async () => {
    await api.ok('POST', '/shop/stock/adjust', { body: { variantId: v, mode: 'set', quantity: 8, reason: 'count' }, as: 'admin' });
    const at3 = await api.ok('GET', '/shop/summary', { as: 'office' });
    await api.ok('PUT', '/shop/settings', { body: { lowStockAt: 10 }, as: 'admin' });
    try {
      const at10 = await api.ok('GET', '/shop/summary', { as: 'office' });
      expect(at3.lowStockAt === 3 && at10.lowStockAt === 10 && at10.lowStock >= at3.lowStock + 1, `low ${at3.lowStock} at 3, ${at10.lowStock} at 10`);
      const shop = await api.ok('GET', pub, { ip: someNetwork() });
      const size = shop.products.find((p) => p.productId === cap.productId).variants[0];
      expectEqual([size.stock, size.left], ['in', null], 'what families see of 8 left');
      return `low ${at3.lowStock} at the mark 3, ${at10.lowStock} at 10`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { lowStockAt: 3 }, as: 'admin' });
    }
  });
}

async function handout() {
  r.section('13. Hand out (the person with only "Hand out shop orders")');
  const { polo } = state;
  const one2 = [{ variantId: polo.v['Adult L'], quantity: 2 }];
  const paid = (await quoteAndOrder(one2, { buyer: { name: 'Door Paid', email: 'door.paid@example.com', phone: '416 555 0111' }, student: { name: `Lina ${RUN}`, grade: '3' }, note: 'A family note' })).order;
  await api.ok('POST', `/shop/orders/${paid.order_id}/payment`, { body: { kind: 'cash' }, as: 'office' });
  await api.ok('PUT', `/shop/orders/${paid.order_id}/note`, { body: { officeNote: 'An office note' }, as: 'office' });
  const unpaid = (await quoteAndOrder([{ variantId: polo.v['Adult L'], quantity: 1 }], { buyer: { name: 'Door Unpaid', email: 'door.unpaid@example.com' }, student: { name: `Rami ${RUN}`, grade: '3' }, fulfilment: 'send_home' })).order;
  let list;
  await r.check('Sees the orders waiting (New or Ready), newest first, with grades, and no prices, totals, contact details or notes', async () => {
    list = await api.ok('GET', '/shop/handout/orders', { as: 'door' });
    const ids = list.orders.map((o) => o.orderId);
    expect(ids.includes(paid.order_id) && ids.includes(unpaid.order_id), 'this run\'s two orders aren\'t listed');
    expect(list.orders.every((o) => ['new', 'ready'].includes(o.status)), 'a handed-over or cancelled order is listed');
    const numbers = list.orders.map((o) => o.orderNumber);
    expectEqual(numbers, [...numbers].sort((a, b) => b - a), 'newest first');
    const text = JSON.stringify(list);
    for (const word of ['Cents', 'door.paid@example.com', '416 555 0111', 'A family note', 'An office note', 'buyer', 'Door Paid']) expect(!text.includes(word), `"${word}" is in the answer`);
    const row = list.orders.find((o) => o.orderId === paid.order_id);
    expect(row.paid === true && row.forWhom === `Lina ${RUN}` && row.grades.includes('3') && list.grades.includes('3'), `row ${JSON.stringify(row)}`);
    expect(list.orders.find((o) => o.orderId === unpaid.order_id).paid === false, 'the unpaid order reads paid');
    return `${list.orders.length} waiting; grades ${list.grades.join(', ')}`;
  });
  await r.check('Grade, pickup / sent home and the search filter the list', async () => {
    const g = await api.ok('GET', '/shop/handout/orders?grade=3', { as: 'door' });
    expect(g.orders.length >= 2 && g.orders.every((o) => o.grades.includes('3')), 'the grade filter');
    const home = await api.ok('GET', '/shop/handout/orders?fulfilment=send_home', { as: 'door' });
    expect(home.orders.every((o) => o.fulfilment === 'send_home') && home.orders.some((o) => o.orderId === unpaid.order_id), 'sent home');
    expectEqual((await api.ok('GET', `/shop/handout/orders?q=${encodeURIComponent(`Lina ${RUN}`)}`, { as: 'door' })).orders.map((o) => o.orderId), [paid.order_id], 'search by student');
    expectEqual((await api.ok('GET', `/shop/handout/orders?q=%23${unpaid.order_number}`, { as: 'door' })).orders.map((o) => o.orderId), [unpaid.order_id], 'search by #number');
    expectEqual((await api.ok('GET', '/shop/handout/orders?q=door.paid%40example', { as: 'door' })).orders, [], 'search by the buyer\'s email');
  });
  await r.check('Ticks items handed over (one, the rest, one taken back), with her name in the history', async () => {
    const lineId = list.orders.find((o) => o.orderId === paid.order_id).lines[0].lineId;
    const put = (body) => api.ok('PUT', `/shop/handout/orders/${paid.order_id}/handed-over`, { body, as: 'door' });
    expectEqual((await put({ lines: [{ lineId, handedOver: 1 }] })).handedOverCount, 1, 'after one');
    expectEqual((await put({ all: true })).status, 'handed_over', 'after the rest');
    const back = await put({ lines: [{ lineId, handedOver: 1 }] });
    expectEqual([back.status, back.handedOverCount], ['ready', 1], 'one taken back');
    const tooMany = await api.call('PUT', `/shop/handout/orders/${paid.order_id}/handed-over`, { body: { lines: [{ lineId, handedOver: 5 }] }, as: 'door' });
    expectEqual([tooMany.status, tooMany.code], [409, 'TOO_MANY'], 'five of two');
    const d = await api.ok('GET', `/shop/orders/${paid.order_id}`, { as: 'office' });
    const hers = d.history.map((h) => h.text).filter((t) => t.includes('Hana Yusuf'));
    expectEqual(hers.length, 3, `her entries in the history (${hers.join(' | ')})`);
    return hers.join(' | ');
  });
  await r.check('An order not paid yet can\'t be handed over here (the office takes payment); the office still can', async () => {
    const res = await api.call('PUT', `/shop/handout/orders/${unpaid.order_id}/handed-over`, { body: { all: true }, as: 'door' });
    expect(res.status === 409 && res.code === 'NOT_PAID' && res.message === 'Not paid yet. The office takes payment.', `answered ${res.status} ${res.code}`);
    expectEqual((await orderRow(unpaid.order_id)).status, 'new', 'the order');
    const d = await api.ok('PUT', `/shop/orders/${unpaid.order_id}/handed-over`, { body: { all: true }, as: 'office' });
    expectEqual(d.status, 'handed_over', 'handed over by the office');
    return `"${res.message}"`;
  });
  await r.check('Nothing else of the shop for her: summary, orders, products, stock, settings, payments refused; Shop holders use it too', async () => {
    const codes = [];
    for (const [method, p] of [
      ['GET', '/shop/summary'], ['GET', '/shop/orders'], ['GET', `/shop/orders/${paid.order_id}`], ['GET', '/shop/products'], ['GET', '/shop/stock'],
      ['GET', '/shop/settings'], ['POST', `/shop/orders/${paid.order_id}/payment`], ['PUT', `/shop/orders/${paid.order_id}/handed-over`], ['GET', '/payments/charges'],
    ]) codes.push((await api.call(method, p, { as: 'door', body: method === 'GET' ? undefined : {} })).status);
    expectEqual(codes, Array(9).fill(403), 'answers');
    expectEqual([(await api.call('GET', '/shop/handout/orders', { as: 'teacher' })).status, (await api.call('GET', '/shop/handout/orders', { as: 'office' })).status], [403, 200], 'a teacher, the Shop office person');
  });
  await r.check('Another school sees none of this school\'s orders here', async () => {
    const theirs = await api.ok('GET', '/shop/handout/orders', { as: 'otherAdmin' });
    expect(!theirs.orders.some((o) => o.orderId === paid.order_id), 'listed for the other school');
    const tick = await api.call('PUT', `/shop/handout/orders/${paid.order_id}/handed-over`, { body: { all: true }, as: 'otherAdmin' });
    expect(tick.status === 404 && tick.message === 'Order not found', `ticking it: ${tick.status} ${tick.message}`);
  });
}

async function counterSales() {
  r.section('14. Selling at the counter (the Shop office person)');
  const { polo, agenda, trip, bottle } = state;
  const one2 = [{ variantId: polo.v['Adult L'], quantity: 1 }];
  const sell = async (items, over = {}, as = 'office') => {
    const priced = await api.ok('POST', '/shop/orders/quote', { body: { items }, as: 'office' });
    return api.call('POST', '/shop/orders', {
      as,
      body: {
        clientKey: crypto.randomUUID(), items, buyer: { name: 'Counter Buyer', email: 'counter.buyer@example.com' }, handover: 'pickup', payment: { method: 'later' },
        expectedTotalCents: priced.totalCents, ...over,
      },
    });
  };
  const sold = async (items, over) => {
    const res = await sell(items, over);
    if (res.status !== 201) throw new Error(`the counter order answered ${res.status} ${res.code || ''} ${res.message || ''}`);
    return res.data;
  };
  const orderCount = async () => Number((await one('SELECT count(*)::int AS n FROM shop_orders WHERE school = $1', [SCHOOL.code])).n);

  await r.check('With the shop closed: families only, a passed order-by date and most per order don\'t apply; stock still does; cash, taken now', async () => {
    await api.ok('PUT', '/shop/settings', { body: { isOpen: false }, as: 'admin' });
    try {
      const q = await api.ok('POST', '/shop/orders/quote', { body: { items: [{ variantId: agenda.v['One size'], quantity: 5 }, { variantId: trip.v['One size'], quantity: 1 }, { variantId: bottle.v['One size'], quantity: 1 }] }, as: 'office' });
      expectEqual(q.lines.map((l) => l.problem && l.problem.code), [null, null, 'SOLD_OUT'], 'problems (families-only agenda over its 3, the closed trip shirt, the sold-out bottle)');
      const d = await sold([{ variantId: agenda.v['One size'], quantity: 5 }, { variantId: trip.v['One size'], quantity: 1 }], { handover: 'now', payment: { method: 'cash' } });
      expect(d.channel === 'counter' && d.placedBy === 'Nadia Rahman' && d.status === 'handed_over' && d.payment === 'paid' && d.handedOverCount === 6, `order ${JSON.stringify({ c: d.channel, by: d.placedBy, s: d.status, p: d.payment, h: d.handedOverCount })}`);
      state.counterCash = d;
      return `#${d.orderNumber}: ${d.history.map((h) => h.text).join(' | ')}`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { isOpen: true }, as: 'admin' });
    }
  });
  await r.check('Its emails: the family\'s confirmation and the ledger\'s receipt to the buyer; no new-order email to the office', async () => {
    const { orderId } = state.counterCash;
    const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [orderId]);
    expectEqual([await emailsTo(orderId, 'shop_order_received'), await emailCount(orderId, 'shop_order_new'), await emailsTo(charge.charge_id, 'payment_receipt')],
      [['counter.buyer@example.com'], 0, ['counter.buyer@example.com']], 'received, new-order, receipt');
  });
  await r.check('Part cash leaves the rest owed; a cheque; other; more than the total is refused and nothing is saved', async () => {
    const part = await sold(one2, { payment: { method: 'cash', amountCents: 1000 } });
    expect(part.payment === 'part_paid' && part.balanceCents === 3200 + addedTax(3200) - 1000, `part: ${part.payment} ${part.balanceCents}`);
    const cheque = await sold(one2, { payment: { method: 'cheque' } });
    const other = await sold(one2, { payment: { method: 'other', note: 'Gift card' } });
    expectEqual([cheque.payment, other.payment], ['paid', 'paid'], 'cheque, other');
    const before = await orderCount();
    const much = await sell(one2, { payment: { method: 'cash', amountCents: 999999 } });
    expect(much.status === 409 && much.code === 'TOO_MUCH', `too much: ${much.status} ${much.code}`);
    expectEqual(await orderCount(), before, 'orders after the refusal');
    return `"${much.message}"`;
  });
  await r.check('Card on their phone: saved unpaid with its pay link and QR code (refused without Stripe)', async () => {
    const res = await sell(one2, { payment: { method: 'card_link' } });
    if (!state.stripe) {
      expect(res.status === 409 && res.code === 'PAYMENTS_UNAVAILABLE', `without Stripe: ${res.status} ${res.code}`);
      return `"${res.message}" (no Stripe sandbox)`;
    }
    expectEqual(res.status, 201, 'answer');
    const d = res.data;
    expect(d.payment === 'to_pay' && d.can.payByCard && d.holdUntil, `order ${JSON.stringify({ p: d.payment, can: d.can.payByCard, hold: d.holdUntil })}`);
    const link = await api.ok('GET', `/shop/orders/${d.orderId}/pay-link`, { as: 'office' });
    expect(link.url.endsWith(d.orderPath) && /<svg/.test(link.svg), `link ${link.url}`);
    return link.url;
  });
  await r.check('Pay later, sent home: saved unpaid and held like any office order', async () => {
    const d = await sold(one2, { handover: 'send_home' });
    expect(d.status === 'new' && d.fulfilment === 'send_home' && d.payment === 'to_pay' && d.holdUntil, `order ${JSON.stringify({ s: d.status, f: d.fulfilment, p: d.payment })}`);
    return `held until ${d.holdUntil}`;
  });
  await r.check('A student found by name: the search offers her guardians; the order is hers, a guardian buying', async () => {
    const people = await api.ok('GET', '/shop/counter/people?q=noor', { as: 'office' });
    const noor = people.students.find((x) => x.name === 'Noor Haddad');
    expect(noor && noor.grade === '5' && noor.guardians.some((g) => g.email === person('parent').email && g.name === 'Layla Haddad'), `found ${JSON.stringify(people)}`);
    expectEqual((await api.ok('GET', '/shop/counter/people?q=n', { as: 'office' })).students, [], 'one letter');
    expectEqual((await api.ok('GET', '/shop/counter/people?q=noor', { as: 'otherAdmin' })).students, [], 'the other school');
    const g = noor.guardians.find((x) => x.email === person('parent').email);
    const d = await sold([{ variantId: agenda.v['One size'], quantity: 1, studentId: noor.studentId }], { buyer: { name: g.name, email: g.email } });
    expect(d.forWhom === 'Noor Haddad Gr 5' && d.buyerName === 'Layla Haddad' && d.lines[0].studentName === 'Noor Haddad', `order ${JSON.stringify({ f: d.forWhom, b: d.buyerName })}`);
    return `#${d.orderNumber} for ${d.forWhom}`;
  });
  await r.check('Someone who isn\'t a student, with no email: no email at all goes to the family; nobody named is refused', async () => {
    const d = await sold(one2, { buyer: { name: 'Mr Lee (a visitor)' }, payment: { method: 'cash' } });
    const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [d.orderId]);
    const mails = Number((await one('SELECT count(*)::int AS n FROM email_outbox WHERE subject_id = $1 OR subject_id = $2', [d.orderId, charge.charge_id])).n);
    expect(d.buyerEmail === null && !d.can.resendReceived && mails === 0, `email ${d.buyerEmail}, ${mails} email(s)`);
    const nobody = await sell(one2, { buyer: { name: '' } });
    expect(nobody.status === 400 && nobody.message === 'Add who it\'s for.', `nobody: ${nobody.status} ${nobody.message}`);
    return `"${nobody.message}"`;
  });
  await r.check('Stock is refused as online (the sold-out bottle); the same clientKey twice answers the first order', async () => {
    const out = await api.call('POST', '/shop/orders', {
      as: 'office',
      body: { clientKey: crypto.randomUUID(), items: [{ variantId: bottle.v['One size'], quantity: 1 }], buyer: { name: 'X' }, handover: 'pickup', payment: { method: 'later' }, expectedTotalCents: 1000 + addedTax(1000) },
    });
    expect(out.status === 409 && ['CART_CHANGED', 'OUT_OF_STOCK'].includes(out.code) && out.data.quote.lines[0].problem.code === 'SOLD_OUT', `sold out: ${out.status} ${out.code}`);
    const body = {
      clientKey: crypto.randomUUID(), items: one2, buyer: { name: 'Twice Buyer' }, handover: 'pickup', payment: { method: 'cash' }, expectedTotalCents: 3200 + addedTax(3200),
    };
    const first = await api.call('POST', '/shop/orders', { body, as: 'office' });
    const again = await api.call('POST', '/shop/orders', { body, as: 'office' });
    expect(first.status === 201 && again.status === 200 && again.data.orderId === first.data.orderId, `answers ${first.status}, ${again.status}`);
    expectEqual(Number((await one('SELECT count(*)::int AS n FROM shop_orders WHERE client_key = $1', [body.clientKey])).n), 1, 'orders with that key');
    return `"${out.message}"`;
  });
  await r.check('A counter sale that takes a size to the mark sends the low-stock email', async () => {
    const mug = await makeProduct({ name: QA('Counter mug'), priceCents: 900, variants: [{ label: 'One size', priceCents: null, stockQty: 4, hidden: false }] });
    const d = await sold([{ variantId: mug.v['One size'], quantity: 2 }], { buyer: { name: 'Mug Buyer' } });
    expectEqual((await emailsTo(d.orderId, 'shop_low_stock')).length, 3, 'low-stock emails');
  });
  await r.check('The Orders list says Counter and by whom, and filters by it', async () => {
    const counterOnes = await api.ok('GET', '/shop/orders?channel=counter', { as: 'office' });
    expect(counterOnes.orders.length > 0 && counterOnes.orders.every((o) => o.channel === 'counter' && o.placedBy), 'the Counter filter');
    expect(counterOnes.orders.some((o) => o.orderId === state.counterCash.orderId), 'the cash sale isn\'t listed');
    const online = await api.ok('GET', '/shop/orders?channel=online', { as: 'office' });
    expect(online.orders.every((o) => o.channel === 'online' && o.placedBy === null), 'the online filter');
    return `${counterOnes.orders.length} counter order(s) on the first page, by ${[...new Set(counterOnes.orders.map((o) => o.placedBy))].join(', ')}`;
  });
  await r.check('The pay link for an unpaid online order too; refused when nothing is owed', async () => {
    const o = (await quoteAndOrder(one2, { buyer: { name: 'Pay Link Family', email: 'paylink@example.com' } })).order;
    const res = await api.call('GET', `/shop/orders/${o.order_id}/pay-link`, { as: 'office' });
    if (state.stripe) expect(res.status === 200 && res.data.url.endsWith(`/pay/${o.public_token}`), `online order: ${res.status}`);
    else expect(res.status === 409 && res.code === 'PAYMENTS_UNAVAILABLE', `online order without Stripe: ${res.status} ${res.code}`);
    const paid = await api.call('GET', `/shop/orders/${state.counterCash.orderId}/pay-link`, { as: 'office' });
    expect(paid.status === 409 && paid.code === 'NOTHING_OWED', `a paid order: ${paid.status} ${paid.code}`);
    return state.stripe ? res.data.url : `"${res.message}"`;
  });
  await r.check('Only the Shop permission: the hand-out person and a teacher are refused', async () => {
    const codes = [];
    for (const as of ['door', 'teacher']) {
      codes.push((await api.call('POST', '/shop/orders/quote', { body: { items: one2 }, as })).status);
      codes.push((await api.call('POST', '/shop/orders', { body: {}, as })).status);
      codes.push((await api.call('GET', '/shop/counter/people?q=noor', { as })).status);
      codes.push((await api.call('GET', `/shop/orders/${state.counterCash.orderId}/pay-link`, { as })).status);
    }
    expectEqual(codes, Array(8).fill(403), 'answers');
  });
}

// ─── Slice 6: options, and limits on who can buy ─────────────────────

async function optionsAndLimits() {
  r.section('15. Options, and limits on who can buy (slice 6)');
  const SIZE = { name: 'Size', values: ['Youth S', 'Youth M', 'Adult L'] };
  const COLOUR = { name: 'Colour', values: ['Navy', 'White'] };
  const pp = (p) => `/shop/products/${p.productId}`;
  const shopAsParent = await api.ok('GET', pub, { as: 'parent', ip: someNetwork() });
  const noor = shopAsParent.viewer.children.find((c) => c.name === 'Noor Haddad').studentId;
  const zayd = shopAsParent.viewer.children.find((c) => c.name === 'Zayd Haddad').studentId;
  const parentBuyer = { buyer: { name: 'Layla Haddad', email: person('parent').email }, student: undefined, note: null };
  const asParent = (items) => quoteAndOrder(items, parentBuyer, { as: 'parent' });
  const parentQuote = async (items) => (await quote(items, { as: 'parent' })).data;
  const problemsOf = (qd) => qd.lines.map((l) => l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity]);
  const cancelled = async (o) => api.ok('POST', `/shop/orders/${o.order_id}/cancel`, { body: { restock: true, notify: false }, as: 'office' });

  await r.check('Shop settings answer the school\'s grades, for "Only for certain grades"', async () => {
    const s = await api.ok('GET', '/shop/settings', { as: 'admin' });
    expectEqual(s.grades, ['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8'], 'grades');
    return s.grades.join(', ');
  });
  await r.check('A product made with the old sizes body reads as one option "Size", each size its value', async () => {
    const p = await api.ok('GET', pp(state.polo), { as: 'admin' });
    expectEqual(p.options, [{ name: 'Size', values: ['Youth XS', 'Youth S', 'Youth M', 'Adult L', 'Old size'] }], 'options');
    expect(p.variants.every((v) => v.optionValues.length === 1 && v.optionValues[0] === v.label), 'optionValues');
    return `${p.options[0].name}: ${p.options[0].values.join(', ')}`;
  });

  let polo;
  const v = () => polo.v;
  await r.check('A product with two options: each combination its own price and stock, two hidden, named from their values', async () => {
    polo = await makeProduct({
      name: QA('Polo in colours'), priceCents: 2800, taxRateId: TAX.taxRateId, options: [SIZE, COLOUR],
      variants: [
        { optionValues: ['Youth S', 'Navy'], stockQty: 5 },
        { optionValues: ['Youth S', 'White'], stockQty: 4 },
        { optionValues: ['Youth M', 'Navy'], priceCents: 3000 },
        { optionValues: ['Youth M', 'White'], stockQty: 0 },
        { optionValues: ['Adult L', 'Navy'], hidden: true },
        { optionValues: ['Adult L', 'White'], hidden: true },
      ],
    });
    expectEqual(polo.options, [SIZE, COLOUR], 'options');
    expectEqual(polo.variants.map((x) => [x.label, x.effectivePriceCents, x.stockQty, x.hidden]), [
      ['Youth S / Navy', 2800, 5, false], ['Youth S / White', 2800, 4, false], ['Youth M / Navy', 3000, null, false],
      ['Youth M / White', 2800, 0, false], ['Adult L / Navy', 2800, null, true], ['Adult L / White', 2800, null, true],
    ], 'combinations');
    expectEqual(polo.priceRange, { minCents: 2800, maxCents: 3000 }, 'price range');
    return polo.variants.map((x) => x.label).join(', ');
  });
  await r.check('A value added makes its combinations (no own price, not counted); removed again, they go', async () => {
    const keep = polo.variants.map((x) => ({ variantId: x.variantId, optionValues: x.optionValues }));
    const added = await api.ok('PUT', `${pp(polo)}/variants`, {
      as: 'admin',
      body: { options: [SIZE, { name: 'Colour', values: ['Navy', 'White', 'Red'] }], variants: [...keep, ...SIZE.values.map((size) => ({ optionValues: [size, 'Red'] }))] },
    });
    const red = added.variants.filter((x) => x.optionValues[1] === 'Red');
    expectEqual(red.map((x) => [x.label, x.priceCents, x.stockQty, x.hidden]), [['Youth S / Red', null, null, false], ['Youth M / Red', null, null, false], ['Adult L / Red', null, null, false]], 'the Red ones');
    const back = await api.ok('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { options: [SIZE, COLOUR], variants: keep } });
    expectEqual(back.variants.map((x) => x.variantId), polo.variants.map((x) => x.variantId), 'after removing Red');
    expectEqual(Number((await one('SELECT count(*)::int AS n FROM shop_variants WHERE product_id = $1', [polo.productId])).n), 6, 'variants in the table (never-ordered ones deleted)');
    return `${red.length} added, then removed`;
  });
  await r.check('The office\'s mistakes in the product\'s voice: the 200 cap, an option twice, a choice twice, the old body on a two-option product', async () => {
    const twenty = Array.from({ length: 20 }, (_, i) => `C${i + 1}`);
    const cap = await api.call('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { options: [{ name: 'Size', values: twenty.slice(0, 12) }, { name: 'Colour', values: twenty }], variants: [] } });
    expect(cap.status === 400 && cap.message === 'A product can have up to 200 combinations. This would make 240.', `240: ${cap.status} ${cap.message}`);
    const twice = await api.call('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { options: [COLOUR, { name: 'colour', values: ['Red'] }], variants: [] } });
    expect(twice.status === 400 && twice.message === 'You have two options called Colour.', `two Colours: ${twice.message}`);
    const navy = await api.call('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { options: [{ name: 'Colour', values: ['Navy', 'navy'] }], variants: [] } });
    expect(navy.status === 400 && navy.message === 'Colour has Navy twice.', `Navy twice: ${navy.message}`);
    const old = await api.call('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { hasSizes: true, variants: [...polo.variants.map((x) => ({ variantId: x.variantId, label: x.label })), { label: 'Adult XL' }] } });
    expect(old.status === 409 && old.code === 'HAS_OPTIONS', `the old body adding a size: ${old.status} ${old.code}`);
    const stockOnly = await api.ok('PUT', `${pp(polo)}/variants`, { as: 'admin', body: { hasSizes: true, variants: polo.variants.map((x) => ({ variantId: x.variantId, label: x.label })) } });
    expectEqual(stockOnly.options, [SIZE, COLOUR], 'the old body with its own labels keeps the options');
    return `"${cap.message}" / "${old.message}"`;
  });
  await r.check('A photo tied to a value ("this is the White one"); one that names no value is refused', async () => {
    const imageId = polo.images[0].imageId;
    const p = await api.ok('PATCH', `${pp(polo)}/images/${imageId}`, { body: { optionIndex: 1, optionValue: 'white' }, as: 'admin' });
    expectEqual([p.images[0].optionIndex, p.images[0].optionValue], [1, 'White'], 'the photo\'s choice');
    const bad = await api.call('PATCH', `${pp(polo)}/images/${imageId}`, { body: { optionIndex: 1, optionValue: 'Red' }, as: 'admin' });
    expect(bad.status === 400, `Red: ${bad.status}`);
    const half = await api.call('PATCH', `${pp(polo)}/images/${imageId}`, { body: { optionIndex: 1 }, as: 'admin' });
    expect(half.status === 400, `an option without a value: ${half.status}`);
    return `"${bad.message}"`;
  });
  await r.check('What families see: a row of choices per option (only values with a combination shown), each variant\'s values, the photo\'s choice, no stock above 3', async () => {
    const shopNow = await api.ok('GET', pub, { ip: someNetwork() });
    const p = shopNow.products.find((x) => x.productId === polo.productId);
    expectEqual(p.options, [{ name: 'Size', values: ['Youth S', 'Youth M'] }, COLOUR], 'options (Adult L is all hidden)');
    expectEqual(p.variants.map((x) => [x.label, x.optionValues.join('|'), x.priceCents, x.stock]), [
      ['Youth S / Navy', 'Youth S|Navy', 2800, 'in'], ['Youth S / White', 'Youth S|White', 2800, 'in'], ['Youth M / Navy', 'Youth M|Navy', 3000, 'in'], ['Youth M / White', 'Youth M|White', 2800, 'out'],
    ], 'variants');
    expectEqual([p.images[0].optionIndex, p.images[0].optionValue, p.grades, p.limitLine], [1, 'White', [], null], 'the photo, grades, limit line');
    expect(!/"stockQty"/.test(JSON.stringify(p)), 'a stock count in the public answer');
    return `${p.options.map((o) => `${o.name}: ${o.values.join('/')}`).join('; ')}`;
  });
  let guestOrder;
  await r.check('A combination through a quote and an order: its label on the line, the charge and the stock list', async () => {
    const placed = await quoteAndOrder([{ variantId: v()['Youth S / Navy'], quantity: 2 }], { buyer: { name: 'Combo Guest', email: 'combo.guest@example.com' } });
    guestOrder = placed.order;
    expectEqual(placed.quote.lines[0].sizeLabel, 'Youth S / Navy', 'the quote\'s line');
    const line = await one('SELECT variant_label FROM shop_order_lines WHERE order_id = $1', [guestOrder.order_id]);
    expectEqual(line.variant_label, 'Youth S / Navy', 'the order line');
    const cl = await one('SELECT cl.label FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1', [guestOrder.order_id]);
    expectEqual(cl.label, `${polo.name} · Youth S / Navy`, 'the charge line');
    const stock = (await api.ok('GET', '/shop/stock', { as: 'admin' })).find((x) => x.variantId === v()['Youth S / Navy']);
    expectEqual([stock.label, stock.optionValues, stock.stockQty], ['Youth S / Navy', ['Youth S', 'Navy'], 3], 'the stock row');
    return `#${guestOrder.order_number}`;
  });
  await r.check('Swap across combinations: other combinations with their values; a different price refused; same price swapped, stock both ways', async () => {
    const d = await api.ok('GET', `/shop/orders/${guestOrder.order_id}`, { as: 'office' });
    const lineId = d.lines[0].lineId;
    const opts = await api.ok('GET', `/shop/orders/${guestOrder.order_id}/swap-options/${lineId}`, { as: 'office' });
    const by = Object.fromEntries(opts.options.map((o) => [o.label, o]));
    expect(by['Youth S / White'] && by['Youth S / White'].samePrice && by['Youth S / White'].optionValues.join() === 'Youth S,White', `options ${JSON.stringify(opts.options)}`);
    expect(by['Youth M / Navy'] && !by['Youth M / Navy'].samePrice, 'Youth M / Navy reads the same price');
    const dear = await api.call('POST', `/shop/orders/${guestOrder.order_id}/swap`, { body: { lineId, variantId: v()['Youth M / Navy'] }, as: 'office' });
    expect(dear.status === 409 && dear.code === 'DIFFERENT_PRICE', `different price: ${dear.status} ${dear.code}`);
    const after = await api.ok('POST', `/shop/orders/${guestOrder.order_id}/swap`, { body: { lineId, variantId: v()['Youth S / White'] }, as: 'office' });
    expectEqual(after.lines[0].sizeLabel, 'Youth S / White', 'the line');
    expectEqual([await stockOf(v()['Youth S / Navy']), await stockOf(v()['Youth S / White'])], [5, 2], 'stock (S / Navy, S / White)');
  });
  await r.check('The same combination for two children: two lines; stock and most per order count its total; stock taken once', async () => {
    const S = v()['Youth S / Navy'];
    const over = await parentQuote([{ variantId: S, quantity: 3, studentId: noor }, { variantId: S, quantity: 3, studentId: zayd }]);
    expectEqual(problemsOf(over), [['LIMITED', 'You can order up to 5 of these.', 2], ['LIMITED', 'You can order up to 5 of these.', 2]], '3 + 3 of 5 left');
    const placed = await asParent([{ variantId: S, quantity: 3, studentId: noor }, { variantId: S, quantity: 2, studentId: zayd }]);
    const ls = await q('SELECT variant_label, quantity, student_name FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [placed.order.order_id]);
    expectEqual(ls.map((l) => [l.variant_label, l.quantity, l.student_name]), [['Youth S / Navy', 3, 'Noor Haddad'], ['Youth S / Navy', 2, 'Zayd Haddad']], 'the lines');
    const moves = await q('SELECT delta FROM shop_stock_movements WHERE order_id = $1', [placed.order.order_id]);
    expectEqual(moves.map((m) => m.delta), [-5], 'stock movements');
    return `#${placed.order.order_number}: "${over.lines[0].problem.message}"`;
  });

  let kit;
  await r.check('A product for Grades 1 to 3: a guest signs in; Zayd (Grade 2) can, Noor (Grade 5) can\'t; a line for no child asks who', async () => {
    kit = await makeProduct({ name: QA('Reading kit'), priceCents: 1500, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }], extra: { grades: ['1', '2', '3'] } });
    const guest = (await api.ok('GET', pub, { ip: someNetwork() })).products.find((x) => x.productId === kit.productId);
    expectEqual([guest.blocked, guest.limitLine], ['sign_in', 'For Grades 1 to 3'], 'for a guest');
    expectEqual(problemsOf((await quote([{ variantId: kit.v['One size'], quantity: 1 }])).data), [['SIGN_IN', 'Sign in to order this.', undefined]], 'a guest\'s quote');
    const k = kit.v['One size'];
    const qd = await parentQuote([{ variantId: k, quantity: 1, studentId: noor }, { variantId: k, quantity: 1, studentId: zayd }, { variantId: k, quantity: 1 }]);
    expectEqual(problemsOf(qd), [['NOT_FOR_GRADE', 'This is for Grades 1 to 3. Noor is in Grade 5.', undefined], null, ['CHOOSE_CHILD', 'Say who this is for.', undefined]], 'problems');
    const wrong = await placeOrder([{ variantId: k, quantity: 1, studentId: noor }], { ...parentBuyer, expectedTotalCents: 1500 }, { as: 'parent' });
    expect(wrong.status === 409 && wrong.code === 'CART_CHANGED', `Noor's order: ${wrong.status} ${wrong.code}`);
    const right = await asParent([{ variantId: k, quantity: 1, studentId: zayd }]);
    return `#${right.order.order_number} for Zayd; "${qd.lines[0].problem.message}"`;
  });

  let scarf;
  await r.check('At most 1 per student: reached, what is left, a cancelled order not counting', async () => {
    scarf = await makeProduct({ name: QA('Spirit scarf'), priceCents: 2000, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }], extra: { limitQty: 1, limitPer: 'student' } });
    const sv = scarf.v['One size'];
    expectEqual(scarf.limitLine, '1 per student', 'the office\'s line');
    const first = await asParent([{ variantId: sv, quantity: 1, studentId: noor }]);
    expectEqual(problemsOf(await parentQuote([{ variantId: sv, quantity: 1, studentId: noor }])), [['LIMIT_REACHED', 'You can order 1 per student. Noor already has one.', undefined]], 'Noor again');
    expectEqual(problemsOf(await parentQuote([{ variantId: sv, quantity: 2, studentId: zayd }])), [['LIMIT_REACHED', 'You can order 1 per student.', 1]], 'two for Zayd');
    await cancelled(first.order);
    expectEqual(problemsOf(await parentQuote([{ variantId: sv, quantity: 1, studentId: noor }])), [null], 'after cancelling hers');
    return `"${'You can order 1 per student. Noor already has one.'}"`;
  });
  await r.check('At most 1 per student: three orders at once for Noor, one placed, the others told', async () => {
    const items = [{ variantId: scarf.v['One size'], quantity: 1, studentId: noor }];
    const qd = await parentQuote(items);
    const all = await Promise.all([1, 2, 3].map(() => placeOrder(items, { ...parentBuyer, expectedTotalCents: qd.totalCents }, { as: 'parent' })));
    const won = all.filter((x) => x.status === 201);
    const lost = all.filter((x) => x.status === 409 && x.code === 'CART_CHANGED' && x.data.quote.lines[0].problem.code === 'LIMIT_REACHED');
    expect(won.length === 1 && lost.length === 2, `answers ${all.map((x) => `${x.status} ${x.code || ''}`).join(', ')}`);
    return all.map((x) => x.status).join(', ');
  });
  await r.check('At most 2 per family: across both children, part left, then reached; two at once (1 per family) only one placed', async () => {
    const gala = await makeProduct({ name: QA('Gala ticket'), priceCents: 1000, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }], extra: { limitQty: 2, limitPer: 'family' } });
    const g = gala.v['One size'];
    await asParent([{ variantId: g, quantity: 1, studentId: noor }]);
    expectEqual(problemsOf(await parentQuote([{ variantId: g, quantity: 2, studentId: zayd }])), [['LIMIT_REACHED', 'Only 1 more for your family.', 1]], 'two for Zayd');
    await asParent([{ variantId: g, quantity: 1, studentId: zayd }]);
    expectEqual(problemsOf(await parentQuote([{ variantId: g, quantity: 1, studentId: noor }])), [['LIMIT_REACHED', 'Your family can order 2 of these. You already have 2.', undefined]], 'one more for Noor');
    const pass = await makeProduct({ name: QA('Family pass'), priceCents: 1000, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }], extra: { limitQty: 1, limitPer: 'family' } });
    const pv = pass.v['One size'];
    const all = await Promise.all([noor, zayd, noor].map((studentId) => placeOrder([{ variantId: pv, quantity: 1, studentId }], { ...parentBuyer, expectedTotalCents: 1000 }, { as: 'parent' })));
    expectEqual(all.map((x) => x.status).sort(), [201, 409, 409], 'answers to three at once');
    return `${gala.limitLine}; ${pass.limitLine}`;
  });
  await r.check('The counter ignores grades and limits (Noor, Grade 5, three of a 1-per-student scarf and a Grades 1 to 3 kit), and is shown them', async () => {
    const items = [{ variantId: kit.v['One size'], quantity: 2, studentId: noor }, { variantId: scarf.v['One size'], quantity: 3, studentId: noor }];
    const qd = await api.ok('POST', '/shop/orders/quote', { body: { items }, as: 'office' });
    expectEqual(qd.lines.map((l) => l.problem), [null, null], 'the counter\'s quote');
    const res = await api.call('POST', '/shop/orders', {
      as: 'office', body: { clientKey: crypto.randomUUID(), items, buyer: { name: 'Layla Haddad' }, handover: 'pickup', payment: { method: 'later' }, expectedTotalCents: qd.totalCents },
    });
    expectEqual(res.status, 201, 'the counter order');
    const list = await api.ok('GET', `/shop/products?q=${encodeURIComponent(QA(''))}`, { as: 'office' });
    const lines = list.products.filter((p) => [kit.productId, scarf.productId].includes(p.productId)).map((p) => p.limitLine).sort();
    expectEqual(lines, ['1 per student', 'For Grades 1 to 3'], 'the lines the counter shows');
    return `#${res.data.orderNumber}: ${lines.join(' / ')}`;
  });
}

// ─── Slice 7: bundles ────────────────────────────────────────────────

async function bundlesSlice() {
  r.section('16. Bundles (slice 7)');
  const SIZE = (values) => ({ name: 'Size', values });
  const pp = (id) => `/shop/products/${id}`;
  const op = (o) => `/shop/orders/${o.order_id}`;
  const adjust = (variantId, quantity) => api.ok('POST', '/shop/stock/adjust', { body: { variantId, mode: 'set', quantity, reason: 'count' }, as: 'admin' });
  let polo;
  let kilt;
  let agenda;
  let kit;
  let item;
  const kitV = () => kit.variants[0].variantId;
  /** A cart line of the kit: the polo's and the kilt's sizes chosen (the agenda has nothing to choose). */
  const kitLine = ({ quantity = 1, size = 'Youth S', kiltSize = '8' } = {}) => ({
    variantId: kitV(),
    quantity,
    choices: [
      ...(size ? [{ itemId: item.polo, variantId: polo.v[size] }] : []),
      ...(kiltSize ? [{ itemId: item.kilt, variantId: kilt.v[kiltSize] }] : []),
    ],
  });
  const problemsOf = (qd) => qd.lines.map((l) => l.problem && [l.problem.code, l.problem.message, l.problem.availableQuantity]);
  const kitBuyer = { buyer: { name: 'Kit Family', email: 'kit.family@example.com' }, student: { name: `Kit Student ${RUN}`, grade: '1' } };
  /** The words without this run's "QA abcd " in front of each product's name. */
  const bare = (words) => words.split(QA('')).join('');

  await r.check('Making a bundle: its items with how many, what the family chooses (no hidden size), the stock note, the saving, the checklist', async () => {
    polo = await makeProduct({
      name: QA('Kit polo'), priceCents: 2800, options: [SIZE(['Youth S', 'Youth M', 'Youth XL', 'Youth L'])],
      variants: [{ optionValues: ['Youth S'], stockQty: 10 }, { optionValues: ['Youth M'], stockQty: 2, priceCents: 3500 }, { optionValues: ['Youth XL'], stockQty: 0 }, { optionValues: ['Youth L'], hidden: true }],
    });
    // The kilt and the agenda are drafts: sold nowhere else, only in the kit.
    kilt = await makeProduct({
      name: QA('Kit kilt'), priceCents: 3500, onSale: false, options: [SIZE(['6', '8'])], variants: [{ optionValues: ['6'] }, { optionValues: ['8'], priceCents: 3000, stockQty: 4 }],
    });
    agenda = await makeProduct({ name: QA('Kit agenda'), priceCents: 1200, onSale: false, withPhoto: false, variants: [{ label: 'One size', priceCents: null, stockQty: 9, hidden: false }] });
    const made = await api.call('POST', '/shop/products', { body: { name: QA('Grade 1 starter kit'), kind: 'bundle' }, as: 'admin' });
    expectEqual(made.status, 201, 'making it');
    state.products.push(made.data.productId);
    expectEqual([made.data.kind, made.data.items, made.data.saleProblems], ['bundle', [], ['Give it a price.', 'Add at least one item.']], 'a new bundle');
    await api.ok('PATCH', pp(made.data.productId), { body: { priceCents: 7000, taxRateId: TAX.taxRateId, description: 'Everything for Grade 1, made by the QA kit.' }, as: 'admin' });
    kit = await api.ok('PUT', `${pp(made.data.productId)}/items`, {
      body: { items: [{ productId: polo.productId, quantity: 1 }, { productId: kilt.productId, quantity: 1 }, { productId: agenda.productId, quantity: 2 }] }, as: 'admin',
    });
    expectEqual(kit.items.map((i) => [i.name, i.quantity, i.status, i.options.map((o) => `${o.name}: ${o.values.join('/')}`).join(), i.combinations, i.stockLine]), [
      [polo.name, 1, 'active', 'Size: Youth S/Youth M/Youth XL', 3, 'Youth XL sold out · 1 other low'],
      [kilt.name, 1, 'draft', 'Size: 6/8', 2, 'All in stock'],
      [agenda.name, 2, 'draft', '', 1, 'In stock'],
    ], 'its items');
    // On their own: 2800 (the cheapest polo that can be chosen) + 3000 (the kilt in 8) + 2 × 1200 = 8200, for 7000.
    expectEqual([kit.savingCents, kit.saleProblems], [1200, []], 'the saving and the checklist');
    kit = await api.ok('POST', `${pp(kit.productId)}/status`, { body: { status: 'active' }, as: 'admin' });
    item = { polo: kit.items[0].itemId, kilt: kit.items[1].itemId, agenda: kit.items[2].itemId };
    const p = await api.ok('GET', pp(polo.productId), { as: 'admin' });
    expectEqual([p.inBundles.map((b) => [b.name, b.status]), p.canDelete], [[[kit.name, 'active']], false], 'the polo knows its bundle');
    return `"${bare(kit.name)}" for ${money(7000)}, saving ${money(kit.savingCents)}; ${kit.items.map((i) => `${i.quantity} × ${bare(i.name)}: ${i.stockLine}`).join(', ')}`;
  });
  await r.check('The office\'s mistakes: a bundle in a bundle, a product twice, 13 items, 11 of one; a bundle has no options or stock of its own', async () => {
    const say = async (items) => {
      const res = await api.call('PUT', `${pp(kit.productId)}/items`, { body: { items }, as: 'admin' });
      return [res.status, res.message];
    };
    expectEqual(await say([{ productId: kit.productId, quantity: 1 }]), [400, 'A bundle can\'t contain another bundle.'], 'itself');
    expectEqual(await say([{ productId: polo.productId, quantity: 1 }, { productId: polo.productId, quantity: 2 }]), [400, `Add ${polo.name} once and set how many.`], 'twice');
    expectEqual(await say(Array.from({ length: 13 }, () => ({ productId: polo.productId, quantity: 1 }))), [400, 'A bundle can have up to 12 items.'], '13 items');
    expectEqual(await say([{ productId: polo.productId, quantity: 11 }]), [400, 'Choose how many of each item, from 1 to 10.'], '11 of one');
    const options = await api.call('PUT', `${pp(kit.productId)}/variants`, { body: { options: [], variants: [{ stockQty: 5 }] }, as: 'admin' });
    expect(options.status === 409 && options.code === 'IS_A_BUNDLE', `its options: ${options.status} ${options.code}`);
    const stock = await api.call('POST', '/shop/stock/adjust', { body: { variantId: kitV(), mode: 'set', quantity: 5, reason: 'count' }, as: 'admin' });
    expect(stock.status === 409 && stock.code === 'IS_A_BUNDLE', `its stock: ${stock.status} ${stock.code}`);
    const rows = await api.ok('GET', '/shop/stock', { as: 'admin' });
    expect(!rows.some((x) => x.productId === kit.productId) && rows.some((x) => x.productId === kilt.productId), 'Stock lists the bundle (or not its draft kilt)');
    const listed = await api.ok('GET', `/shop/products?kind=bundle&q=${encodeURIComponent(QA(''))}`, { as: 'admin' });
    expectEqual(listed.products.map((x) => x.productId), [kit.productId], 'the Bundles filter');
    return `"${options.message}"`;
  });
  await r.check('What families see: the bundle with its items, what can be chosen of each, stock judged for one bundle, the price and the saving', async () => {
    const p = (await api.ok('GET', pub, { ip: someNetwork() })).products.find((x) => x.productId === kit.productId);
    expect(p && p.kind === 'bundle' && p.savingCents === 1200 && p.blocked === null && p.priceRange.minCents === 7000, `the bundle ${JSON.stringify(p && { k: p.kind, s: p.savingCents, b: p.blocked })}`);
    expectEqual(p.variants.map((x) => [x.variantId, x.stock, x.maxQuantity]), [[kitV(), 'in', 4]], 'its one variant (9 agendas, two a bundle: 4 at most)');
    expectEqual(p.items.map((i) => [i.name, i.quantity, i.options.length, i.variants.map((x) => `${x.label} ${x.stock}${x.left ? ` ${x.left}` : ''}`).join(', ')]), [
      [polo.name, 1, 1, 'Youth S in, Youth M low 2, Youth XL out'], [kilt.name, 1, 1, '6 in, 8 in'], [agenda.name, 2, 0, 'One size in'],
    ], 'its items');
    expect(!/"stockQty"/.test(JSON.stringify(p)), 'a stock count in the public answer');
    return p.items.map((i) => `${i.quantity} × ${bare(i.name)}`).join(', ');
  });
  await r.check('Quotes: an item still to choose, an item sold out, limited by an item\'s stock, two choices two lines, tax on the bundle\'s price', async () => {
    expectEqual(problemsOf((await quote([{ variantId: kitV(), quantity: 1 }])).data), [['CHOOSE_ITEMS', `Choose a size for ${polo.name}.`, undefined]], 'no choices');
    expectEqual(problemsOf((await quote([kitLine({ size: 'Youth XL' })])).data), [['SOLD_OUT', `${polo.name} · Youth XL is sold out.`, undefined]], 'Youth XL');
    expectEqual(problemsOf((await quote([kitLine({ size: 'Youth M', quantity: 3 })])).data), [['LIMITED', `Only 2 of ${polo.name} · Youth M left.`, 2]], '3 with Youth M');
    expectEqual(problemsOf((await quote([kitLine({ quantity: 5 })])).data), [['LIMITED', 'You can order up to 4 of these.', 4]], '5 (4 kilts in 8, 9 agendas at two each)');
    const two = (await quote([kitLine(), kitLine({ size: 'Youth M' })])).data;
    expectEqual(two.lines.map((l) => [l.kind, l.parts[0].label]), [['bundle', 'Youth S'], ['bundle', 'Youth M']], 'two choices, two lines');
    const d = (await quote([kitLine({ quantity: 2 })])).data;
    expectEqual([d.subtotalCents, d.taxCents, d.totalCents], [14000, addedTax(14000), 14000 + addedTax(14000)], 'two kits, HST on top');
    expectEqual(d.lines[0].parts.map((x) => [x.label, x.quantity]), [['Youth S', 2], ['8', 2], [null, 4]], 'the parts');
    return `"${bare(`Only 2 of ${polo.name} · Youth M left.`)}"`;
  });
  let a;
  await r.check('An order of two kits and a polo on its own: one bundle line with the price, its items under it, stock taken from the items, the charge\'s one line', async () => {
    const placed = await quoteAndOrder([kitLine({ quantity: 2 }), { variantId: polo.v['Youth S'], quantity: 1 }], kitBuyer);
    a = placed.order;
    expectEqual([a.subtotal_cents, a.tax_cents, a.total_cents], [16800, addedTax(14000), 16800 + addedTax(14000)], 'the order\'s totals');
    const ls = await q('SELECT kind, parent_line_id IS NOT NULL AS under, product_name, variant_label, quantity, amount_cents FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [a.order_id]);
    expectEqual(ls.map((l) => [l.kind, l.under, l.product_name, l.variant_label, l.quantity, l.amount_cents]), [
      ['bundle', false, kit.name, null, 2, 14000], ['part', true, polo.name, 'Youth S', 2, 0], ['part', true, kilt.name, '8', 2, 0], ['part', true, agenda.name, null, 4, 0],
      ['item', false, polo.name, 'Youth S', 1, 2800],
    ], 'the lines');
    const cl = await q('SELECT cl.label, cl.quantity, cl.amount_cents FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1 ORDER BY cl.sort_order', [a.order_id]);
    expectEqual(cl.map((l) => [l.label, l.quantity, l.amount_cents]), [[kit.name, 2, 14000], [`${polo.name} · Youth S`, 1, 2800]], 'the charge\'s lines');
    expectEqual([await stockOf(polo.v['Youth S']), await stockOf(kilt.v['8']), await stockOf(agenda.v['One size']), await stockOf(kitV())], [7, 2, 5, null], 'stock (polo S, kilt 8, agendas, the bundle)');
    const moves = await q('SELECT delta FROM shop_stock_movements WHERE order_id = $1 ORDER BY delta', [a.order_id]);
    expectEqual(moves.map((m) => m.delta), [-4, -3, -2], 'one movement per size');
    expectEqual((await emailsTo(a.order_id, 'shop_low_stock')).length, 3, 'low-stock emails (the kilt in 8 went to 2)');
    return `#${a.order_number}, ${money(a.total_cents)}`;
  });
  await r.check('The office\'s order, slips, hand out and the family\'s page read the bundle as its name with its items under it', async () => {
    const d = await api.ok('GET', op(a), { as: 'office' });
    expectEqual(d.lines.map((l) => [l.kind, l.parentLineId === d.lines[0].lineId, l.canSwap]), [
      ['bundle', false, false], ['part', true, true], ['part', true, true], ['part', true, false], ['item', false, true],
    ], 'the lines (kind, under the bundle, can be swapped)');
    const summary = `${kit.name} × 2 (${polo.name} · Youth S, ${kilt.name} · 8, ${agenda.name} × 2) · ${polo.name} · Youth S`;
    expectEqual([d.itemCount, d.itemsSummary], [9, summary], 'the count of things and the items line');
    const slip = (await api.ok('GET', `/shop/orders/slips?ids=${a.order_id}`, { as: 'office' })).slips[0];
    expectEqual(slip.lines.map((l) => l.kind), ['bundle', 'part', 'part', 'part', 'item'], 'the slip');
    const ho = (await api.ok('GET', `/shop/handout/orders?q=%23${a.order_number}`, { as: 'door' })).orders[0];
    expectEqual([ho.itemCount, ho.lines.map((l) => l.kind)], [9, ['bundle', 'part', 'part', 'part', 'item']], 'hand out');
    const page = (await orderPage(a.public_token)).data;
    expectEqual(page.order.items.map((i) => [i.kind, i.name, (i.parts || []).length]), [['bundle', kit.name, 3], ['item', polo.name, 0]], 'the family\'s page');
    return `"${bare(summary)}"`;
  });
  await r.check('Handing over is done on the bundle\'s items (its own line refused), counted in whole bundles', async () => {
    const d0 = await api.ok('GET', op(a), { as: 'office' });
    const [b, p1, p2, p3] = d0.lines;
    const refused = await api.call('PUT', `${op(a)}/handed-over`, { body: { lines: [{ lineId: b.lineId, handedOver: 1 }] }, as: 'office' });
    expect(refused.status === 400 && refused.message === 'Tick the bundle\'s items.', `the bundle's line: ${refused.status} ${refused.message}`);
    let d = await api.ok('PUT', `${op(a)}/handed-over`, { body: { lines: [{ lineId: p1.lineId, handedOver: 2 }, { lineId: p2.lineId, handedOver: 1 }, { lineId: p3.lineId, handedOver: 4 }] }, as: 'office' });
    expectEqual([d.lines[0].handedOver, d.handedOverCount, d.status], [1, 7, 'new'], 'one whole kit');
    d = await api.ok('PUT', `${op(a)}/handed-over`, { body: { all: true }, as: 'office' });
    expectEqual([d.lines[0].handedOver, d.handedOverCount, d.status], [2, 9, 'handed_over'], 'the rest');
    return `"${refused.message}"; ${d.history.filter((h) => h.kind === 'handed_over').map((h) => h.text).join(' | ')}`;
  });
  let b;
  await r.check('Swapping an item of a bundle: any other size of it, whatever its price (the kit carries the price); stock both ways; never the kit\'s own line', async () => {
    b = (await quoteAndOrder([kitLine({ kiltSize: '6' })], kitBuyer)).order;
    const d = await api.ok('GET', op(b), { as: 'office' });
    const opts = await api.ok('GET', `${op(b)}/swap-options/${d.lines[1].lineId}`, { as: 'office' });
    expect(opts.options.length === 2 && opts.options.every((o) => o.samePrice), `options ${JSON.stringify(opts.options.map((o) => [o.label, o.samePrice, o.stock]))}`);
    const own = await api.call('POST', `${op(b)}/swap`, { body: { lineId: d.lines[0].lineId, variantId: kitV() }, as: 'office' });
    expect(own.status === 409 && own.code === 'IS_A_BUNDLE', `the kit's own line: ${own.status} ${own.code}`);
    const before = [await stockOf(polo.v['Youth S']), await stockOf(polo.v['Youth M'])];
    const after = await api.ok('POST', `${op(b)}/swap`, { body: { lineId: d.lines[1].lineId, variantId: polo.v['Youth M'] }, as: 'office' });
    expectEqual([after.lines[1].sizeLabel, after.lines[0].amountCents], ['Youth M', 7000], 'the swapped item ($35 on its own) and the kit\'s price');
    expectEqual([await stockOf(polo.v['Youth S']), await stockOf(polo.v['Youth M'])], [before[0] + 1, before[1] - 1], 'stock (Youth S, Youth M)');
    return opts.options.map((o) => `${o.label} (${o.stock})`).join(', ');
  });
  await r.check('Cancelling with "put the items back in stock" returns the items\' stock', async () => {
    const before = [await stockOf(polo.v['Youth M']), await stockOf(agenda.v['One size'])];
    const d = await api.ok('POST', `${op(b)}/cancel`, { body: { restock: true, notify: false }, as: 'office' });
    expectEqual(d.status, 'cancelled', 'the order');
    expectEqual([await stockOf(polo.v['Youth M']), await stockOf(agenda.v['One size'])], [before[0] + 1, before[1] + 2], 'stock (Youth M, agendas)');
    const moves = (await q("SELECT delta FROM shop_stock_movements WHERE order_id = $1 AND reason = 'cancel' ORDER BY delta", [b.order_id])).map((m) => m.delta);
    expectEqual(moves, [1, 2], 'the movements back');
    return d.history.pop().text;
  });
  await r.check('A full card refund with "put the items back" returns the kit\'s items', async () => {
    if (!state.stripe) throw new Skip('no Stripe sandbox in qa.env');
    if (!state.chrome) throw new Skip('Chrome couldn\'t start earlier in this run');
    const placed = await quoteAndOrder([kitLine()], { ...kitBuyer, method: 'card', ui: 'hosted' });
    let sessionId;
    try {
      sessionId = await payOnStripePage(placed.res.data.payment.url, { frontendUrl: cfg.webUrl, headless: cfg.headless, screenshot: path.join(cfg.outDir, 'api-stripe-kit.png') });
    } catch (error) {
      if (error.noChrome) throw new Skip(error.message);
      throw error;
    }
    await orderPage(placed.order.public_token, { sessionId });
    const before = [await stockOf(polo.v['Youth S']), await stockOf(kilt.v['8']), await stockOf(agenda.v['One size'])];
    const charge = await one('SELECT charge_id FROM charges WHERE shop_order_id = $1', [placed.order.order_id]);
    const c = await api.ok('POST', `/payments/charges/${charge.charge_id}/refund`, { body: { note: 'Returned', restock: true }, as: 'finance' });
    expect(c.status === 'refunded', `charge ${c.status}`);
    expectEqual([await stockOf(polo.v['Youth S']), await stockOf(kilt.v['8']), await stockOf(agenda.v['One size'])], [before[0] + 1, before[1] + 1, before[2] + 2], 'stock back');
    return `#${placed.order.order_number} refunded`;
  });
  await r.check('Totals by item count the items under their own products and list the kits sold; the orders CSV says the kit beside its items', async () => {
    const t = await api.ok('GET', '/shop/reports/items', { as: 'office' });
    const want = await one(`SELECT COALESCE(SUM(l.quantity), 0)::int AS n, COALESCE(SUM(l.amount_cents), 0)::int AS cents FROM shop_order_lines l JOIN shop_orders o ON o.order_id = l.order_id
      WHERE l.variant_id = $1 AND l.kind <> 'bundle' AND o.status <> 'cancelled'`, [polo.v['Youth S']]);
    const ys = t.items.find((i) => i.variantId === polo.v['Youth S']);
    expectEqual([ys.ordered, ys.amountCents], [want.n, want.cents], 'the polo in Youth S (on its own and in kits)');
    const sold = await one(`SELECT COALESCE(SUM(l.quantity), 0)::int AS n FROM shop_order_lines l JOIN shop_orders o ON o.order_id = l.order_id
      WHERE l.product_id = $1 AND l.kind = 'bundle' AND o.status <> 'cancelled'`, [kit.productId]);
    const k = t.bundles.find((x) => x.productId === kit.productId);
    expectEqual([k && k.ordered, k && k.name], [sold.n, kit.name], 'the kits sold');
    const csv = await api.call('GET', `/shop/orders.csv?q=${a.order_number}`, { as: 'office' });
    const lines = csv.text.trim().split('\r\n');
    // "In bundle", then slice 8's four columns (List amount, Discount, Why, Code: empty on an item of a bundle).
    expect(lines[0].endsWith(',In bundle,List amount,Discount,Why,Code') && lines.slice(1).filter((l) => l.endsWith(`,${kit.name},,,,`)).length === 3, `orders.csv: ${lines.slice(0, 3).join(' / ')}`);
    const totalsCsv = await api.call('GET', '/shop/reports/items.csv', { as: 'office' });
    expect(/\r\nBundle,,Sold,,,Amount\r\n/.test(totalsCsv.text), 'items.csv has no "Bundle" table');
    return `${bare(kit.name)}: ${k.ordered} sold, ${money(k.amountCents)}; Youth S ordered ${ys.ordered}`;
  });
  await r.check('The counter sells a kit, choosing each item: taken now, paid in cash', async () => {
    const items = [kitLine()];
    const qd = await api.ok('POST', '/shop/orders/quote', { body: { items }, as: 'office' });
    expectEqual([problemsOf(qd), qd.lines[0].parts.map((x) => x.label)], [[null], ['Youth S', '8', null]], 'the counter\'s quote');
    const res = await api.call('POST', '/shop/orders', {
      as: 'office', body: { clientKey: crypto.randomUUID(), items, buyer: { name: 'Kit Walk-in' }, handover: 'now', payment: { method: 'cash' }, expectedTotalCents: qd.totalCents },
    });
    expectEqual(res.status, 201, 'the counter order');
    expectEqual([res.data.status, res.data.payment, res.data.itemCount, res.data.handedOverCount], ['handed_over', 'paid', 4, 4], 'taken now and paid');
    return `#${res.data.orderNumber}: ${bare(res.data.itemsSummary)}`;
  });
  await r.check('A product in a bundle can\'t be deleted; archiving it takes the bundle on sale back to drafts, and says so', async () => {
    const pencil = await makeProduct({ name: QA('Pencil case'), priceCents: 600, variants: [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }] });
    const made = await api.ok('POST', '/shop/products', { body: { name: QA('Spirit pack'), kind: 'bundle' }, as: 'admin' });
    state.products.push(made.productId);
    await api.ok('PATCH', pp(made.productId), { body: { priceCents: 500 }, as: 'admin' });
    await api.ok('PUT', `${pp(made.productId)}/items`, { body: { items: [{ productId: pencil.productId, quantity: 1 }] }, as: 'admin' });
    await api.ok('POST', `${pp(made.productId)}/status`, { body: { status: 'active' }, as: 'admin' });
    const del = await api.call('DELETE', pp(pencil.productId), { as: 'admin' });
    expect(del.status === 409 && del.code === 'IN_A_BUNDLE' && del.message === `It is part of ${made.name}. Take it out of the bundle first.`, `deleting it: ${del.status} ${del.code} ${del.message}`);
    const archived = await api.ok('POST', `${pp(pencil.productId)}/status`, { body: { status: 'archived' }, as: 'admin' });
    expectEqual(archived.bundlesOffSale, [made.name], 'the bundles taken off sale');
    const pack = await api.ok('GET', pp(made.productId), { as: 'admin' });
    expectEqual([pack.status, pack.saleProblems], ['draft', [`${pencil.name} is archived. Restore it or take it out.`]], 'the bundle now');
    return `"${bare(del.message)}"`;
  });
}

// ─── Slice 8: discounts ──────────────────────────────────────────────

async function discountsSlice() {
  r.section('17. Discounts (slice 8)');
  const SIZE = { name: 'Size', values: ['S', 'M', 'L'] };
  const pp = (id) => `/shop/products/${id}`;
  const op = (o) => `/shop/orders/${o.order_id}`;
  const one1 = [{ label: 'One size', priceCents: null, stockQty: null, hidden: false }];
  const tom = person('teacher');
  const tomBuyer = { buyer: { name: 'Tom Okafor', email: tom.email }, student: undefined, note: null };
  const parentBuyer = { buyer: { name: 'Layla Haddad', email: person('parent').email }, student: undefined, note: null };
  /** Each line as [amount paid, what it would have cost, what came off, why]. */
  const offs = (qd) => qd.lines.map((l) => [l.amountCents, l.listAmountCents, l.discountCents, l.discountLabel]);
  const totalsOf = (qd) => [qd.listSubtotalCents, qd.discountCents, qd.subtotalCents, qd.taxCents, qd.totalCents];
  const quoted = async (items, { code, as, token } = {}) => {
    const res = await api.call('POST', `${pub}/quote`, { body: { items, ...(code !== undefined ? { code } : {}) }, ip: someNetwork(), as, token });
    if (res.status !== 200) throw new Error(`quote answered ${res.status} ${res.message || ''}`);
    return res.data;
  };
  /** Quotes (with the code), then orders at the quoted total; answers { quote, res, order }. */
  const orderWith = async (items, over = {}, { code, as, token } = {}) => {
    const qd = await quoted(items, { code, as, token });
    const body = {
      clientKey: crypto.randomUUID(), items, buyer: { name: 'Dana Guest', email: 'dana.guest@example.com' }, student: { name: 'Sam Guest', grade: '4' },
      fulfilment: 'pickup', method: 'office', expectedTotalCents: qd.totalCents, ...(code !== undefined ? { code } : {}), ...over,
    };
    const res = await api.call('POST', `${pub}/orders`, { body, ip: someNetwork(), as, token });
    const order = res.status === 201 ? await one('SELECT * FROM shop_orders WHERE public_token = $1', [res.data.token]) : null;
    return { quote: qd, res, order };
  };
  const CODE = (suffix) => `QA${RUN.toUpperCase()}-${suffix}`;
  const codes = [];
  const newCode = async (body) => {
    const made = await api.ok('POST', '/shop/discounts', { body: { ...body, code: CODE(body.code) }, as: 'office' });
    codes.push(made);
    return made;
  };
  let polo;
  let hoodie;
  let scarf;
  let cap;
  let gala;
  const S = () => polo.v.S;
  const M = () => polo.v.M;

  await r.check('Staff prices in the catalogue: the product\'s, a combination\'s own, the one staff pay; not lower than the price is refused; "no discounts"', async () => {
    polo = await makeProduct({
      name: QA('Staff polo'), priceCents: 2800, taxRateId: TAX.taxRateId, options: [SIZE], extra: { staffPriceCents: 2000 },
      variants: [{ optionValues: ['S'], stockQty: 40 }, { optionValues: ['M'], stockQty: 40 }, { optionValues: ['L'], staffPriceCents: 2200 }],
    });
    expectEqual([polo.staffPriceCents, polo.variants.map((x) => [x.label, x.staffPriceCents, x.effectiveStaffPriceCents])], [2000, [['S', null, 2000], ['M', null, 2000], ['L', 2200, 2200]]], 'the polo');
    const bad = await api.call('PATCH', pp(polo.productId), { body: { staffPriceCents: 2800 }, as: 'office' });
    expect(bad.status === 400 && bad.code === 'STAFF_PRICE' && bad.message === 'The staff price must be lower than the price.', `not lower: ${bad.status} ${bad.code} ${bad.message}`);
    hoodie = await makeProduct({ name: QA('No-discount hoodie'), priceCents: 4500, variants: one1, extra: { discountable: false }, colour: '#22303f' });
    scarf = await makeProduct({ name: QA('Spirit scarf'), priceCents: 1500, variants: one1, colour: '#f2a516' });
    cap = await makeProduct({ name: QA('Staff cap'), priceCents: 1000, variants: one1, extra: { staffPriceCents: 950 }, colour: '#2bb3a0' });
    gala = await makeProduct({ name: QA('Families gala'), priceCents: 2500, variants: one1, extra: { whoCanOrder: 'families' }, colour: '#b03a1f' });
    expectEqual([hoodie.discountable, scarf.discountable, cap.staffPriceCents], [false, true, 950], 'the others');
    return `"${bad.message}"`;
  });
  await r.check('Shop settings: the sibling percent, 1 to 90 or none', async () => {
    const bad = await api.call('PUT', '/shop/settings', { body: { siblingPercent: 95 }, as: 'office' });
    expect(bad.status === 400 && bad.message === 'Choose a percent from 1 to 90.', `95: ${bad.status} ${bad.message}`);
    const s = await api.ok('PUT', '/shop/settings', { body: { siblingPercent: 10 }, as: 'office' });
    expectEqual(s.siblingPercent, 10, 'saved');
    return `"${bad.message}"`;
  });
  await r.check('Who sees staff prices: not a guest; the teacher (really signed in) does, with his name, and what needs a child says so', async () => {
    const guest = (await api.ok('GET', pub, { ip: someNetwork() })).products.find((x) => x.productId === polo.productId);
    expect(!('staffPriceRange' in guest) && guest.variants.every((x) => !('staffPriceCents' in x)), 'a guest sees staff prices');
    const shop = await api.ok('GET', pub, { as: 'teacher', ip: someNetwork() });
    expectEqual([shop.viewer.staff, shop.viewer.signedIn, shop.viewer.name, shop.viewer.email, shop.viewer.canSwitchToParent], [true, false, 'Tom Okafor', tom.email, false], 'the viewer');
    const p = shop.products.find((x) => x.productId === polo.productId);
    expectEqual([p.variants.map((x) => x.staffPriceCents), p.staffPriceRange], [[2000, 2000, 2200], { minCents: 2000, maxCents: 2200 }], 'the polo for staff');
    expectEqual(shop.products.find((x) => x.productId === gala.productId).blocked, 'families', 'the families-only gala');
    const qd = await quoted([{ variantId: gala.v['One size'], quantity: 1 }], { as: 'teacher' });
    expectEqual(qd.lines[0].problem, { code: 'FAMILIES', message: 'This is for families.' }, 'its quote');
    return `Staff price ${money(2000)} to ${money(2200)}; "${qd.lines[0].problem.message}"`;
  });
  let tomsOrder;
  await r.check('A staff member\'s own order: no student, 2 polos at the staff price ($56.00 − $16.00 = $40.00, HST $5.20, $45.20); the office reads "Staff"', async () => {
    const placed = await orderWith([{ variantId: S(), quantity: 2 }], tomBuyer, { as: 'teacher' });
    expectEqual(placed.res.status, 201, `the order (${placed.res.code || ''} ${placed.res.message || ''})`);
    tomsOrder = placed.order;
    expectEqual([tomsOrder.staff_user_id, tomsOrder.student_name, tomsOrder.subtotal_cents, tomsOrder.tax_cents, tomsOrder.total_cents, tomsOrder.discount_cents], [tom.userId, null, 4000, 520, 4520, 1600], 'the order');
    const line = await one('SELECT unit_price_cents, amount_cents, list_amount_cents, discount_cents, discount_label, tax_cents FROM shop_order_lines WHERE order_id = $1', [tomsOrder.order_id]);
    expectEqual(Object.values(line), [2800, 4000, 5600, 1600, 'Staff price', 520], 'its line');
    const cl = await one('SELECT cl.amount_cents, cl.tax_cents, c.amount_cents AS total FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1', [tomsOrder.order_id]);
    expectEqual([cl.amount_cents, cl.tax_cents, cl.total], [4000, 520, 4520], 'its charge');
    const d = await api.ok('GET', op(tomsOrder), { as: 'office' });
    expectEqual([d.staffOrder, d.forWhom, d.discountCents, d.discounts, d.lines[0].listAmountCents, d.lines[0].discountLabel], [true, 'Staff', 1600, [{ label: 'Staff price', cents: 1600 }], 5600, 'Staff price'], 'the office\'s order');
    return `#${tomsOrder.order_number}: ${money(4520)}, "${d.forWhom}"`;
  });
  await r.check('A teacher who is also a parent (the real view switch): "Switch to your parent view"; in the parent view a child\'s cap at the sibling price beats its staff price', async () => {
    const adam = STUDENTS.find((x) => x.name === 'Adam Brooks');
    const mina = STUDENTS.find((x) => x.name === 'Mina Saleh');
    try {
      for (const kid of [adam, mina]) {
        await db.query(`INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Tom Okafor', $3, 'Parent', $4)`, [kid.studentId, tom.userId, tom.email, SCHOOL.code]);
      }
      const staffView = await api.ok('GET', pub, { as: 'teacher', ip: someNetwork() });
      expectEqual(staffView.viewer.canSwitchToParent, true, 'canSwitchToParent');
      expectEqual((await quoted([{ variantId: gala.v['One size'], quantity: 1 }], { as: 'teacher' })).lines[0].problem.message, 'Switch to your parent view to order this.', 'the gala in the staff view');
      const switched = await api.call('POST', '/auth/view', { body: { view: 'PARENT' }, as: 'teacher' });
      expectEqual(switched.status, 200, `the view switch (${switched.message || ''})`);
      const token = switched.data.token;
      const asParent = await api.ok('GET', pub, { token, ip: someNetwork() });
      expectEqual([asParent.viewer.signedIn, asParent.viewer.staff, asParent.viewer.children.map((c) => c.name), asParent.siblingPercent], [true, true, ['Adam Brooks', 'Mina Saleh'], 10], 'the parent view');
      const items = [{ variantId: cap.v['One size'], quantity: 1, studentId: adam.studentId }, { variantId: S(), quantity: 1, studentId: mina.studentId }];
      // After staff prices Adam 950, Mina 2000: Mina pays full (2000, the staff price). Adam's cap: 10% off 1000 = 900 beats 950.
      const placed = await orderWith(items, tomBuyer, { token });
      expectEqual(offs(placed.quote), [[900, 1000, 100, 'Sibling 10%'], [2000, 2800, 800, 'Staff price']], 'the lines');
      // HST on 2000 = 260: 900 + 2000 = 2900, 3160.
      expectEqual(totalsOf(placed.quote), [3800, 900, 2900, 260, 3160], 'the totals');
      expectEqual([placed.res.status, placed.order && placed.order.parent_user_id, placed.order && placed.order.staff_user_id], [201, tom.userId, null], 'ordered as a parent');
      return `#${placed.order.order_number}: ${placed.quote.discounts.map((x) => `${x.label} ${money(x.cents)}`).join(', ')}`;
    } finally {
      await db.query('DELETE FROM parent_students WHERE parent_id = $1', [tom.userId]);
    }
  });
  await r.check('The sibling percent (Layla: Noor, then Zayd): the child whose items come to the most pays full; a tie goes to Noor; one child, or only "no discounts", nothing off', async () => {
    const shop = await api.ok('GET', pub, { as: 'parent', ip: someNetwork() });
    const noor = shop.viewer.children.find((c) => c.name === 'Noor Haddad').studentId;
    const zayd = shop.viewer.children.find((c) => c.name === 'Zayd Haddad').studentId;
    expectEqual([shop.siblingPercent, (await api.ok('GET', pub, { as: 'parent2', ip: someNetwork() })).siblingPercent], [10, null], 'who is told (Layla, Karim with one child)');
    const items = [
      { variantId: S(), quantity: 2, studentId: zayd },
      { variantId: hoodie.v['One size'], quantity: 1, studentId: noor },
      { variantId: M(), quantity: 1, studentId: noor },
    ];
    // Zayd 5600, Noor 4500 + 2800 = 7300: Noor pays full. Zayd's polos 5600 − 560 = 5040 (HST 655.2 → 655), Noor's polo HST 364.
    const placed = await orderWith(items, parentBuyer, { as: 'parent' });
    expectEqual(offs(placed.quote), [[5040, 5600, 560, 'Sibling 10%'], [4500, null, 0, null], [2800, null, 0, null]], 'the lines');
    expectEqual(totalsOf(placed.quote), [12900, 560, 12340, 1019, 13359], 'the totals');
    expectEqual([placed.res.status, placed.order && placed.order.discount_cents], [201, 560], 'the order');
    const tie = await quoted([{ variantId: S(), quantity: 1, studentId: zayd }, { variantId: S(), quantity: 1, studentId: noor }], { as: 'parent' });
    expectEqual(offs(tie).map((x) => x[0]), [2520, 2800], 'a tie (Zayd 2800 − 280)');
    expectEqual((await quoted([{ variantId: S(), quantity: 2, studentId: noor }], { as: 'parent' })).discountCents, 0, 'one child');
    expectEqual((await quoted([{ variantId: S(), quantity: 3, studentId: noor }, { variantId: hoodie.v['One size'], quantity: 1, studentId: zayd }], { as: 'parent' })).discountCents, 0, 'the second child\'s hoodie has no discounts');
    return `#${placed.order.order_number}: ${money(placed.quote.totalCents)} (${money(560)} off Zayd's polos)`;
  });
  await r.check('A code: 10% off what can be discounted (not the hoodie), typed in any case; an amount spread to the cent, the cent left on the largest line', async () => {
    await newCode({ code: '10', kind: 'percent', percent: 10 });
    await newCode({ code: 'FIVE', kind: 'amount', amountCents: 500 });
    const pct = await quoted([{ variantId: S(), quantity: 2 }, { variantId: hoodie.v['One size'], quantity: 1 }], { code: ` ${CODE('10').toLowerCase()} ` });
    expectEqual([offs(pct), totalsOf(pct), pct.code], [[[5040, 5600, 560, CODE('10')], [4500, null, 0, null]], [10100, 560, 9540, 655, 10195], {
      code: CODE('10'), applied: true, cents: 560, message: null,
    }], 'the percent');
    // $5.00 over 2800 and 1500: 325.58 → 325 and 174.41 → 174, the 1 left on the polo. 2474 (HST 322) + 1326 + 4500 = 8300, 8622.
    const amt = await quoted([{ variantId: S(), quantity: 1 }, { variantId: scarf.v['One size'], quantity: 1 }, { variantId: hoodie.v['One size'], quantity: 1 }], { code: CODE('FIVE') });
    expectEqual([offs(amt), totalsOf(amt)], [[[2474, 2800, 326, CODE('FIVE')], [1326, 1500, 174, CODE('FIVE')], [4500, null, 0, null]], [8800, 500, 8300, 322, 8622]], 'the amount');
    return `${money(560)} and ${money(500)} (${money(326)} + ${money(174)})`;
  });
  await r.check('Only on chosen products; after a staff price; the smallest order counted on what can be discounted', async () => {
    await newCode({ code: 'POLO', kind: 'percent', percent: 15, productIds: [polo.productId] });
    await newCode({ code: 'MIN', kind: 'amount', amountCents: 500, minSubtotalCents: 5000 });
    expectEqual(offs(await quoted([{ variantId: S(), quantity: 1 }, { variantId: scarf.v['One size'], quantity: 1 }], { code: CODE('POLO') })), [[2380, 2800, 420, CODE('POLO')], [1500, null, 0, null]], 'the polo only');
    expectEqual((await quoted([{ variantId: scarf.v['One size'], quantity: 1 }], { code: CODE('POLO') })).code.message, "That code doesn't apply to anything in your cart.", 'nothing it applies to');
    const staff = await quoted([{ variantId: S(), quantity: 2 }], { code: CODE('10'), as: 'teacher' });
    // Staff 4000, then 10% of 4000: 3600 (HST 468), 4068.
    expectEqual([offs(staff), totalsOf(staff)], [[[3600, 5600, 2000, `Staff price + ${CODE('10')}`]], [5600, 2000, 3600, 468, 4068]], 'staff then the code');
    const small = await quoted([{ variantId: S(), quantity: 1 }, { variantId: scarf.v['One size'], quantity: 1 }, { variantId: hoodie.v['One size'], quantity: 1 }], { code: CODE('MIN') });
    expectEqual(small.code.message, 'That code needs an order of $50.00 or more.', '4300 (the hoodie doesn\'t count)');
    const big = await quoted([{ variantId: S(), quantity: 2 }, { variantId: scarf.v['One size'], quantity: 1 }], { code: CODE('MIN') });
    expectEqual(totalsOf(big), [7100, 500, 6600, 677, 7277], '7100: 5205 + 1395, HST 677');
    return `"${small.code.message}"`;
  });
  await r.check('Every reason a code is refused, in the family\'s words, and the cart priced without it', async () => {
    const day = (offset) => torontoDay(new Date(Date.now() + offset * 86400000));
    const words = (d) => new Date(`${d}T12:00:00Z`).toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'long', day: 'numeric' });
    await newCode({ code: 'OFF', kind: 'percent', percent: 10, active: false });
    await newCode({ code: 'LATER', kind: 'percent', percent: 10, startsOn: day(5) });
    await newCode({ code: 'PAST', kind: 'percent', percent: 10, endsOn: day(-1) });
    await newCode({ code: 'ONCE', kind: 'percent', percent: 10, oncePerFamily: true });
    await newCode({ code: 'BIG', kind: 'amount', amountCents: 10000 });
    const items = [{ variantId: scarf.v['One size'], quantity: 1 }];
    const said = async (code, opts = {}) => {
      const qd = await quoted(opts.items || items, { code, ...opts });
      return [qd.code.applied, qd.code.message, qd.totalCents];
    };
    expectEqual(await said('NOPE-NOPE'), [false, "We couldn't find that code.", 1500], 'not found');
    expectEqual(await said(CODE('OFF')), [false, 'That code is no longer in use.', 1500], 'turned off');
    expectEqual(await said(CODE('LATER')), [false, `That code starts on ${words(day(5))}.`, 1500], 'not started');
    expectEqual(await said(CODE('PAST')), [false, `That code ended on ${words(day(-1))}.`, 1500], 'ended');
    expectEqual(await said(CODE('ONCE')), [false, 'Sign in to use that code.', 1500], 'once per family, a guest');
    expectEqual(await said(CODE('BIG')), [false, 'This code would make the order free. Ask the office.', 1500], 'never free');
    const first = await orderWith(items, parentBuyer, { code: CODE('ONCE'), as: 'parent' });
    expectEqual(first.res.status, 201, 'Layla uses it once');
    expectEqual(await said(CODE('ONCE'), { as: 'parent' }), [false, 'Your family has already used that code.', 1500], 'once per family, again');
    return 'not found, off, not started, ended, sign in, free, already used';
  });
  let lastWinner;
  await r.check('The last use of a code: three orders at once, one placed, the others told it has been used up; cancelled, the use comes back', async () => {
    const last = await newCode({ code: 'LAST', kind: 'percent', percent: 10, maxUses: 1 });
    const items = [{ variantId: scarf.v['One size'], quantity: 1 }];
    const body = () => ({
      clientKey: crypto.randomUUID(), items, buyer: { name: 'Race Guest', email: 'race.guest@example.com' }, student: { name: 'Sam Race', grade: '4' },
      fulfilment: 'pickup', method: 'office', expectedTotalCents: 1350, code: CODE('LAST'),
    });
    const all = await Promise.all([1, 2, 3].map(() => api.call('POST', `${pub}/orders`, { body: body(), ip: someNetwork() })));
    expectEqual(all.map((x) => x.status).sort(), [201, 409, 409], 'answers');
    expect(all.filter((x) => x.status === 409).every((x) => x.code === 'CART_CHANGED' && x.data.quote.code.message === 'That code has been used up.'), 'the others weren\'t told it was used up');
    const won = all.find((x) => x.status === 201);
    lastWinner = await one('SELECT * FROM shop_orders WHERE public_token = $1', [won.data.token]);
    let listed = (await api.ok('GET', '/shop/discounts', { as: 'office' })).codes.find((c) => c.codeId === last.codeId);
    expectEqual([listed.uses, listed.state], [1, 'used_up'], 'the code after');
    await api.ok('POST', `${op(lastWinner)}/cancel`, { body: { restock: true, notify: false }, as: 'office' });
    listed = (await api.ok('GET', '/shop/discounts', { as: 'office' })).codes.find((c) => c.codeId === last.codeId);
    expectEqual([listed.uses, listed.state, listed.canDelete], [0, 'on', false], 'after the office cancelled it');
    expectEqual((await quoted(items, { code: CODE('LAST') })).code.applied, true, 'usable again');
    return `#${lastWinner.order_number} won; cancelled, ${listed.uses} uses`;
  });
  let coded;
  await r.check('An order keeps the code, what came off and why; its charge the amounts paid; the family\'s page, the office and the CSV say so', async () => {
    const placed = await orderWith([{ variantId: S(), quantity: 2 }, { variantId: hoodie.v['One size'], quantity: 1 }], {}, { code: CODE('10') });
    expectEqual(placed.res.status, 201, 'the order');
    coded = placed.order;
    expectEqual([coded.discount_code, coded.discount_cents, coded.subtotal_cents, coded.tax_cents, coded.total_cents], [CODE('10'), 560, 9540, 655, 10195], 'the order');
    const cl = await q('SELECT cl.amount_cents, cl.tax_cents FROM charge_lines cl JOIN charges c ON c.charge_id = cl.charge_id WHERE c.shop_order_id = $1 ORDER BY cl.sort_order', [coded.order_id]);
    const charge = await one('SELECT amount_cents FROM charges WHERE shop_order_id = $1', [coded.order_id]);
    expectEqual([cl.map((x) => x.amount_cents), cl.reduce((t, x) => t + x.amount_cents, 0) + 655, charge.amount_cents], [[5040, 4500], 10195, 10195], 'the charge (5040 + 4500 + HST 655)');
    const page = (await orderPage(coded.public_token)).data;
    expectEqual([page.order.discountCents, page.order.discounts, page.order.items.map((i) => [i.amountCents, i.listAmountCents, i.discountLabel])], [560, [{ label: CODE('10'), cents: 560 }], [[5040, 5600, CODE('10')], [4500, null, null]]], 'the family\'s page');
    const d = await api.ok('GET', op(coded), { as: 'office' });
    expectEqual([d.discountCode, d.discountCents, d.lines[0].discountLabel], [CODE('10'), 560, CODE('10')], 'the office\'s order');
    const csv = await api.call('GET', `/shop/orders.csv?q=${coded.order_number}`, { as: 'office' });
    const rows = csv.text.trim().split('\r\n');
    expect(rows[0].endsWith(',In bundle,List amount,Discount,Why,Code'), `the CSV's header: ${rows[0].slice(-60)}`);
    expect(rows[1].endsWith(`,$56.00,$5.60,${CODE('10')},${CODE('10')}`) && rows[2].endsWith(`,$45.00,,,${CODE('10')}`), `the CSV's lines: ${rows.slice(1).map((x) => x.slice(-50)).join(' / ')}`);
    expectEqual(await emailCount(coded.order_id, 'shop_order_received'), 1, 'the confirmation queued');
    return `#${coded.order_number}: ${money(coded.total_cents)}, ${money(560)} off`;
  });
  await r.check('Tax included in the prices is worked out on what is paid (the staff price $20.00 holds HST $2.30)', async () => {
    await api.ok('PUT', '/shop/settings', { body: { taxMode: 'included' }, as: 'office' });
    try {
      const qd = await quoted([{ variantId: S(), quantity: 1 }], { as: 'teacher' });
      expectEqual([totalsOf(qd), qd.taxSummary.map((t) => [t.cents, t.included])], [[2800, 800, 2000, 230, 2000], [[230, true]]], 'the quote (2000 − round(2000 × 100000 / 113000))');
      return `HST ${money(230)} inside ${money(2000)}`;
    } finally {
      await api.ok('PUT', '/shop/settings', { body: { taxMode: 'added' }, as: 'office' });
    }
  });
  await r.check('A bundle takes the staff price and a code like any product; its items carry no price', async () => {
    const made = await api.ok('POST', '/shop/products', { body: { name: QA('Scarf pair'), kind: 'bundle' }, as: 'admin' });
    state.products.push(made.productId);
    await api.ok('PATCH', pp(made.productId), { body: { priceCents: 7000, staffPriceCents: 6000, taxRateId: TAX.taxRateId }, as: 'admin' });
    await api.ok('PUT', `${pp(made.productId)}/items`, { body: { items: [{ productId: scarf.productId, quantity: 2 }] }, as: 'admin' });
    const pair = await api.ok('POST', `${pp(made.productId)}/status`, { body: { status: 'active' }, as: 'admin' });
    const items = [{ variantId: pair.variants[0].variantId, quantity: 1 }];
    // Staff 6000, then 10%: 5400 (HST 702), 6102.
    expectEqual(totalsOf(await quoted(items, { code: CODE('10'), as: 'teacher' })), [7000, 1600, 5400, 702, 6102], 'staff and the code');
    const placed = await orderWith(items, {}, { code: CODE('10') });
    const ls = await q('SELECT kind, amount_cents, list_amount_cents, discount_label FROM shop_order_lines WHERE order_id = $1 ORDER BY sort_order', [placed.order.order_id]);
    expectEqual(ls.map((l) => [l.kind, l.amount_cents, l.list_amount_cents, l.discount_label]), [['bundle', 6300, 7000, CODE('10')], ['part', 0, null, null]], 'a guest\'s order (7000 − 700)');
    return `#${placed.order.order_number}`;
  });
  await r.check('Swapping a discounted line: the same price as before; a staff-price line also needs the same staff price; what was paid stays', async () => {
    const d = await api.ok('GET', op(tomsOrder), { as: 'office' });
    const lineId = d.lines[0].lineId;
    const opts = await api.ok('GET', `${op(tomsOrder)}/swap-options/${lineId}`, { as: 'office' });
    expectEqual(opts.options.map((o) => [o.label, o.samePrice]), [['M', true], ['L', false]], 'the options (L\'s own staff price is $22.00)');
    const toL = await api.call('POST', `${op(tomsOrder)}/swap`, { body: { lineId, variantId: polo.v.L }, as: 'office' });
    expect(toL.status === 409 && toL.code === 'DIFFERENT_PRICE', `to L: ${toL.status} ${toL.code}`);
    const after = await api.ok('POST', `${op(tomsOrder)}/swap`, { body: { lineId, variantId: M() }, as: 'office' });
    expectEqual([after.lines[0].sizeLabel, after.lines[0].amountCents, after.lines[0].listAmountCents, after.lines[0].discountLabel, after.totalCents], ['M', 4000, 5600, 'Staff price', 4520], 'the line after');
    return `"${toL.message}"`;
  });
  await r.check('The counter: a code and "Staff price" for a staff member standing there; the sibling percent only for two of one family\'s children', async () => {
    const counterQ = (body) => api.ok('POST', '/shop/orders/quote', { body, as: 'office' });
    const staff = await counterQ({ items: [{ variantId: S(), quantity: 2 }], code: CODE('10'), staffPrice: true });
    expectEqual(totalsOf(staff), [5600, 2000, 3600, 468, 4068], 'staff and the code');
    const noor = STUDENTS.find((x) => x.name === 'Noor Haddad').studentId;
    const zayd = STUDENTS.find((x) => x.name === 'Zayd Haddad').studentId;
    const adam = STUDENTS.find((x) => x.name === 'Adam Brooks').studentId;
    const items = [{ variantId: S(), quantity: 1, studentId: noor }, { variantId: S(), quantity: 2, studentId: zayd }];
    const fam = await counterQ({ items });
    // Zayd 5600 pays full; Noor 2800 − 280 = 2520.
    expectEqual(offs(fam), [[2520, 2800, 280, 'Sibling 10%'], [5600, null, 0, null]], 'Noor and Zayd');
    expectEqual((await counterQ({ items: [{ variantId: S(), quantity: 1, studentId: noor }, { variantId: S(), quantity: 2, studentId: adam }] })).discountCents, 0, 'Noor and Adam (another family)');
    const res = await api.call('POST', '/shop/orders', {
      as: 'office',
      body: {
        clientKey: crypto.randomUUID(), items: [{ variantId: S(), quantity: 2 }], buyer: { name: 'Staff Walk-in' }, handover: 'now', payment: { method: 'cash' },
        code: CODE('10'), staffPrice: true, expectedTotalCents: 4068,
      },
    });
    expectEqual([res.status, res.data && res.data.discountCode, res.data && res.data.discountCents, res.data && res.data.payment], [201, CODE('10'), 2000, 'paid'], 'the counter order');
    return `#${res.data.orderNumber}: ${money(4068)}`;
  });
  await r.check('The office\'s Discount codes: newest first with uses, state and summary; one never used deletes; a used one only turns off; the orders that used it', async () => {
    const { codes: listed } = await api.ok('GET', '/shop/discounts', { as: 'office' });
    const mine = listed.filter((c) => c.code.startsWith(CODE('')));
    expectEqual(mine[0].code, CODE('LAST'), 'newest first');
    const ten = mine.find((c) => c.code === CODE('10'));
    expect(ten.uses >= 3 && ten.state === 'on' && ten.summary === '10% off everything' && !ten.canDelete, `the 10% code: ${JSON.stringify({ uses: ten.uses, state: ten.state, summary: ten.summary })}`);
    expectEqual(mine.find((c) => c.code === CODE('MIN')).summary, '$5.00 off everything, on orders of $50.00 or more', 'the smallest-order code\'s summary');
    expectEqual(mine.find((c) => c.code === CODE('POLO')).summary, `15% off ${polo.name}`, 'the polo code\'s summary');
    const twice = await api.call('POST', '/shop/discounts', { body: { code: CODE('10').toLowerCase(), kind: 'percent', percent: 5 }, as: 'office' });
    expect(twice.status === 409 && twice.code === 'CODE_EXISTS' && twice.message === `You already have a code called ${CODE('10')}.`, `twice: ${twice.status} ${twice.message}`);
    const used = await api.call('DELETE', `/shop/discounts/${ten.codeId}`, { as: 'office' });
    expect(used.status === 409 && used.code === 'USED' && used.message === 'This code has been used, so it can only be turned off.', `deleting a used one: ${used.status} ${used.message}`);
    const orders = await api.ok('GET', `/shop/discounts/${ten.codeId}/orders`, { as: 'office' });
    expect(orders.orders.some((o) => o.orderId === coded.order_id && o.discountCents === 560), 'the order isn\'t in its list');
    const theirs = await api.ok('GET', '/shop/discounts', { as: 'otherAdmin' });
    expect(!theirs.codes.some((c) => c.codeId === ten.codeId), 'the other school sees this school\'s code');
    expectEqual((await api.call('GET', '/shop/discounts', { as: 'teacher' })).status, 403, 'a teacher without Shop');
    return `${mine.length} codes this run; "${used.message}"`;
  });
  await r.check('A discounted card order: Stripe takes what is paid; a full refund gives back what was paid', async () => {
    if (!state.stripe) throw new Skip('no Stripe sandbox in qa.env');
    if (!state.chrome) throw new Skip('Chrome couldn\'t start earlier in this run');
    const placed = await orderWith([{ variantId: S(), quantity: 2 }], { method: 'card', ui: 'hosted' }, { code: CODE('10') });
    let sessionId;
    try {
      sessionId = await payOnStripePage(placed.res.data.payment.url, { frontendUrl: cfg.webUrl, headless: cfg.headless, screenshot: path.join(cfg.outDir, 'api-stripe-discount.png') });
    } catch (error) {
      if (error.noChrome) throw new Skip(error.message);
      throw error;
    }
    await orderPage(placed.order.public_token, { sessionId });
    const charge = await one('SELECT charge_id, amount_cents, amount_paid_cents FROM charges WHERE shop_order_id = $1', [placed.order.order_id]);
    // 5040 + HST 655 = 5695.
    expectEqual([charge.amount_cents, charge.amount_paid_cents], [5695, 5695], 'paid');
    const c = await api.ok('POST', `/payments/charges/${charge.charge_id}/refund`, { body: { note: 'Returned', restock: true }, as: 'finance' });
    expectEqual([c.status, c.amountRefundedCents], ['refunded', 5695], 'refunded');
    return `#${placed.order.order_number}: ${money(5695)} paid and refunded`;
  });

  // This run's codes: deleted when never used, else turned off. The sibling percent goes back with the settings at the end.
  for (const c of codes) {
    const del = await api.call('DELETE', `/shop/discounts/${c.codeId}`, { as: 'office' });
    if (del.status === 409) await api.call('PATCH', `/shop/discounts/${c.codeId}`, { body: { active: false }, as: 'office' });
  }
  await api.call('PUT', '/shop/settings', { body: { siblingPercent: null }, as: 'office' });
}

async function emailSummary() {
  r.section('18. Emails queued in this run');
  await r.check('Every kind of shop email was queued (none is ever delivered by the kit)', async () => {
    const rows = await q(`SELECT kind, count(*)::int AS n FROM email_outbox WHERE school = $1 AND created_at >= $2
      AND (kind LIKE 'shop_%' OR kind IN ('payment_receipt', 'payment_refund')) GROUP BY kind ORDER BY kind`, [SCHOOL.code, state.startedAt]);
    const kinds = Object.fromEntries(rows.map((x) => [x.kind, x.n]));
    const want = ['shop_order_received', 'shop_order_new', 'shop_order_ready', 'shop_order_cancelled', 'shop_order_reminder', 'shop_daily_summary', 'shop_low_stock', 'payment_receipt'];
    for (const k of want) expect(kinds[k] > 0, `no ${k}`);
    return Object.entries(kinds).map(([k, n]) => `${k} ${n}`).join(', ');
  });
}

async function cleanUp() {
  r.section('Putting things back');
  for (const [list, as] of [[state.products, 'admin'], [state.otherProducts, 'otherAdmin']]) {
    for (const id of list) await api.call('POST', `/shop/products/${id}/status`, { body: { status: 'archived' }, as });
  }
  await api.call('PUT', '/shop/settings', { body: { isOpen: false }, as: 'otherAdmin' });
  const b = state.settingsBefore;
  if (b) {
    await api.call('PUT', '/shop/settings', {
      as: 'admin',
      body: {
        name: b.name, intro: b.intro, closedMessage: b.closedMessage, whoCanOrder: b.whoCanOrder, offerPickup: b.offerPickup, offerSendHome: b.offerSendHome,
        pickupNote: b.pickupNote, allowOffline: b.allowOffline, holdDays: b.holdDays, notifyMode: b.notifyMode, notifyExtraEmails: b.notifyExtraEmails, taxMode: b.taxMode,
        lowStockAlerts: b.lowStockAlerts ?? true, lowStockAt: b.lowStockAt ?? 3, siblingPercent: b.siblingPercent ?? null,
      },
    });
    const open = await api.call('PUT', '/shop/settings', { body: { isOpen: b.isOpen }, as: 'admin' });
    if (open.status >= 400) r.write(`NOTE: the shop was open before this run and couldn't be opened again (${open.message}).`);
  }
  if (state.tempParent) {
    await db.query('DELETE FROM parent_students WHERE parent_id = $1', [state.tempParent]);
    await db.query('DELETE FROM users WHERE user_id = $1', [state.tempParent]).catch(() => {});
  }
  // Slice 8: the teacher's links to two students (a teacher who is also a parent), if a check stopped before taking them away.
  await db.query('DELETE FROM parent_students WHERE parent_id = $1', [person('teacher').userId]).catch(() => {});
  r.write(`This run's products (named "QA ${RUN} …") are archived; the shop's settings are as they were${state.settingsBefore && state.settingsBefore.isOpen ? '' : ' (closed)'}. Its orders stay in Orders and Finance → Payments.`);
}

async function main() {
  console.log(`Shop QA, API run ${RUN}, against ${cfg.apiUrl} (database ${cfg.dbName} on ${cfg.pg.host}:${cfg.pg.port})`);
  try {
    await preflight();
  } catch (error) {
    console.error(`\nSTOPPED before any check: ${error.message}`);
    await db.end();
    process.exit(2);
  }
  const sections = [
    catalogue, opening, storefront, quotes, orders, office, refunds, timedJobs, families, permissions, banner, lowStock, handout, counterSales, optionsAndLimits,
    bundlesSlice, discountsSlice, emailSummary,
  ];
  for (const section of sections) {
    try {
      await section();
    } catch (error) {
      r.fail(`${section.name}: the section stopped part-way`, error.message);
    }
  }
  try {
    await cleanUp();
  } catch (error) {
    r.write(`NOTE: putting things back failed part-way: ${error.message}`);
  }
  await db.end();
  const code = r.finish(state.stripe ? [] : ['\nCard checks were SKIPPED: put the Stripe sandbox values in qa/shop/qa.env (README, step 5) and restart the backend.']);
  process.exit(code);
}

main();
