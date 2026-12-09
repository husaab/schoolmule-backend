// services/shop/pricing.js
//
// A cart priced from the catalogue (ShopQuote): the storefront's quote and
// the order use the same function, so what a family is shown is what an
// order charges. The browser's cart is never trusted: only its sizes and
// quantities are read.
//
// Rules this module keeps:
//   - The same size twice is one line (in the first one's place).
//   - A line has at most one problem, the first of: GONE, CLOSED (its
//     order-by date passed, school time), SIGN_IN, SOLD_OUT, LIMITED.
//   - Each line is taxed on its own (unit price × quantity) at its product's
//     rate and the shop's tax mode (services/payments/tax.js); the totals add
//     up the lines without a problem.
//   - Stock is never shown as a number above 3: "Only 2 left." is said from
//     1 to 3; a larger count that limits the quantity is said as a limit.
//   - At the counter (`counter`, the office selling to someone in front of
//     them): any product that isn't archived and has a price, hidden sizes
//     too; no order-by date, no "signed-in families", no most per order.
//     Only stock limits a line (SOLD_OUT, LIMITED "Only 5 left."), and a line
//     is at most 99 (what an order line holds).

const q = require('../../queries/shopOrders.queries');
const tax = require('../payments/tax');
const imageStore = require('./imageStore');
const { ShopError, isUuid, torontoDate } = require('./common');

const MAX_SIZES = 20;
const MAX_ASKED = 999;
/** What one order line can hold (shop_order_lines.quantity): the counter's limit, with no most per order. */
const MAX_LINE = 99;
const MAX_TOTAL_CENTS = 1000000;
const LOW_STOCK_MAX = 3;

const PROBLEMS = Object.freeze({
  GONE: 'This item is no longer in the shop.',
  SOLD_OUT: 'Sold out.',
  SIGN_IN: 'Sign in to order this.',
  CLOSED: 'Ordering has closed for this.',
});
const onlyLeft = (n) => `Only ${n} left.`;
const upTo = (n) => `You can order up to ${n} of these.`;
const TOO_MANY_SIZES = `An order can have up to ${MAX_SIZES} different items. Remove some and try again.`;
const TOO_MUCH = 'An order can be at most $10,000.00. Remove something and try again.';
const TOO_MANY_OF_ONE = `An order can have up to ${MAX_LINE} of one item.`;

/** May this viewer order it? "Signed-in families" (the shop's setting or the product's) needs a parent of the school. */
const mayOrder = (viewer, shopWho, productWho) => Boolean(viewer.signedIn) || (shopWho !== 'families' && productWho !== 'families');

/** A size's stock at the counter: out, or how many one order can take (no most per order). */
const counterStock = (stockQty) => {
  if (stockQty == null) return { stock: 'in', maxQuantity: MAX_LINE };
  if (stockQty <= 0) return { stock: 'out', maxQuantity: 0 };
  return { stock: 'in', maxQuantity: Math.min(MAX_LINE, stockQty) };
};

/** A size's stock as families see it: in, low (1 to 3, with how many) or out; and how many one order can take. */
function stockView(stockQty, maxPerOrder) {
  if (stockQty == null) return { stock: 'in', left: null, maxQuantity: maxPerOrder };
  if (stockQty <= 0) return { stock: 'out', left: null, maxQuantity: 0 };
  const maxQuantity = Math.min(maxPerOrder, stockQty);
  return stockQty <= LOW_STOCK_MAX ? { stock: 'low', left: stockQty, maxQuantity } : { stock: 'in', left: null, maxQuantity };
}

/**
 * The cart's items, checked and merged by size. With `withStudents`, each
 * keeps the child it names (the same size for two different children keeps
 * none). With `counter`, a size is at most 99 once merged. Answers
 * [{ variantId, quantity, studentId }].
 */
function cleanItems(items, { withStudents = false, counter = false } = {}) {
  if (!Array.isArray(items)) throw new ShopError(400, 'Send the cart as a list of items.');
  const merged = new Map();
  for (const item of items) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) throw new ShopError(400, 'Send each item with its size and how many.');
    const quantity = item.quantity;
    if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_ASKED) throw new ShopError(400, 'Choose how many of each item, 1 or more.');
    const variantId = String(item.variantId ?? '');
    const studentId = withStudents && item.studentId != null && item.studentId !== '' ? String(item.studentId) : null;
    const line = merged.get(variantId);
    if (line) {
      line.quantity += quantity;
      if (line.studentId !== studentId) line.mixed = true;
    } else {
      merged.set(variantId, { variantId, quantity, studentId, mixed: false });
    }
  }
  if (merged.size > MAX_SIZES) throw new ShopError(400, TOO_MANY_SIZES);
  if (counter && [...merged.values()].some((l) => l.quantity > MAX_LINE)) throw new ShopError(400, TOO_MANY_OF_ONE);
  return [...merged.values()].map((l) => ({ variantId: l.variantId, quantity: l.quantity, studentId: l.mixed ? null : l.studentId }));
}

const goneLine = (item) => ({
  variantId: item.variantId,
  productId: null,
  name: 'This item',
  sizeLabel: null,
  thumbUrl: null,
  unitPriceCents: 0,
  quantity: item.quantity,
  amountCents: 0,
  maxQuantity: 0,
  problem: { code: 'GONE', message: PROBLEMS.GONE },
});

/** Not for sale: online, a product not on sale or a hidden size; at the counter, only an archived product. */
const isGone = (row, counter) => !row || (counter ? row.product_status === 'archived' : row.product_status !== 'active' || row.is_hidden);

/** One line: its QuoteLine, and (when it can be priced) the row, its tax and the child it is for. */
function priceLine(item, row, {
  viewer, settings, today, mode, counter = false,
}) {
  if (isGone(row, counter)) return { quote: goneLine(item) };
  const unit = row.price_cents ?? row.product_price_cents;
  if (unit == null) return { quote: goneLine(item) };
  const view = counter ? counterStock(row.stock_qty) : stockView(row.stock_qty, row.max_per_order);
  const amount = unit * item.quantity;
  const quote = {
    variantId: row.variant_id,
    productId: row.product_id,
    name: row.product_name,
    sizeLabel: row.has_sizes ? row.label : null,
    thumbUrl: imageStore.publicUrl(row.thumb_path),
    unitPriceCents: unit,
    quantity: item.quantity,
    amountCents: amount,
    maxQuantity: view.maxQuantity,
    problem: null,
  };
  if (!counter && row.order_by && row.order_by < today) quote.problem = { code: 'CLOSED', message: PROBLEMS.CLOSED };
  else if (!counter && !mayOrder(viewer, settings.who_can_order, row.who_can_order)) quote.problem = { code: 'SIGN_IN', message: PROBLEMS.SIGN_IN };
  else if (view.stock === 'out') quote.problem = { code: 'SOLD_OUT', message: PROBLEMS.SOLD_OUT };
  else if (counter && item.quantity > view.maxQuantity) {
    quote.problem = { code: 'LIMITED', message: onlyLeft(row.stock_qty), availableQuantity: view.maxQuantity };
  } else if (item.quantity > view.maxQuantity) {
    const byStock = row.stock_qty != null && row.stock_qty < row.max_per_order && row.stock_qty <= LOW_STOCK_MAX;
    quote.problem = {
      code: 'LIMITED',
      message: byStock ? onlyLeft(row.stock_qty) : upTo(view.maxQuantity),
      availableQuantity: view.maxQuantity,
    };
  }
  const rate = row.tax_rate_id && row.tax_name ? { name: row.tax_name, rateMilli: row.tax_rate_milli } : null;
  return { quote, row, unitPriceCents: unit, tax: tax.taxLine(amount, rate, mode), studentId: item.studentId ?? null };
}

/**
 * Prices cleaned items (cleanItems) against the school's catalogue.
 * `settings` is the shop's settings row; `viewer` { signedIn }; `counter`
 * the counter's rules (see the top of this file).
 * @returns {{ quote: ShopQuote, lines: Array<{ quote, row?, unitPriceCents?, tax?, studentId? }> }}
 *   `lines` carry what an order copies; a line with a problem has no row when it is gone
 */
async function priceCart(conn, {
  school, settings, viewer, items, counter = false,
}) {
  const ids = [...new Set(items.map((i) => i.variantId).filter(isUuid))];
  const { rows } = ids.length ? await conn.query(q.selectCartVariants, [school, ids]) : { rows: [] };
  const byId = new Map(rows.map((r) => [r.variant_id, r]));
  const context = {
    viewer, settings, today: torontoDate(), mode: tax.normalizeMode(settings.tax_mode), counter,
  };
  const lines = items.map((item) => priceLine(item, byId.get(item.variantId), context));
  const ok = lines.filter((l) => !l.quote.problem);
  const taxes = ok.map((l) => l.tax);
  const subtotalCents = ok.reduce((sum, l) => sum + l.quote.amountCents, 0);
  const totalCents = subtotalCents + tax.addedTaxCents(taxes);
  if (totalCents > MAX_TOTAL_CENTS) throw new ShopError(400, TOO_MUCH);
  return {
    quote: {
      lines: lines.map((l) => l.quote),
      subtotalCents,
      taxCents: tax.totalTaxCents(taxes),
      taxSummary: tax.summarize(taxes),
      totalCents,
      canOrder: lines.length > 0 && ok.length === lines.length,
    },
    lines,
  };
}

module.exports = {
  priceCart, cleanItems, stockView, counterStock, mayOrder, PROBLEMS, MAX_SIZES, MAX_LINE, MAX_TOTAL_CENTS, LOW_STOCK_MAX,
  TOO_MANY_SIZES, TOO_MUCH, TOO_MANY_OF_ONE,
};
