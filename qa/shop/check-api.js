#!/usr/bin/env node
// qa/shop/check-api.js
//
// One automated run over the whole School Shop through the real API of the
// kit's backend (slices 1 to 4): the catalogue, photos, stock, opening the
// shop, the staff preview, what guests and parents see, quotes, orders by
// card and at the office, the office's order tools, refunds, the timed
// jobs, the parent's shop and My orders, permissions and the other school,
// and the emails each event queues.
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

/** Quotes, then orders at the quoted total. Answers { quote, res, order }. */
async function quoteAndOrder(items, over = {}, opts = {}) {
  const qr = await quote(items.map(({ variantId, quantity }) => ({ variantId, quantity })), { as: opts.as });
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
      notifyMode: 'each', notifyExtraEmails: ['orders@maple.example'], taxMode: 'added',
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
  await r.check('Staff and another school\'s people count as guests in an open shop', async () => {
    const asAdmin = await api.ok('GET', pub, { as: 'admin', ip: someNetwork() });
    const asOther = await api.ok('GET', pub, { as: 'otherAdmin', ip: someNetwork() });
    expect(!asAdmin.viewer.signedIn && asAdmin.viewer.ordersPath === null && !asAdmin.preview, `admin viewer ${JSON.stringify(asAdmin.viewer)}`);
    expect(!asOther.viewer.signedIn, 'other school admin is signed in here');
    return 'viewer.signedIn false';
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
  await r.check('One network may place 20 orders an hour; the 21st is refused', async () => {
    const ip = someNetwork();
    for (let i = 0; i < 20; i += 1) {
      const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { website: 'counted, not saved' }, { ip });
      expectEqual(res.status, 200, `attempt ${i + 1}`);
    }
    const res = await placeOrder([{ variantId: polo.v['Youth S'], quantity: 1 }], { website: 'counted' }, { ip });
    expect(res.status === 429 && /Too many orders from this network/.test(res.message), `21st: ${res.status} ${res.message}`);
    return `"${res.message}"`;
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
    const list = await api.ok('GET', '/payments/charges?source=shop', { as: 'finance' });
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

async function emailSummary() {
  r.section('11. Emails queued in this run');
  await r.check('Every kind of shop email was queued (none is ever delivered by the kit)', async () => {
    const rows = await q(`SELECT kind, count(*)::int AS n FROM email_outbox WHERE school = $1 AND created_at >= $2
      AND (kind LIKE 'shop_%' OR kind IN ('payment_receipt', 'payment_refund')) GROUP BY kind ORDER BY kind`, [SCHOOL.code, state.startedAt]);
    const kinds = Object.fromEntries(rows.map((x) => [x.kind, x.n]));
    const want = ['shop_order_received', 'shop_order_new', 'shop_order_ready', 'shop_order_cancelled', 'shop_order_reminder', 'shop_daily_summary', 'payment_receipt'];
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
      },
    });
    const open = await api.call('PUT', '/shop/settings', { body: { isOpen: b.isOpen }, as: 'admin' });
    if (open.status >= 400) r.write(`NOTE: the shop was open before this run and couldn't be opened again (${open.message}).`);
  }
  if (state.tempParent) {
    await db.query('DELETE FROM parent_students WHERE parent_id = $1', [state.tempParent]);
    await db.query('DELETE FROM users WHERE user_id = $1', [state.tempParent]).catch(() => {});
  }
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
  const sections = [catalogue, opening, storefront, quotes, orders, office, refunds, timedJobs, families, permissions, emailSummary];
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
