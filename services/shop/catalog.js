// services/shop/catalog.js
//
// The shop's products: what each one answers with (ShopProduct), the list,
// and the office's changes: create, edit, status, duplicate, delete and
// order. Options and their combinations are services/shop/variants.js,
// photos services/shop/photos.js.
//
// Rules this module keeps:
//   - A product always has at least one size (a combination of its options,
//     slice 6); a new one has no options and "One size".
//   - A size's price is its own when set, else the product's.
//   - Only a product with no saleProblems can go on sale, and an edit that
//     would give a product on sale a new problem is refused (WOULD_BREAK_SALE).
//   - A tax rate is one of the school's; an archived one only where the
//     product already has it.
//   - A product that has ever been ordered can only be archived (productHasOrders).
//   - soldCount (a product's, and each size's) is the quantity on orders that
//     aren't cancelled.
//   - Who can buy it (slice 6): `grades`, a set of the school's grades (none:
//     every grade), and a limit per student or per family (limitQty 1 to 99
//     with limitPer, both or neither). limitLine says it in words.
//   - A product's kind (slice 7) is 'product' or 'bundle', for good. A bundle
//     has what a product has, but instead of options and stock, one to
//     twelve items (services/shop/bundles.js, saved by bundleItems.js). It
//     goes on sale with a price, an item, and every item's product not
//     archived with something to choose. A product in a bundle can't be
//     deleted (IN_A_BUNDLE); archiving it puts the bundles on sale that hold
//     it back to drafts (`bundlesOffSale` in the answer). Locks are taken
//     bundles first, then their items' products.
//   - Discounts (slice 8): a product (a bundle too) and each combination can
//     have a staff price, lower than the ordinary price it replaces (400
//     STAFF_PRICE otherwise: the product's against its price, a
//     combination's own against its price, its own else the product's); a
//     combination's staff price is its own, else the product's, else none
//     (effectiveStaffPriceCents, null where it wouldn't be lower than the
//     combination's price). `discountable` false is "no discounts": the
//     sibling percent and codes skip it, its staff price still applies.

const db = require('../../config/database');
const q = require('../../queries/shop.queries');
const orderQueries = require('../../queries/shopOrders.queries');
const taxSettings = require('../payments/taxSettings');
const { MIN_ITEM_CENTS, MAX_ITEM_CENTS } = require('../payments/paymentField');
const categories = require('./categories');
const imageStore = require('./imageStore');
const options = require('./options');
const secondary = require('../secondary/settings');
const bundles = require('./bundles');
const {
  payContext, link, lowMarkOf, DEFAULTS,
} = require('./settings');
const {
  ShopError, inTransaction, plain, optionalText, requiredText, has, isUuid, torontoDate, reorder,
} = require('./common');

const ONE_SIZE = 'One size';
const STATUSES = ['draft', 'active', 'archived'];
const KINDS = ['product', 'bundle'];
const MAX_NAME = 120;
const MAX_DESCRIPTION = 2000;
const MAX_NOTE = 200;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const BAD_PRICE = 'Enter a price between $0.50 and $10,000.00.';
const BAD_STAFF_PRICE = 'Enter a staff price between $0.50 and $10,000.00.';
const STAFF_NOT_LOWER = 'The staff price must be lower than the price.';
const NOT_FOUND = "That product wasn't found.";

const PROBLEMS = Object.freeze({
  price: 'Give it a price.',
  sizeName: 'Every size needs a name.',
  visibleSize: "It needs at least one size that isn't hidden.",
  payment: 'Your shop needs a way to be paid: connect Stripe, or allow paying at the office in Shop settings.',
  noItems: 'Add at least one item.',
});

/** "It is part of Grade 1 starter kit. Take it out of the bundle first." (one bundle or several) */
function inABundle(names) {
  const list = options.andList(names);
  return names.length === 1
    ? `It is part of ${list}. Take it out of the bundle first.`
    : `It is part of ${list}. Take it out of the bundles first.`;
}

/**
 * Has anyone ever ordered this product (a cancelled order counts)? One that
 * has can only be archived, never deleted.
 */
async function productHasOrders(conn, productId) {
  const { rows } = await conn.query(orderQueries.selectOrderedProducts, [[productId]]);
  return rows.length > 0;
}

/**
 * Why a product can't go on sale yet, in the order the office should fix
 * them. `product` is { priceCents, variants: [{ label, priceCents, hidden }] }
 * (a bundle: { kind: 'bundle', priceCents, items: bundles.loadItems' items });
 * `pay` is settings.payContext.
 */
function saleProblems(product, pay) {
  if (product.kind === 'bundle') {
    const problems = [];
    if (product.priceCents == null) problems.push(PROBLEMS.price);
    if (!product.items || product.items.length === 0) problems.push(PROBLEMS.noItems);
    for (const item of product.items || []) {
      const problem = bundles.itemProblem(item);
      if (problem && !problems.includes(problem)) problems.push(problem);
    }
    if (!pay.canTakeCards && !pay.allowOffline) problems.push(PROBLEMS.payment);
    return problems;
  }
  const visible = product.variants.filter((v) => !v.hidden);
  const problems = [];
  if (product.priceCents == null && visible.some((v) => v.priceCents == null)) problems.push(PROBLEMS.price);
  if (product.variants.some((v) => !plain(v.label))) problems.push(PROBLEMS.sizeName);
  if (visible.length === 0) problems.push(PROBLEMS.visibleSize);
  if (!pay.canTakeCards && !pay.allowOffline) problems.push(PROBLEMS.payment);
  return problems;
}

/** A product's sale facts from its row and size rows (and a bundle's items). */
const saleFacts = (row, variantRows, items = []) => ({
  kind: row.kind || 'product',
  priceCents: row.price_cents,
  variants: variantRows.map((v) => ({ label: v.label, priceCents: v.price_cents, hidden: v.is_hidden })),
  items,
});

/** The sale facts of a product as it is now, read inside `conn` (its sizes, and a bundle's items). */
async function currentFacts(conn, school, row) {
  const [{ rows: variantRows }, items] = await Promise.all([
    conn.query(q.selectVariantsOf, [[row.product_id]]),
    row.kind === 'bundle' ? bundles.loadItems(conn, school, [row.product_id]) : new Map(),
  ]);
  return { variantRows, items: items.get(row.product_id) || [] };
}

/**
 * An edit to a product on sale may not give it a problem it didn't have
 * (one it already had, like a shop that can't be paid, is not the edit's doing).
 */
function refuseBreakingSale(status, before, after) {
  if (status !== 'active') return;
  const added = after.filter((p) => !before.includes(p));
  if (added.length) throw new ShopError(400, added[0], 'WOULD_BREAK_SALE');
}

// ─── Shaping ─────────────────────────────────────────────────────────

const toImage = (row) => ({
  imageId: row.image_id,
  url: imageStore.publicUrl(row.path),
  thumbUrl: imageStore.publicUrl(row.thumb_path),
  alt: row.alt,
  sortOrder: row.sort_order,
  // The choice this photo shows ("this is the Navy one"), or none.
  optionIndex: row.option_index ?? null,
  optionValue: row.option_value ?? null,
});

/** A combination's staff price as staff pay it: its own, else the product's, when lower than its price; else null. */
function effectiveStaffPrice(row, product) {
  const price = row.price_cents ?? product.price_cents ?? null;
  const staff = row.staff_price_cents ?? product.staff_price_cents ?? null;
  return staff != null && price != null && staff < price ? staff : null;
}

const toVariant = (row, product, sold) => ({
  variantId: row.variant_id,
  label: row.label,
  priceCents: row.price_cents,
  effectivePriceCents: row.price_cents ?? product.price_cents ?? null,
  stockQty: row.stock_qty,
  hidden: row.is_hidden,
  sortOrder: row.sort_order,
  soldCount: sold.get(row.variant_id) || 0,
  optionValues: row.option_values || [],
  // Slice 8: its own staff price, and the one staff pay.
  staffPriceCents: row.staff_price_cents ?? null,
  effectiveStaffPriceCents: effectiveStaffPrice(row, product),
});

/** Who can buy it, as the answer says it (ShopProduct and PublicProduct). */
const limitsOf = (row) => {
  const grades = row.grades || [];
  return {
    grades,
    limitQty: row.limit_qty ?? null,
    limitPer: row.limit_per ?? null,
    limitLine: options.limitLine({ grades, limitQty: row.limit_qty ?? null, limitPer: row.limit_per ?? null }),
  };
};

function toProduct(row, {
  images, variants, pay, today, canDelete, sold, items = [], inBundles = [], mark,
}) {
  const sizes = variants.map((v) => toVariant(v, row, sold));
  const prices = sizes.filter((v) => !v.hidden && v.effectivePriceCents != null).map((v) => v.effectivePriceCents);
  const bundle = row.kind === 'bundle';
  return {
    productId: row.product_id,
    name: row.name,
    description: row.description,
    categoryId: row.category_id,
    categoryName: row.category_name,
    status: row.status,
    priceCents: row.price_cents,
    taxRateId: row.tax_rate_id,
    tax: row.tax_rate_id && row.tax_name
      ? { name: row.tax_name, rateMilli: row.tax_rate_milli, archived: Boolean(row.tax_archived) }
      : null,
    whoCanOrder: row.who_can_order,
    hasSizes: row.has_sizes,
    options: options.optionsOf(row),
    ...limitsOf(row),
    maxPerOrder: row.max_per_order,
    orderBy: row.order_by,
    orderingClosed: Boolean(row.order_by && row.order_by < today),
    availabilityNote: row.availability_note,
    sortOrder: row.sort_order,
    images: images.map(toImage),
    variants: sizes,
    priceRange: prices.length ? { minCents: Math.min(...prices), maxCents: Math.max(...prices) } : null,
    soldCount: sold.get(row.product_id) || 0,
    canDelete,
    saleProblems: saleProblems(saleFacts(row, variants, items), pay),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    // Slice 7: a bundle's items and what it saves; for a product, the bundles it is in.
    kind: bundle ? 'bundle' : 'product',
    items: bundle ? items.map((i) => bundles.toBundleItem(i, mark)) : [],
    savingCents: bundle ? bundles.savingCents(row.price_cents, items) : null,
    inBundles: bundle ? [] : inBundles,
    // Slice 8: what staff pay (null: none), and whether the sibling percent and codes apply to it.
    staffPriceCents: row.staff_price_cents ?? null,
    discountable: row.discountable !== false,
  };
}

const groupBy = (rows, key) => rows.reduce((map, row) => {
  if (!map.has(row[key])) map.set(row[key], []);
  map.get(row[key]).push(row);
  return map;
}, new Map());

/** ShopProducts for product rows (PRODUCT_SELECT), with their photos and sizes (a bundle's items; a product's bundles). */
async function shapeAll(conn, school, rows) {
  if (rows.length === 0) return [];
  const ids = rows.map((r) => r.product_id);
  const bundleIds = rows.filter((r) => r.kind === 'bundle').map((r) => r.product_id);
  const productIds = rows.filter((r) => r.kind !== 'bundle').map((r) => r.product_id);
  const [{ rows: imageRows }, { rows: variantRows }, pay, { rows: soldRows }, { rows: ordered }, items, containing, settingsRow] = await Promise.all([
    conn.query(q.selectImagesOf, [ids]),
    conn.query(q.selectVariantsOf, [ids]),
    payContext(school, conn),
    conn.query(orderQueries.selectSoldCounts, [ids]),
    conn.query(orderQueries.selectOrderedProducts, [ids]),
    bundles.loadItems(conn, school, bundleIds),
    bundles.bundlesContaining(conn, school, productIds),
    bundleIds.length ? conn.query(q.selectSettings, [school]).then((r) => r.rows[0]) : null,
  ]);
  const mark = lowMarkOf(settingsRow || DEFAULTS);
  const images = groupBy(imageRows, 'product_id');
  const variants = groupBy(variantRows, 'product_id');
  // One map for both: product ids and size ids never collide.
  const sold = new Map();
  for (const r of soldRows) {
    sold.set(r.product_id, (sold.get(r.product_id) || 0) + r.sold);
    if (r.variant_id) sold.set(r.variant_id, (sold.get(r.variant_id) || 0) + r.sold);
  }
  const hasOrders = new Set(ordered.map((r) => r.product_id));
  const today = torontoDate();
  return rows.map((row) => {
    const inBundles = containing.get(row.product_id) || [];
    return toProduct(row, {
      images: images.get(row.product_id) || [],
      variants: variants.get(row.product_id) || [],
      pay,
      today,
      // Never once ordered, nor in a bundle (take it out first).
      canDelete: !hasOrders.has(row.product_id) && inBundles.length === 0,
      sold,
      items: items.get(row.product_id) || [],
      inBundles,
      mark,
    });
  });
}

/** GET /api/shop/products/:id */
async function getProduct(school, productId, conn = db) {
  if (!isUuid(productId)) throw new ShopError(404, NOT_FOUND);
  const { rows } = await conn.query(q.selectProductsByIds, [school, [productId]]);
  if (rows.length === 0) throw new ShopError(404, NOT_FOUND);
  return (await shapeAll(conn, school, rows))[0];
}

/** The product's row, locked until the transaction ends. 404 when it isn't this school's. */
async function lockProduct(tx, school, productId) {
  if (!isUuid(productId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [row] } = await tx.query(q.lockProduct, [productId, school]);
  if (!row) throw new ShopError(404, NOT_FOUND);
  return row;
}

async function countsOf(school) {
  const { rows } = await db.query(q.countProductsByStatus, [school]);
  const counts = { active: 0, draft: 0, archived: 0 };
  for (const r of rows) counts[r.status] = r.n;
  return counts;
}

/**
 * GET /api/shop/products?status&q&kind: the filtered list, counts that
 * ignore the filters, and the shop's own link (a product's is
 * `<shop.path>/<productId>`). `kind` 'product' or 'bundle' (slice 7).
 */
async function listProducts(school, query = {}) {
  const status = query.status == null || query.status === '' ? null : String(query.status);
  if (status && !STATUSES.includes(status)) throw new ShopError(400, 'Show drafts, products on sale or archived ones.');
  const kind = query.kind == null || query.kind === '' ? null : String(query.kind);
  if (kind && !KINDS.includes(kind)) throw new ShopError(400, 'Show products or bundles.');
  const search = plain(query.q).slice(0, MAX_NAME);
  const pattern = search ? `%${search.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null;
  const [{ rows }, counts, shop] = await Promise.all([
    db.query(q.selectProducts, [school, status, pattern, kind]),
    countsOf(school),
    link(school),
  ]);
  return { products: await shapeAll(db, school, rows), counts, shop };
}

// ─── What the office typed ───────────────────────────────────────────

const cleanName = (value) => requiredText(value, MAX_NAME, {
  empty: 'Give the product a name.',
  tooLong: `Keep the product name to ${MAX_NAME} characters.`,
});

/** A price in cents, or null for none. */
function cleanPrice(value, message = BAD_PRICE) {
  if (value == null || value === '') return null;
  if (!Number.isInteger(value) || value < MIN_ITEM_CENTS || value > MAX_ITEM_CENTS) throw new ShopError(400, message);
  return value;
}

/** A staff price in cents, or null for none (slice 8). */
const cleanStaffPrice = (value) => cleanPrice(value, BAD_STAFF_PRICE);

/**
 * A staff price is lower than the price it replaces: the product's against
 * its price; each combination's own against its price (its own, else the
 * product's). `variants` are rows (price_cents, staff_price_cents).
 */
function refuseStaffNotLower(product, variants = []) {
  const notLower = (staff, price) => staff != null && price != null && staff >= price;
  if (notLower(product.staff_price_cents, product.price_cents)
    || variants.some((v) => notLower(v.staff_price_cents, v.price_cents ?? product.price_cents))) {
    throw new ShopError(400, STAFF_NOT_LOWER, 'STAFF_PRICE');
  }
}

function cleanDate(value) {
  if (value == null || value === '') return null;
  const date = String(value);
  const parsed = DATE_RE.test(date) ? new Date(`${date}T12:00:00Z`) : null;
  if (!parsed || Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== date) {
    throw new ShopError(400, 'Enter the order-by date as a date.');
  }
  return date;
}

/** The PATCH fields that were sent, checked, as columns (category and tax are checked against the school later). */
function normalizeProduct(body = {}) {
  const out = {};
  if (has(body, 'name')) out.name = cleanName(body.name);
  if (has(body, 'description')) {
    out.description = optionalText(body.description, MAX_DESCRIPTION, `Keep the description to ${MAX_DESCRIPTION.toLocaleString('en-CA')} characters.`);
  }
  if (has(body, 'availabilityNote')) {
    out.availability_note = optionalText(body.availabilityNote, MAX_NOTE, `Keep the availability note to ${MAX_NOTE} characters.`);
  }
  if (has(body, 'priceCents')) out.price_cents = cleanPrice(body.priceCents);
  if (has(body, 'staffPriceCents')) out.staff_price_cents = cleanStaffPrice(body.staffPriceCents);
  if (has(body, 'discountable')) {
    if (typeof body.discountable !== 'boolean') throw new ShopError(400, 'Say whether discounts apply to it.');
    out.discountable = body.discountable;
  }
  if (has(body, 'maxPerOrder')) {
    if (!Number.isInteger(body.maxPerOrder) || body.maxPerOrder < 1 || body.maxPerOrder > 99) {
      throw new ShopError(400, 'Choose how many one order can have, from 1 to 99.');
    }
    out.max_per_order = body.maxPerOrder;
  }
  if (has(body, 'orderBy')) out.order_by = cleanDate(body.orderBy);
  if (has(body, 'whoCanOrder')) {
    if (!['shop', 'families'].includes(body.whoCanOrder)) {
      throw new ShopError(400, 'Choose who can order it: whoever the shop allows, or signed-in families only.');
    }
    out.who_can_order = body.whoCanOrder;
  }
  if (has(body, 'grades')) out.grades = options.cleanGrades(body.grades);
  // Checked again with the product's own (both or neither) in updateProduct.
  if (has(body, 'limitQty')) out.limit_qty = body.limitQty === '' ? null : body.limitQty;
  if (has(body, 'limitPer')) out.limit_per = body.limitPer === '' ? null : body.limitPer;
  return out;
}

// ─── Changes ─────────────────────────────────────────────────────────

/**
 * POST /api/shop/products { name, kind? }: a draft with one "One size",
 * placed last. A bundle (kind 'bundle') keeps that one variant, never
 * counted, and starts with no items.
 */
async function createProduct({ school, body = {}, user }) {
  const name = cleanName(body.name);
  const kind = body.kind == null || body.kind === '' ? 'product' : body.kind;
  if (!KINDS.includes(kind)) throw new ShopError(400, 'Choose a product or a bundle.');
  const productId = await inTransaction(async (tx) => {
    const { rows: [row] } = await tx.query(q.insertProduct, [school, name, user?.userId || null, kind]);
    await tx.query(q.insertVariant, [row.product_id, ONE_SIZE, null, null, false, 0, [], null]);
    return row.product_id;
  });
  return getProduct(school, productId);
}

/** PATCH /api/shop/products/:id */
async function updateProduct({ school, productId, body = {} }) {
  const changes = normalizeProduct(body);
  await inTransaction(async (tx) => {
    const row = await lockProduct(tx, school, productId);
    if (has(body, 'categoryId')) changes.category_id = await categories.resolveForProduct(tx, school, body.categoryId);
    if (has(body, 'taxRateId')) {
      const id = body.taxRateId === '' ? null : body.taxRateId;
      const rate = await taxSettings.resolveForRequest(tx, school, id, { keep: row.tax_rate_id });
      changes.tax_rate_id = rate ? rate.taxRateId : null;
    }
    if (Object.keys(changes).length === 0) return;
    if (changes.grades?.length) {
      const offered = [...secondary.gradesOf(await secondary.settingsOf(school, tx)), ...(row.grades || [])];
      if (!changes.grades.every((g) => offered.includes(g))) throw new ShopError(400, "Choose from your school's grades.");
    }
    const next = { ...row, ...changes };
    if (has(changes, 'limit_qty') || has(changes, 'limit_per')) {
      const limit = options.cleanLimit(next.limit_qty ?? null, next.limit_per ?? null);
      next.limit_qty = limit.limitQty;
      next.limit_per = limit.limitPer;
    }
    if (has(changes, 'price_cents') || has(changes, 'staff_price_cents')) {
      const { rows: variantRows } = await tx.query(q.selectVariantsOf, [[row.product_id]]);
      refuseStaffNotLower(next, variantRows);
    }
    if (row.status === 'active') {
      const [{ variantRows, items }, pay] = await Promise.all([currentFacts(tx, school, row), payContext(school, tx)]);
      refuseBreakingSale(row.status, saleProblems(saleFacts(row, variantRows, items), pay), saleProblems(saleFacts(next, variantRows, items), pay));
    }
    await tx.query(q.updateProduct, [
      row.product_id, school, next.name, next.description, next.category_id, next.price_cents, next.tax_rate_id,
      next.who_can_order, next.max_per_order, next.order_by, next.availability_note, next.grades || [], next.limit_qty ?? null,
      next.limit_per ?? null, next.staff_price_cents ?? null, next.discountable !== false,
    ]);
  });
  return getProduct(school, productId);
}

// draft → active needs no saleProblems; anything can be archived; an
// archived product comes back as a draft.
const MOVES = Object.freeze({ draft: ['active', 'archived'], active: ['draft', 'archived'], archived: ['draft', 'archived'] });

function refusedMove(from, to) {
  if (from === to) return from === 'active' ? "It's already on sale." : "It's already a draft.";
  return 'Restore it to drafts before putting it on sale.';
}

/**
 * A bundle's items' products, held (FOR SHARE) while it goes on sale, so
 * none is archived meanwhile (taken after the bundle's own row).
 */
async function holdItemProducts(tx, school, bundleId) {
  const { rows } = await tx.query('SELECT DISTINCT product_id FROM shop_bundle_items WHERE bundle_id = $1', [bundleId]);
  if (rows.length) await tx.query(q.shareProducts, [school, rows.map((r) => r.product_id)]);
}

/**
 * POST /api/shop/products/:id/status { status }. Archiving a product that is
 * in bundles on sale puts them back to drafts: the answer is the
 * ShopProduct with `bundlesOffSale` (their names; [] for none).
 */
async function setStatus({ school, productId, body = {} }) {
  const { status } = body;
  if (!STATUSES.includes(status)) throw new ShopError(400, 'Choose draft, on sale or archived.');
  const offSale = await inTransaction(async (tx) => {
    // Bundles first, then their items' products: the bundles this product is in, before its own row.
    if (status === 'archived' && isUuid(productId)) {
      const { rows } = await tx.query(q.selectBundlesContaining, [school, [productId]]);
      const ids = [...new Set(rows.map((r) => r.bundle_id))];
      if (ids.length) await tx.query(q.lockBundles, [school, ids]);
    }
    const row = await lockProduct(tx, school, productId);
    if (!MOVES[row.status].includes(status)) throw new ShopError(400, refusedMove(row.status, status));
    if (status === 'active') {
      if (row.kind === 'bundle') await holdItemProducts(tx, school, row.product_id);
      const [{ variantRows, items }, pay] = await Promise.all([currentFacts(tx, school, row), payContext(school, tx)]);
      const problems = saleProblems(saleFacts(row, variantRows, items), pay);
      if (problems.length) throw new ShopError(400, problems[0], 'NOT_READY', { problems });
    }
    if (status !== row.status) await tx.query(q.setProductStatus, [row.product_id, school, status]);
    if (status !== 'archived' || row.status === 'archived' || row.kind === 'bundle') return [];
    const { rows: off } = await tx.query(q.takeBundlesOffSale, [school, row.product_id]);
    return off
      .sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name, 'en', { sensitivity: 'base' }))
      .map((b) => b.name);
  });
  return { ...(await getProduct(school, productId)), bundlesOffSale: offSale };
}

/**
 * POST /api/shop/products/:id/duplicate: a draft copy with its options,
 * combinations, prices and limits (a bundle's items); no stock count, no photos.
 */
async function duplicateProduct({ school, productId, user }) {
  const copyId = await inTransaction(async (tx) => {
    const row = await lockProduct(tx, school, productId);
    const name = `Copy of ${row.name}`.slice(0, MAX_NAME).trimEnd();
    const { rows: [copy] } = await tx.query(q.duplicateProduct, [row.product_id, school, name, user?.userId || null]);
    await tx.query(q.duplicateVariants, [row.product_id, copy.product_id]);
    if (row.kind === 'bundle') await tx.query(q.duplicateBundleItems, [row.product_id, copy.product_id]);
    return copy.product_id;
  });
  return getProduct(school, copyId);
}

/** DELETE /api/shop/products/:id: the product, its sizes, stock history and photos. */
async function deleteProduct({ school, productId }) {
  const files = await inTransaction(async (tx) => {
    const row = await lockProduct(tx, school, productId);
    if (await productHasOrders(tx, row.product_id)) {
      throw new ShopError(409, 'This product has been ordered, so it can only be archived.', 'HAS_ORDERS');
    }
    const inBundles = (await bundles.bundlesContaining(tx, school, [row.product_id])).get(row.product_id) || [];
    if (inBundles.length) throw new ShopError(409, inABundle(inBundles.map((b) => b.name)), 'IN_A_BUNDLE');
    const { rows } = await tx.query(q.selectImagePaths, [row.product_id]);
    await tx.query(q.deleteProduct, [row.product_id, school]);
    return rows.flatMap((r) => [r.path, r.thumb_path]);
  });
  await imageStore.discard(files, { school, productId });
  return { deleted: true };
}

/** PUT /api/shop/products/order { productIds }: answers as the list. */
async function setOrder({ school, body = {}, query = {} }) {
  await inTransaction(async (tx) => {
    const { rows } = await tx.query(q.selectProductIdsInOrder, [school]);
    const ids = reorder(rows.map((r) => r.product_id), body.productIds);
    if (!ids) throw new ShopError(400, "Those products don't match your shop's list. Reload the page and try again.");
    await tx.query(q.setProductOrder, [school, ids]);
  });
  return listProducts(school, query);
}

module.exports = {
  ONE_SIZE,
  KINDS,
  limitsOf,
  PROBLEMS,
  currentFacts,
  productHasOrders,
  saleProblems,
  saleFacts,
  refuseBreakingSale,
  cleanPrice,
  cleanStaffPrice,
  refuseStaffNotLower,
  effectiveStaffPrice,
  STAFF_NOT_LOWER,
  getProduct,
  lockProduct,
  listProducts,
  createProduct,
  updateProduct,
  setStatus,
  duplicateProduct,
  deleteProduct,
  setOrder,
};
