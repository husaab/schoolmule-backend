// services/shop/variants.js
//
// A product's sizes, saved as one list (PUT /api/shop/products/:id/variants).
//
//   hasSizes false  the product ends with exactly one size, "One size": its
//                   first size is kept and renamed (so its stock history
//                   stays), with the price and stock of variants[0] when
//                   they are given.
//   hasSizes true   1 to 40 sizes with distinct names (any case). A row with
//                   a variantId changes that size, a row without adds one,
//                   and a size left out is removed (removeVariants): deleted,
//                   or hidden when it has ever been ordered.
//
// A size row that leaves out priceCents, stockQty or hidden keeps what it
// has. A changed stock number is written to the stock history as `set`.

const q = require('../../queries/shop.queries');
const orderQueries = require('../../queries/shopOrders.queries');
const { payContext } = require('./settings');
const catalog = require('./catalog');
const {
  ShopError, inTransaction, requiredText, has, isUuid,
} = require('./common');

const MAX_SIZES = 40;
const MAX_LABEL = 40;
const MAX_STOCK = 100000;
const UNKNOWN_SIZE = "One of those sizes isn't part of this product. Reload the page and try again.";

/**
 * What happens to the sizes a save leaves out. One that has never been
 * ordered is deleted, with its stock history. One that has been ordered is
 * kept, hidden, after the sizes the save lists (`sortFrom`), so its orders
 * still name it; if a listed size takes its name (`keepLabels`), it becomes
 * "<name> (removed)".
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
function cleanRow(row, { withLabel }) {
  if (!row || typeof row !== 'object' || Array.isArray(row)) throw new ShopError(400, 'Send each size with its name, price and stock.');
  const out = {
    variantId: row.variantId == null || row.variantId === '' ? null : row.variantId,
    priceCents: has(row, 'priceCents') ? catalog.cleanPrice(row.priceCents) : undefined,
    stockQty: has(row, 'stockQty') ? cleanStock(row.stockQty) : undefined,
    hidden: undefined,
  };
  if (has(row, 'hidden')) {
    if (typeof row.hidden !== 'boolean') throw new ShopError(400, 'Say whether each size is hidden.');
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

/** The one size of a product without sizes. */
function planOneSize(existing, rows) {
  const first = rows.length ? cleanRow(rows[0], { withLabel: false }) : {};
  const keep = existing[0] || null;
  return {
    plan: [{
      variantId: keep ? keep.variant_id : null,
      label: catalog.ONE_SIZE,
      priceCents: pick(first.priceCents, keep ? keep.price_cents : null),
      stockQty: pick(first.stockQty, keep ? keep.stock_qty : null),
      hidden: false,
    }],
    removed: existing.slice(1).map((v) => v.variant_id),
  };
}

function planSizes(existing, rows) {
  if (!Array.isArray(rows) || rows.length === 0) throw new ShopError(400, 'Add at least one size.');
  if (rows.length > MAX_SIZES) throw new ShopError(400, `A product can have up to ${MAX_SIZES} sizes.`);
  const byId = new Map(existing.map((v) => [v.variant_id, v]));
  const used = new Set();
  const labels = new Map(); // lower case → the name as first typed
  const plan = rows.map((raw) => {
    const row = cleanRow(raw, { withLabel: true });
    const key = row.label.toLowerCase();
    if (labels.has(key)) throw new ShopError(400, `You have two sizes called ${labels.get(key)}.`);
    labels.set(key, row.label);
    if (row.variantId === null) {
      return { variantId: null, label: row.label, priceCents: pick(row.priceCents, null), stockQty: pick(row.stockQty, null), hidden: pick(row.hidden, false) };
    }
    if (!isUuid(row.variantId) || !byId.has(row.variantId) || used.has(row.variantId)) throw new ShopError(400, UNKNOWN_SIZE);
    used.add(row.variantId);
    const kept = byId.get(row.variantId);
    return {
      variantId: kept.variant_id,
      label: row.label,
      priceCents: pick(row.priceCents, kept.price_cents),
      stockQty: pick(row.stockQty, kept.stock_qty),
      hidden: pick(row.hidden, kept.is_hidden),
    };
  });
  return { plan, removed: existing.filter((v) => !used.has(v.variant_id)).map((v) => v.variant_id) };
}

/** A changed stock number as a `set` movement: delta when both are numbers, else 0. */
const stockMovement = (from, to) => (from === to ? null : {
  delta: from != null && to != null ? to - from : 0,
  resultingQty: to,
});

/** PUT /api/shop/products/:id/variants { hasSizes, variants } */
async function saveVariants({ school, productId, body = {}, user }) {
  if (typeof body.hasSizes !== 'boolean') throw new ShopError(400, 'Say whether it comes in sizes.');
  if (body.variants != null && !Array.isArray(body.variants)) throw new ShopError(400, 'Send the sizes as a list.');
  const rows = body.variants || [];
  await inTransaction(async (tx) => {
    const product = await catalog.lockProduct(tx, school, productId);
    const { rows: existing } = await tx.query(q.lockVariantsOf, [product.product_id]);
    const { plan, removed } = body.hasSizes ? planSizes(existing, rows) : planOneSize(existing, rows);

    if (product.status === 'active') {
      const pay = await payContext(school, tx);
      const after = { priceCents: product.price_cents, variants: plan.map((v) => ({ label: v.label, priceCents: v.priceCents, hidden: v.hidden })) };
      catalog.refuseBreakingSale(product.status, catalog.saleProblems(catalog.saleFacts(product, existing), pay), catalog.saleProblems(after, pay));
    }

    await removeVariants(tx, product.product_id, removed, { keepLabels: plan.map((v) => v.label), sortFrom: plan.length });
    const kept = plan.filter((v) => v.variantId).map((v) => v.variantId);
    if (kept.length) await tx.query(q.parkVariantLabels, [product.product_id, kept]);
    const before = new Map(existing.map((v) => [v.variant_id, v.stock_qty]));
    for (const [i, v] of plan.entries()) {
      let variantId = v.variantId;
      if (variantId) {
        await tx.query(q.updateVariant, [variantId, product.product_id, v.label, v.priceCents, v.stockQty, v.hidden, i]);
      } else {
        ({ rows: [{ variant_id: variantId }] } = await tx.query(q.insertVariant, [product.product_id, v.label, v.priceCents, v.stockQty, v.hidden, i]));
      }
      const move = stockMovement(v.variantId ? before.get(variantId) : null, v.stockQty);
      if (move) await tx.query(q.insertMovement, [school, variantId, move.delta, move.resultingQty, 'set', null, user?.userId || null]);
    }
    await tx.query(q.setHasSizes, [product.product_id, body.hasSizes]);
  });
  return catalog.getProduct(school, productId);
}

module.exports = { saveVariants, removeVariants, MAX_SIZES, MAX_LABEL, MAX_STOCK };
