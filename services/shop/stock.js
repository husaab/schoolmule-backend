// services/shop/stock.js
//
// Stock: every size of the products that aren't archived, the office's
// adjustments (a delivery, a count, a correction), each size's history, and
// the numbers for the shop's summary.
//
// Rules this module keeps:
//   - A size with no number isn't counted: it is always available.
//   - An adjustment is atomic. The size's row is locked for the change, so
//     two adjustments at once both land, one after the other; one that
//     would take the stock below zero is refused, never clamped.
//   - Every change is written to shop_stock_movements with who and why.
//   - The office's "low" is the school's own mark (shop_settings.low_stock_at,
//     3 unless changed): the summary counts sizes with 1 to that many left.
//     An adjustment never sends the low-stock email (only orders do).
//   - A bundle (slice 7) has no stock of its own: it is never listed, and
//     its one variant can't be adjusted (IS_A_BUNDLE). Its items' are.

const db = require('../../config/database');
const q = require('../../queries/shop.queries');
const imageStore = require('./imageStore');
const { link } = require('./settings');
const officeOrders = require('./officeOrders');
const {
  ShopError, inTransaction, optionalText, isUuid,
} = require('./common');

const MODES = ['add', 'set', 'untrack'];
const REASONS = ['delivery', 'count', 'correction'];
const MAX_QUANTITY = 100000;
const MAX_NOTE = 200;
const HISTORY_LIMIT = 50;
const NOT_FOUND = "That size wasn't found.";

const toStockRow = (row) => ({
  variantId: row.variant_id,
  productId: row.product_id,
  productName: row.product_name,
  productStatus: row.product_status,
  hasSizes: row.has_sizes,
  label: row.label,
  // The combination's values (slice 6), aligned with its product's options; [] without options.
  optionValues: row.option_values || [],
  stockQty: row.stock_qty,
  hidden: row.is_hidden,
  thumbUrl: imageStore.publicUrl(row.thumb_path),
});

const toMovement = (row) => ({
  movementId: row.movement_id,
  delta: row.delta,
  resultingQty: row.resulting_qty,
  reason: row.reason,
  note: row.note,
  userName: row.user_name || null,
  createdAt: row.created_at,
});

/** GET /api/shop/stock: by product order, then size order. */
async function list(school) {
  const { rows } = await db.query(q.selectStockRows, [school, null]);
  return rows.map(toStockRow);
}

/** The new number for an adjustment, and the movement it writes. */
function apply(mode, current, quantity) {
  if (mode === 'add') {
    const from = current ?? 0; // a size that isn't counted starts from 0
    const next = from + quantity;
    if (next < 0) throw new ShopError(409, `That would take it below zero. It has ${from}.`, 'BELOW_ZERO');
    return { next, delta: quantity };
  }
  if (mode === 'set') return { next: quantity, delta: current == null ? 0 : quantity - current };
  if (current == null) throw new ShopError(409, "This size isn't being counted.", 'NOT_COUNTED');
  return { next: null, delta: 0 };
}

function cleanAdjustment(body = {}) {
  if (!MODES.includes(body.mode)) throw new ShopError(400, 'Choose to add stock, set the number in stock, or stop counting.');
  if (!REASONS.includes(body.reason)) throw new ShopError(400, 'Choose a reason: a delivery, a count or a correction.');
  const note = optionalText(body.note, MAX_NOTE, `Keep the note to ${MAX_NOTE} characters.`);
  const quantity = body.quantity;
  if (body.mode === 'add' && (!Number.isInteger(quantity) || quantity === 0 || Math.abs(quantity) > MAX_QUANTITY)) {
    throw new ShopError(400, 'Enter how many to add, or a negative number to take some away.');
  }
  if (body.mode === 'set' && (!Number.isInteger(quantity) || quantity < 0 || quantity > MAX_QUANTITY)) {
    throw new ShopError(400, 'Enter how many are in stock, from 0 to 100,000.');
  }
  return { mode: body.mode, reason: body.reason, note, quantity: body.mode === 'untrack' ? null : quantity };
}

async function stockRow(school, variantId) {
  const { rows: [row] } = await db.query(q.selectStockRows, [school, variantId]);
  return row ? toStockRow(row) : null;
}

async function movement(school, movementId) {
  const { rows: [row] } = await db.query(q.selectMovements, [school, null, movementId, 1]);
  return toMovement(row);
}

/** POST /api/shop/stock/adjust { variantId, mode, quantity?, reason, note? } */
async function adjust({ school, body = {}, user }) {
  if (!isUuid(body.variantId)) throw new ShopError(404, NOT_FOUND);
  const change = cleanAdjustment(body);
  const movementId = await inTransaction(async (tx) => {
    const { rows: [size] } = await tx.query(q.lockVariantStock, [body.variantId, school]);
    if (!size) throw new ShopError(404, NOT_FOUND);
    if (size.product_kind === 'bundle') throw new ShopError(409, 'A bundle has no stock of its own. Its items do.', 'IS_A_BUNDLE');
    if (size.product_status === 'archived') {
      throw new ShopError(409, 'This product is archived. Restore it to drafts to change its stock.', 'ARCHIVED');
    }
    const { next, delta } = apply(change.mode, size.stock_qty, change.quantity);
    await tx.query(q.setStock, [size.variant_id, next]);
    const { rows: [row] } = await tx.query(q.insertMovement, [school, size.variant_id, delta, next, change.reason, change.note, user?.userId || null]);
    return row.movement_id;
  });
  const [row, made] = await Promise.all([stockRow(school, body.variantId), movement(school, movementId)]);
  return { row, movement: made };
}

/** GET /api/shop/stock/:variantId/history: newest first, up to 50. */
async function history(school, variantId) {
  if (!isUuid(variantId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [size] } = await db.query(q.selectVariantOfSchool, [variantId, school]);
  if (!size) throw new ShopError(404, NOT_FOUND);
  const { rows } = await db.query(q.selectMovements, [school, variantId, null, HISTORY_LIMIT]);
  return rows.map(toMovement);
}

/**
 * GET /api/shop/summary: the counts (low at the school's mark, `lowStockAt`),
 * the New orders (the count beside Shop in the menu), and the shop's link
 * and whether it is open.
 */
async function summary(school) {
  const lowStockAt = await officeOrders.lowMark(school);
  const [{ rows: counts }, { rows: [stock] }, shop, newOrders] = await Promise.all([
    db.query(q.countProductsByStatus, [school]),
    db.query(q.selectStockSummary, [school, lowStockAt]),
    link(school),
    officeOrders.newOrders(school),
  ]);
  const products = { active: 0, draft: 0, archived: 0 };
  for (const r of counts) products[r.status] = r.n;
  return {
    products, lowStock: stock.low_stock, soldOut: stock.sold_out, lowStockAt, newOrders, shop,
  };
}

module.exports = {
  list, adjust, history, summary, apply, MODES, REASONS,
};
