// services/shop/variants.js
//
// A product's options and their combinations, saved as one list
// (PUT /api/shop/products/:id/variants). Each variant is one combination:
// one value of each option, its label the values joined with " / "
// (services/shop/options.js).
//
//   { options: [], variants }   no options: the product ends with exactly one
//                               variant, "One size": its first variant is kept
//                               and renamed (so its stock history stays), with
//                               the price and stock of variants[0] when given.
//   { options, variants }       1 to 3 options; each variant names one value of
//                               each (`optionValues`), no combination twice, at
//                               most 200. A row with a variantId changes that
//                               combination (renaming a value renames it), a
//                               row without adds one, and a combination left
//                               out is removed (removeVariants): deleted, or
//                               hidden when it has ever been ordered.
//   { hasSizes, variants }      the body before options (slices 1 to 5, and the
//                               app until it is updated): read as one option,
//                               named as the product's one option is (else
//                               "Size"), whose values are the sizes' labels in
//                               order. 1 to 40 sizes with distinct names (any
//                               case). A product with more than one option
//                               takes it only to change the price, stock or
//                               hidden of combinations it already has, under
//                               their own labels (else 409 HAS_OPTIONS).
//
// A row that leaves out priceCents, stockQty, hidden or staffPriceCents
// (slice 8: its own staff price, lower than its price, else 400
// STAFF_PRICE) keeps what it has (a new one: no own price, not counted,
// shown, no own staff price). A changed stock number is
// written to the stock history as `set`. Combinations are kept in the
// options' order (the first option's values outermost). A photo tied to a
// choice follows a renamed choice or option, and is untied when its choice
// is gone (options.retie).
//
// A bundle (slice 7) has no options of its own: its items do. Any body for
// one is refused (409 IS_A_BUNDLE).

const q = require('../../queries/shop.queries');
const orderQueries = require('../../queries/shopOrders.queries');
const { payContext } = require('./settings');
const catalog = require('./catalog');
const opts = require('./options');
const {
  ShopError, inTransaction, requiredText, has, isUuid,
} = require('./common');

const MAX_SIZES = 40;
const MAX_LABEL = 40;
const MAX_STOCK = 100000;
const UNKNOWN_SIZE = "One of those sizes isn't part of this product. Reload the page and try again.";
const UNKNOWN_COMBINATION = "One of those combinations isn't part of this product. Reload the page and try again.";
const HAS_OPTIONS = 'This product has more than one option. Change its options on the website, or update the app.';
const IS_A_BUNDLE = 'A bundle has no options of its own. Its items do.';

/**
 * What happens to the sizes a save leaves out. One that has never been
 * ordered is deleted, with its stock history. One that has been ordered is
 * kept, hidden, after the sizes the save lists (`sortFrom`), so its orders
 * still name it; if a listed size takes its name (`keepLabels`), it becomes
 * "<name> (removed)". Its option values stay as they were.
 */
async function removeVariants(tx, productId, variantIds, { keepLabels = [], sortFrom = 0 } = {}) {
  if (variantIds.length === 0) return;
  const { rows } = await tx.query(orderQueries.selectOrderedVariants, [variantIds]);
  const ordered = new Set(rows.map((r) => r.variant_id));
  const unordered = variantIds.filter((id) => !ordered.has(id));
  const kept = variantIds.filter((id) => ordered.has(id));
  if (unordered.length) await tx.query(q.deleteVariants, [productId, unordered]);
  if (kept.length) await tx.query(q.hideRemovedVariants, [productId, kept, keepLabels.map((l) => l.toLowerCase()), sortFrom]);
}

function cleanStock(value) {
  if (value == null || value === '') return null;
  if (!Number.isInteger(value) || value < 0 || value > MAX_STOCK) {
    throw new ShopError(400, 'Enter how many are in stock, from 0 to 100,000, or leave it empty to not count them.');
  }
  return value;
}

/** One row as sent: each field undefined when it wasn't sent (the size keeps it). */
function cleanRow(row, { withLabel, what = 'size' }) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) {
    throw new ShopError(400, what === 'size' ? 'Send each size with its name, price and stock.' : 'Send each combination with its choices, price and stock.');
  }
  const out = {
    variantId: row.variantId == null || row.variantId === '' ? null : row.variantId,
    priceCents: has(row, 'priceCents') ? catalog.cleanPrice(row.priceCents) : undefined,
    stockQty: has(row, 'stockQty') ? cleanStock(row.stockQty) : undefined,
    hidden: undefined,
    staffPriceCents: has(row, 'staffPriceCents') ? catalog.cleanStaffPrice(row.staffPriceCents) : undefined,
  };
  if (has(row, 'hidden')) {
    if (typeof row.hidden !== 'boolean') throw new ShopError(400, what === 'size' ? 'Say whether each size is hidden.' : 'Say whether each combination is hidden.');
    out.hidden = row.hidden;
  }
  if (withLabel) {
    out.label = requiredText(row.label, MAX_LABEL, {
      empty: 'Every size needs a name.',
      tooLong: `Keep each size name to ${MAX_LABEL} characters.`,
    });
  }
  return out;
}

const pick = (given, kept) => (given === undefined ? kept : given);

/** The one variant of a product without options. */
function planOneSize(existing, rows) {
  const first = rows.length ? cleanRow(rows[0], { withLabel: false }) : {};
  const keep = existing[0] || null;
  return {
    options: [],
    plan: [{
      variantId: keep ? keep.variant_id : null,
      label: catalog.ONE_SIZE,
      optionValues: [],
      priceCents: pick(first.priceCents, keep ? keep.price_cents : null),
      stockQty: pick(first.stockQty, keep ? keep.stock_qty : null),
      hidden: false,
      staffPriceCents: pick(first.staffPriceCents, keep ? keep.staff_price_cents : null),
    }],
    removed: existing.slice(1).map((v) => v.variant_id),
  };
}

/** A row's variant: a new one (null), or one of the product's not used yet by another row. */
function claim(row, byId, used, unknown) {
  if (row.variantId === null) return null;
  if (!isUuid(row.variantId) || !byId.has(row.variantId) || used.has(row.variantId)) throw new ShopError(400, unknown);
  used.add(row.variantId);
  return byId.get(row.variantId);
}

/** A planned combination from its row, the variant it changes (or null) and its values. */
const planned = (row, kept, values, index) => ({
  variantId: kept ? kept.variant_id : null,
  label: opts.labelOf(values),
  optionValues: values,
  index,
  priceCents: pick(row.priceCents, kept ? kept.price_cents : null),
  stockQty: pick(row.stockQty, kept ? kept.stock_qty : null),
  hidden: pick(row.hidden, kept ? kept.is_hidden : false),
  staffPriceCents: pick(row.staffPriceCents, kept ? kept.staff_price_cents : null),
});

/** Every combination's label is its own (values with " / " in them could make two the same). */
function refuseSameLabels(plan) {
  const seen = new Set();
  for (const v of plan) {
    const key = v.label.toLowerCase();
    if (seen.has(key)) throw new ShopError(400, `Two combinations would both be called ${v.label}. Rename one of the choices.`);
    seen.add(key);
  }
}

/** The combinations of a product with options (the new body). */
function planCombinations(existing, options, rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new ShopError(400, opts.MESSAGES.noCombination);
  if (rows.length > opts.MAX_COMBINATIONS) throw new ShopError(400, opts.tooManyCombinations(rows.length));
  const byId = new Map(existing.map((v) => [v.variant_id, v]));
  const used = new Set();
  const seen = new Set();
  const plan = rows.map((raw) => {
    const row = cleanRow(raw, { withLabel: false, what: 'combination' });
    const { values, index } = opts.cleanCombination(raw.optionValues, options);
    const key = index.join(',');
    if (seen.has(key)) throw new ShopError(400, `You have ${opts.labelOf(values)} twice.`);
    seen.add(key);
    return planned(row, claim(row, byId, used, UNKNOWN_COMBINATION), values, index);
  });
  plan.sort(opts.byGrid);
  refuseSameLabels(plan);
  return { options, plan, removed: existing.filter((v) => !used.has(v.variant_id)).map((v) => v.variant_id) };
}

/**
 * The old body's sizes (hasSizes true) as one option. `current` is the
 * product's options: its one option's name is kept; with more than one, the
 * rows may only change combinations it has, under their own labels.
 */
function planSizes(existing, rows, current) {
  if (!Array.isArray(rows) || rows.length === 0) throw new ShopError(400, 'Add at least one size.');
  if (rows.length > MAX_SIZES) throw new ShopError(400, `A product can have up to ${MAX_SIZES} sizes.`);
  const cleaned = rows.map((raw) => cleanRow(raw, { withLabel: true }));
  const labels = new Map(); // lower case → the name as first typed
  for (const row of cleaned) {
    const key = row.label.toLowerCase();
    if (labels.has(key)) throw new ShopError(400, `You have two sizes called ${labels.get(key)}.`);
    labels.set(key, row.label);
  }
  const byId = new Map(existing.map((v) => [v.variant_id, v]));
  const used = new Set();
  if (current.length > 1) return planOverOptions(existing, cleaned, current, { byId, used });

  const options = [{ name: current[0]?.name || opts.DEFAULT_OPTION, values: cleaned.map((r) => r.label) }];
  const plan = cleaned.map((row, i) => planned(row, claim(row, byId, used, UNKNOWN_SIZE), [row.label], [i]));
  return { options, plan, removed: existing.filter((v) => !used.has(v.variant_id)).map((v) => v.variant_id) };
}

/** The old body on a product with several options: price, stock and hidden of its own combinations only. */
function planOverOptions(existing, cleaned, options, { byId, used }) {
  const plan = [];
  for (const row of cleaned) {
    const kept = row.variantId === null ? null : byId.get(row.variantId);
    if (row.variantId !== null && (!isUuid(row.variantId) || !kept || used.has(row.variantId))) throw new ShopError(400, UNKNOWN_SIZE);
    if (!kept || kept.label !== row.label) throw new ShopError(409, HAS_OPTIONS, 'HAS_OPTIONS');
    // A combination removed earlier (its values no longer the product's) stays as it is.
    if (!opts.isCombination(kept.option_values, options)) continue;
    used.add(kept.variant_id);
    const { values, index } = opts.cleanCombination(kept.option_values, options);
    plan.push(planned(row, kept, values, index));
  }
  if (plan.length === 0) throw new ShopError(400, opts.MESSAGES.noCombination);
  plan.sort(opts.byGrid);
  return { options, plan, removed: existing.filter((v) => !used.has(v.variant_id)).map((v) => v.variant_id) };
}

/** What the body asks for: { options, plan, removed }. */
function planOf(body, existing, current) {
  if (has(body, 'options')) {
    if (body.variants != null && !Array.isArray(body.variants)) throw new ShopError(400, 'Send the combinations as a list.');
    const options = opts.cleanOptions(body.options);
    const rows = body.variants || [];
    return options.length ? planCombinations(existing, options, rows) : planOneSize(existing, rows);
  }
  if (typeof body.hasSizes !== 'boolean') throw new ShopError(400, 'Say whether it comes in sizes.');
  if (body.variants != null && !Array.isArray(body.variants)) throw new ShopError(400, 'Send the sizes as a list.');
  const rows = body.variants || [];
  return body.hasSizes ? planSizes(existing, rows, current) : planOneSize(existing, rows);
}

/** A changed stock number as a `set` movement: delta when both are numbers, else 0. */
const stockMovement = (from, to) => (from === to ? null : {
  delta: from != null && to != null ? to - from : 0,
  resultingQty: to,
});

/** Keeps each photo tied to a choice on it (renamed with it), or unties it when the choice is gone. */
async function retiePhotos(tx, productId, { before, after, kept }) {
  const { rows } = await tx.query(q.selectTiedImages, [productId]);
  for (const img of rows) {
    const next = opts.retie({ optionIndex: img.option_index, optionValue: img.option_value }, { before, after, kept });
    if (next && next.optionIndex === img.option_index && next.optionValue === img.option_value) continue;
    await tx.query(q.updateImageOption, [img.image_id, productId, next ? next.optionIndex : null, next ? next.optionValue : null]);
  }
}

/** PUT /api/shop/products/:id/variants { options, variants } (or the old { hasSizes, variants }) */
async function saveVariants({ school, productId, body = {}, user }) {
  await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    if (product.kind === 'bundle') throw new ShopError(409, IS_A_BUNDLE, 'IS_A_BUNDLE');
    const { rows: existing } = await tx.query(q.lockVariantsOf, [product.product_id]);
    const current = opts.optionsOf(product);
    const { options, plan, removed } = planOf(body, existing, current);
    catalog.refuseStaffNotLower(product, plan.map((v) => ({ price_cents: v.priceCents, staff_price_cents: v.staffPriceCents })));

    if (product.status === 'active') {
      const pay = await payContext(school, tx);
      const after = { priceCents: product.price_cents, variants: plan.map((v) => ({ label: v.label, priceCents: v.priceCents, hidden: v.hidden })) };
      catalog.refuseBreakingSale(product.status, catalog.saleProblems(catalog.saleFacts(product, existing), pay), catalog.saleProblems(after, pay));
    }

    await removeVariants(tx, product.product_id, removed, { keepLabels: plan.map((v) => v.label), sortFrom: plan.length });
    const kept = plan.filter((v) => v.variantId).map((v) => v.variantId);
    if (kept.length) await tx.query(q.parkVariantLabels, [product.product_id, kept]);
    const before = new Map(existing.map((v) => [v.variant_id, v]));
    for (const [i, v] of plan.entries()) {
      let variantId = v.variantId;
      if (variantId) {
        await tx.query(q.updateVariant, [variantId, product.product_id, v.label, v.priceCents, v.stockQty, v.hidden, i, v.optionValues, v.staffPriceCents]);
      } else {
        ({ rows: [{ variant_id: variantId }] } = await tx.query(q.insertVariant, [
          product.product_id, v.label, v.priceCents, v.stockQty, v.hidden, i, v.optionValues, v.staffPriceCents,
        ]));
      }
      const move = stockMovement(v.variantId ? before.get(variantId).stock_qty : null, v.stockQty);
      if (move) await tx.query(q.insertMovement, [school, variantId, move.delta, move.resultingQty, 'set', null, user?.userId || null]);
    }
    await tx.query(q.setOptions, [product.product_id, JSON.stringify(options)]);
    await retiePhotos(tx, product.product_id, {
      before: current,
      after: options,
      kept: plan.filter((v) => v.variantId).map((v) => ({ before: before.get(v.variantId).option_values || [], after: v.optionValues })),
    });
  });
  return catalog.getProduct(school, productId);
}

module.exports = {
  saveVariants, removeVariants, MAX_SIZES, MAX_LABEL, MAX_STOCK, HAS_OPTIONS, IS_A_BUNDLE,
};
