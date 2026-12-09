// services/shop/bundles.js
//
// Bundles (slice 7): one price for several items, each with its own choice
// ("Grade 1 starter kit: a polo, a kilt and an agenda, $70"). This module
// loads a bundle's items with their products' combinations, and holds the
// rules every part of the shop reads them with: what can be chosen, the
// stock note, the saving, a cart line's choices, and the words. Saving a
// bundle's items is services/shop/bundleItems.js; pricing a bundle in a
// cart is services/shop/pricing.js; placing it, services/shop/orders.js.
//
// Rules this module keeps:
//   - A bundle is a product of kind 'bundle' with one variant ("One size",
//     never counted) and one to twelve items, each one of the school's
//     ordinary products and how many of it (1 to 10).
//   - Inside a bundle only an item's combinations and stock are used: its
//     product may be a draft (but not archived), with or without a price,
//     and its own limits, order-by date and "who can order" don't apply.
//     Its hidden combinations can't be chosen, at the counter neither.
//   - The family chooses a combination for each item; an item with only one
//     combination that can be chosen (an item without options) needs no
//     choice: it is taken. An item that counts more than one uses the same
//     combination for all of them.
//   - A combination's stock is judged for one bundle: it has to hold the
//     item's count ("out" below it; "left" is how many bundles it makes).
//   - The saving is the items' cheapest combinations that can be chosen,
//     bought on their own (their own price, else their product's), less the
//     bundle's price, when that is more than nothing.

const q = require('../../queries/shop.queries');
const orderQ = require('../../queries/shopOrders.queries');
const imageStore = require('./imageStore');
const { optionsOf, andList } = require('./options');

const MAX_ITEMS = 12;
const MAX_ITEM_QUANTITY = 10;
/** The one variant's label, as a product without options says it (catalog.ONE_SIZE: not required here, catalog requires this file). */
const ONE_SIZE = 'One size';
/** Families see "Only 2 left" from 3 (pricing.LOW_STOCK_MAX). */
const LOW_STOCK_MAX = 3;

const isBundle = (row) => Boolean(row) && (row.kind === 'bundle' || row.product_kind === 'bundle');

/** The combinations of an item that can be chosen: not hidden. */
const choosable = (variants) => (variants || []).filter((v) => !v.is_hidden);

/** "Polo shirt · Youth M", or the name alone for an item without options. */
const partName = ({ name, label }) => (label ? `${name} · ${label}` : name);

/** A combination's label as the family reads it: its own, or "One size" for a product without options. */
const labelOf = (item, v) => (item.hasSizes ? v.label : ONE_SIZE);

/**
 * The options the family chooses from: the item's options, each with only
 * the values a combination that can be chosen has; [] when there is nothing
 * to choose (no options, or a single combination).
 */
function choiceOptions(item) {
  const open = choosable(item.variants);
  if (open.length <= 1) return [];
  return optionsOf(item).map((o, i) => ({
    name: o.name,
    values: o.values.filter((value) => open.some((v) => (v.option_values || [])[i] === value)),
  }));
}

/** "Choose a size for Polo shirt.", "Choose a size and colour for Polo shirt." */
function chooseMessage(item) {
  const names = optionsOf(item).map((o) => o.name.toLowerCase());
  if (names.length === 0) return `Choose one for ${item.name}.`;
  const what = andList(names);
  return `Choose ${/^[aeiou]/i.test(what) ? 'an' : 'a'} ${what} for ${item.name}.`;
}

/** How many bundles a combination's stock makes (null: not counted, always enough). */
const bundlesFrom = (stockQty, perBundle) => (stockQty == null ? null : Math.max(0, Math.floor(stockQty / perBundle)));

/** A combination's stock judged for one bundle, as families see it: in, low (1 to 3 bundles, with how many) or out. */
function stockForOne(stockQty, perBundle) {
  const n = bundlesFrom(stockQty, perBundle);
  if (n == null) return { stock: 'in', left: null };
  if (n <= 0) return { stock: 'out', left: null };
  return n <= LOW_STOCK_MAX ? { stock: 'low', left: n } : { stock: 'in', left: null };
}

/** The most bundles the item allows with its best choice (Infinity when one isn't counted). */
function bestFor(item) {
  let best = 0;
  for (const v of choosable(item.variants)) {
    const n = bundlesFrom(v.stock_qty, item.quantity);
    if (n == null) return Infinity;
    best = Math.max(best, n);
  }
  return best;
}

/**
 * The office's stock note for an item, at the school's low mark: "Not
 * counted", "Youth M sold out · 3 others low", "2 low", "All in stock"; for
 * an item without options "Sold out", "2 left", "In stock". A combination is
 * sold out when it can't make one bundle (fewer than the item's count).
 */
function stockLine(item, mark) {
  const open = choosable(item.variants);
  if (open.length === 0) return 'Nothing can be chosen';
  const counted = open.filter((v) => v.stock_qty != null);
  if (counted.length === 0) return 'Not counted';
  const out = counted.filter((v) => v.stock_qty < item.quantity);
  const low = counted.filter((v) => v.stock_qty >= item.quantity && v.stock_qty <= mark);
  if (open.length === 1) {
    if (out.length) return 'Sold out';
    if (low.length) return `${low[0].stock_qty} left`;
    return 'In stock';
  }
  const words = [];
  if (out.length === 1) words.push(`${out[0].label} sold out`);
  else if (out.length > 1) words.push(`${out.length} sold out`);
  if (low.length) {
    if (words.length) words.push(`${low.length} ${low.length === 1 ? 'other' : 'others'} low`);
    else words.push(low.length === 1 ? `${low[0].label} low` : `${low.length} low`);
  }
  return words.length ? words.join(' · ') : 'All in stock';
}

/** The cheapest combination of the item that can be chosen, bought on its own (null: none has a price). */
function cheapestOf(item) {
  const prices = choosable(item.variants).map((v) => v.price_cents ?? item.priceCents).filter((p) => p != null);
  return prices.length ? Math.min(...prices) : null;
}

/** What the bundle saves on its items bought on their own; null when it saves nothing (or the items can't be priced). */
function savingCents(bundlePriceCents, items) {
  if (bundlePriceCents == null || !items || items.length === 0) return null;
  let own = 0;
  for (const item of items) {
    const cheapest = cheapestOf(item);
    if (cheapest == null) return null;
    own += cheapest * item.quantity;
  }
  return own > bundlePriceCents ? own - bundlePriceCents : null;
}

/** Why an item keeps the bundle off sale, or null: archived, or nothing to choose. */
function itemProblem(item) {
  if (item.status === 'archived') return `${item.name} is archived. Restore it or take it out.`;
  if (item.kind === 'bundle') return 'A bundle can\'t contain another bundle.';
  if (choosable(item.variants).length === 0) return `${item.name} has nothing that can be chosen.`;
  return null;
}

/** Can a bundle with these items be ordered at all (each item there, with something to choose)? */
const allChoosable = (items) => items.length > 0 && items.every((i) => !itemProblem(i));

// ─── Loading ─────────────────────────────────────────────────────────

const toItem = (row, variants) => ({
  itemId: row.item_id,
  bundleId: row.bundle_id,
  productId: row.product_id,
  name: row.product_name,
  status: row.product_status,
  kind: row.product_kind,
  options: row.options,
  hasSizes: row.has_sizes,
  priceCents: row.product_price_cents,
  thumbPath: row.thumb_path,
  quantity: row.quantity,
  sortOrder: row.sort_order,
  // The product's combinations, with what pricing reads of each (selectCartVariantsOfProducts).
  variants,
});

/**
 * The items of these bundles, each with its product and every combination
 * of it (hidden ones too): Map bundleId → items in the bundle's order.
 */
async function loadItems(conn, school, bundleIds) {
  const out = new Map(bundleIds.map((id) => [id, []]));
  if (bundleIds.length === 0) return out;
  const { rows } = await conn.query(q.selectBundleItemsOf, [school, bundleIds]);
  const productIds = [...new Set(rows.map((r) => r.product_id))];
  const { rows: variantRows } = productIds.length
    ? await conn.query(orderQ.selectCartVariantsOfProducts, [school, productIds])
    : { rows: [] };
  const byProduct = new Map();
  for (const v of variantRows) {
    if (!byProduct.has(v.product_id)) byProduct.set(v.product_id, []);
    byProduct.get(v.product_id).push(v);
  }
  for (const r of rows) {
    if (!out.has(r.bundle_id)) out.set(r.bundle_id, []);
    out.get(r.bundle_id).push(toItem(r, byProduct.get(r.product_id) || []));
  }
  return out;
}

/** The bundles each of these products is in: Map productId → [{ productId, name, status }] in the office's order. */
async function bundlesContaining(conn, school, productIds) {
  const out = new Map(productIds.map((id) => [id, []]));
  if (productIds.length === 0) return out;
  const { rows } = await conn.query(q.selectBundlesContaining, [school, productIds]);
  for (const r of rows) {
    if (!out.has(r.product_id)) out.set(r.product_id, []);
    out.get(r.product_id).push({ productId: r.bundle_id, name: r.name, status: r.status });
  }
  return out;
}

// ─── Shapes ──────────────────────────────────────────────────────────

/** BundleItem (the office's catalogue), at the school's low mark. */
const toBundleItem = (item, mark) => ({
  itemId: item.itemId,
  productId: item.productId,
  name: item.name,
  thumbUrl: imageStore.publicUrl(item.thumbPath),
  quantity: item.quantity,
  status: item.status,
  options: choiceOptions(item),
  combinations: choosable(item.variants).length,
  stockLine: stockLine(item, mark),
});

/** PublicBundleItem: what the family chooses from, each combination's stock judged for one bundle. */
const toPublicItem = (item) => ({
  itemId: item.itemId,
  productId: item.productId,
  name: item.name,
  thumbUrl: imageStore.publicUrl(item.thumbPath),
  quantity: item.quantity,
  options: choiceOptions(item),
  variants: choosable(item.variants).map((v) => ({
    variantId: v.variant_id,
    optionValues: v.option_values || [],
    label: labelOf(item, v),
    ...stockForOne(v.stock_qty, item.quantity),
  })),
});

// ─── A cart line's choices ───────────────────────────────────────────

/**
 * A bundle's cart line against its items: each item's combination (the one
 * chosen, or the only one there is), or none yet. `choices` is
 * [{ itemId, variantId }] (lower case). Answers { gone: true } when the
 * bundle can't be ordered at all (no items, an item archived or with
 * nothing to choose), else { parts: [{ item, row, perBundle }] } in the
 * bundle's order, `row` the chosen combination or null.
 */
function resolveParts(items, choices = []) {
  if (!allChoosable(items)) return { gone: true };
  const chosen = new Map((choices || []).map((c) => [String(c.itemId).toLowerCase(), String(c.variantId).toLowerCase()]));
  const parts = items.map((item) => {
    const open = choosable(item.variants);
    const asked = chosen.get(String(item.itemId).toLowerCase());
    let row = asked ? open.find((v) => v.variant_id === asked) || null : null;
    if (!row && open.length === 1) [row] = open;
    return { item, row, perBundle: item.quantity };
  });
  return { gone: false, parts };
}

/** A part's name and label as the quote and the order say them. */
const partWords = (part) => ({ name: part.item.name, label: part.row && part.item.hasSizes ? part.row.label : null });

module.exports = {
  MAX_ITEMS,
  MAX_ITEM_QUANTITY,
  ONE_SIZE,
  isBundle,
  choosable,
  choiceOptions,
  chooseMessage,
  partName,
  partWords,
  stockForOne,
  bundlesFrom,
  bestFor,
  stockLine,
  cheapestOf,
  savingCents,
  itemProblem,
  allChoosable,
  loadItems,
  bundlesContaining,
  toBundleItem,
  toPublicItem,
  resolveParts,
};
