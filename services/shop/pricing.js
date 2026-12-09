// services/shop/pricing.js
//
// A cart priced from the catalogue (ShopQuote): the storefront's quote and
// the order use the same function, so what a family is shown is what an
// order charges. The browser's cart is never trusted: only its sizes,
// quantities and children are read.
//
// Rules this module keeps:
//   - One line per size (combination) and child (slice 6): the same size for
//     the same child (or for no child) is one line, in the first one's place;
//     for two children it stays two lines, in the order sent. Stock and the
//     product's most per order count the size's total across its lines.
//   - A line has at most one problem, the first of: GONE, CLOSED (its
//     order-by date passed, school time), SIGN_IN, CHOOSE_CHILD, NOT_FOR_GRADE,
//     SOLD_OUT, then LIMIT_REACHED or LIMITED (whichever allows fewer; the
//     limit per student or family on a tie).
//   - A limited product (certain grades, or a number per student or family)
//     needs a signed-in parent (SIGN_IN for anyone else), and each of its lines
//     a child of theirs (CHOOSE_CHILD), in one of its grades (NOT_FOR_GRADE).
//     The limit counts what the child or family already has
//     (services/shop/limits.js) plus this cart; inside an order's transaction
//     (`lockLimits`) it is counted after the limits' locks.
//   - Each line is taxed on its own (unit price × quantity) at its product's
//     rate and the shop's tax mode (services/payments/tax.js); the totals add
//     up the lines without a problem.
//   - Stock is never shown as a number above 3: "Only 2 left." is said from
//     1 to 3; a larger count that limits the quantity is said as a limit.
//   - At the counter (`counter`, the office selling to someone in front of
//     them): any product that isn't archived and has a price, hidden sizes
//     too; no order-by date, no "signed-in families", no most per order, no
//     grades and no limit per student or family. Only stock limits a line
//     (SOLD_OUT, LIMITED "Only 5 left."), and a line is at most 99 (what an
//     order line holds).

const q = require('../../queries/shopOrders.queries');
const tax = require('../payments/tax');
const imageStore = require('./imageStore');
const limits = require('./limits');
const { isLimited, gradePhrase, gradeWords } = require('./options');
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
  CHOOSE_CHILD: 'Say who this is for.',
});
const onlyLeft = (n) => `Only ${n} left.`;
const upTo = (n) => `You can order up to ${n} of these.`;
const TOO_MANY_SIZES = `An order can have up to ${MAX_SIZES} different items. Remove some and try again.`;
const TOO_MUCH = 'An order can be at most $10,000.00. Remove something and try again.';
const TOO_MANY_OF_ONE = `An order can have up to ${MAX_LINE} of one item.`;
const SIGN_IN_AGAIN = 'Sign in again to say which child this is for.';
const NOT_YOUR_CHILD = "That child isn't linked to your account at this school.";

/**
 * May this viewer order it? "Signed-in families" (the shop's setting or the
 * product's), and a limited product, need a parent of the school.
 */
const mayOrder = (viewer, shopWho, productWho, limited = false) => Boolean(viewer.signedIn)
  || (shopWho !== 'families' && productWho !== 'families' && !limited);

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

const lineKey = (variantId, studentId) => `${variantId}|${studentId || ''}`;

/**
 * The cart's items, checked and merged by size and child (a child is kept
 * only `withStudents`). With `counter`, a line is at most 99 once merged.
 * Answers [{ variantId, quantity, studentId }], in the order first sent.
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
    const k = lineKey(variantId, studentId && studentId.toLowerCase());
    const line = merged.get(k);
    if (line) line.quantity += quantity;
    else merged.set(k, { variantId, quantity, studentId });
  }
  if (merged.size > MAX_SIZES) throw new ShopError(400, TOO_MANY_SIZES);
  const out = [...merged.values()];
  if (counter && out.some((l) => l.quantity > MAX_LINE)) throw new ShopError(400, TOO_MANY_OF_ONE);
  return out;
}

/**
 * The child each item is for: one of the signed-in parent's children at this
 * school, or none. A parent with exactly one child has every line for that
 * child unless it says otherwise. `strict` (placing an order) refuses a
 * child without a parent (401 SIGN_IN_AGAIN) or one that isn't theirs (403);
 * otherwise (a quote) the item keeps the id it named, with no child, and one
 * a parent named that isn't theirs is marked `badChild`.
 */
function resolveChildren(items, { parent = null, children = [], strict = false } = {}) {
  const byId = new Map(children.map((c) => [String(c.studentId).toLowerCase(), c]));
  return items.map((item) => {
    if (item.studentId) {
      if (!parent) {
        if (strict) throw new ShopError(401, SIGN_IN_AGAIN, 'SIGN_IN_AGAIN');
        return { ...item, child: null };
      }
      const child = isUuid(item.studentId) ? byId.get(item.studentId.toLowerCase()) : null;
      if (!child) {
        if (strict) throw new ShopError(403, NOT_YOUR_CHILD);
        return { ...item, child: null, badChild: true };
      }
      return { ...item, child };
    }
    return { ...item, child: children.length === 1 ? children[0] : null };
  });
}

/**
 * Items with their child resolved, merged again by size and child (an item
 * without a child that became the only child's joins that child's line).
 * With `counter`, a line is at most 99.
 */
function mergeByChild(items, { counter = false } = {}) {
  const merged = new Map();
  for (const item of items) {
    const k = lineKey(item.variantId, (item.child?.studentId || item.studentId || '').toLowerCase());
    const line = merged.get(k);
    if (line) line.quantity += item.quantity;
    else merged.set(k, { ...item });
  }
  const out = [...merged.values()];
  if (counter && out.some((l) => l.quantity > MAX_LINE)) throw new ShopError(400, TOO_MANY_OF_ONE);
  return out;
}

/** "Noor" from "Noor Haddad". */
const firstName = (name) => String(name || '').trim().split(/\s+/)[0] || 'This child';

/** Who the line is for, as the quote says it: the child, else the id the cart named (if any). */
const whoOf = (item) => ({
  studentId: item.child?.studentId || item.studentId || null,
  studentName: item.child?.name || null,
});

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
  ...whoOf(item),
  problem: { code: 'GONE', message: PROBLEMS.GONE },
});

/** Not for sale: online, a product not on sale or a hidden size; at the counter, only an archived product. */
const isGone = (row, counter) => !row || (counter ? row.product_status === 'archived' : row.product_status !== 'active' || row.is_hidden);

/** "This is for Grades 1 to 3. Noor is in Grade 5." */
function notForGrade(row, child) {
  const words = gradeWords(child.grade);
  const head = `This is for ${gradePhrase(row.grades)}.`;
  return words ? `${head} ${firstName(child.name)} is in ${words}.` : `${head} The school hasn't set a grade for ${firstName(child.name)}.`;
}

/** The problem a line has on its own, before what other lines and earlier orders take (null for none). */
function ownProblem(item, row, view, {
  viewer, settings, today, counter,
}) {
  if (!counter && row.order_by && row.order_by < today) return { code: 'CLOSED', message: PROBLEMS.CLOSED };
  const grades = row.grades || [];
  const limited = isLimited({ grades, limitQty: row.limit_qty });
  if (!counter && !mayOrder(viewer, settings.who_can_order, row.who_can_order, limited)) return { code: 'SIGN_IN', message: PROBLEMS.SIGN_IN };
  if (!counter && item.badChild) return { code: 'CHOOSE_CHILD', message: PROBLEMS.CHOOSE_CHILD };
  if (!counter && limited && !item.child) return { code: 'CHOOSE_CHILD', message: PROBLEMS.CHOOSE_CHILD };
  if (!counter && grades.length && !grades.includes(String(item.child.grade ?? '').trim().toUpperCase())) {
    return { code: 'NOT_FOR_GRADE', message: notForGrade(row, item.child) };
  }
  if (view.stock === 'out') return { code: 'SOLD_OUT', message: PROBLEMS.SOLD_OUT };
  return null;
}

/** One line on its own: its QuoteLine (problem from ownProblem), and what pricing it further needs. */
function firstPass(item, row, context) {
  if (isGone(row, context.counter)) return { quote: goneLine(item), item };
  const unit = row.price_cents ?? row.product_price_cents;
  if (unit == null) return { quote: goneLine(item), item };
  const view = context.counter ? counterStock(row.stock_qty) : stockView(row.stock_qty, row.max_per_order);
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
    ...whoOf(item),
    problem: ownProblem(item, row, view, context),
  };
  const rate = row.tax_rate_id && row.tax_name ? { name: row.tax_name, rateMilli: row.tax_rate_milli } : null;
  return {
    quote, row, item, view, unitPriceCents: unit, tax: tax.taxLine(amount, rate, context.mode), studentId: item.child?.studentId ?? item.studentId ?? null,
  };
}

/** The products with a number per student or family among lines that can still be ordered: [{ productId, per, childIds }]. */
function limitedProducts(lines) {
  const byProduct = new Map();
  for (const l of lines) {
    if (!l.row || l.quote.problem || l.row.limit_qty == null) continue;
    const entry = byProduct.get(l.row.product_id) || { productId: l.row.product_id, per: l.row.limit_per, childIds: new Set() };
    if (l.item.child) entry.childIds.add(l.item.child.studentId);
    byProduct.set(l.row.product_id, entry);
  }
  return [...byProduct.values()].map((e) => ({ ...e, childIds: [...e.childIds] }));
}

const sumOf = (lines) => lines.reduce((n, l) => n + l.quote.quantity, 0);

/**
 * The problems that depend on the other lines and on earlier orders: stock
 * and the most per order on the size's total (LIMITED), and the limit per
 * student or family (LIMIT_REACHED). `maxQuantity` becomes what this line
 * may hold, given the others.
 */
function secondPass(lines, have, { counter }) {
  const open = lines.filter((l) => l.row && !l.quote.problem);
  for (const l of open) {
    const { row, view, quote } = l;
    const others = open.filter((o) => o !== l);
    const sameSize = sumOf(others.filter((o) => o.row.variant_id === row.variant_id));
    let stockRoom;
    if (counter) stockRoom = row.stock_qty == null ? MAX_LINE : Math.min(MAX_LINE, row.stock_qty - sameSize);
    else stockRoom = view.maxQuantity - sameSize;
    stockRoom = Math.max(0, stockRoom);

    let limit = null;
    if (!counter && row.limit_qty != null) {
      const per = row.limit_per;
      const sameProduct = others.filter((o) => o.row.product_id === row.product_id && (per === 'family' || o.item.child?.studentId === l.item.child.studentId));
      const had = per === 'family'
        ? have.family.get(row.product_id) || 0
        : have.student.get(`${row.product_id}:${l.item.child.studentId}`) || 0;
      limit = {
        per, had, room: Math.max(0, row.limit_qty - had - sumOf(sameProduct)), limitQty: row.limit_qty, firstName: firstName(l.item.child?.name),
      };
    }

    quote.maxQuantity = limit ? Math.min(stockRoom, limit.room) : stockRoom;
    if (limit && quote.quantity > limit.room && limit.room <= stockRoom) {
      quote.problem = limits.reached(limit);
    } else if (quote.quantity > stockRoom) {
      const byStock = counter || (row.stock_qty != null && row.stock_qty < row.max_per_order && row.stock_qty <= LOW_STOCK_MAX);
      quote.problem = { code: 'LIMITED', message: byStock ? onlyLeft(row.stock_qty) : upTo(view.maxQuantity), availableQuantity: stockRoom };
    }
  }
}

/**
 * Prices items (cleanItems, then resolveChildren and mergeByChild) against
 * the school's catalogue. `settings` is the shop's settings row; `viewer`
 * { signedIn }; `family` { parentId, children } for a signed-in parent (the
 * limits count against it); `counter` the counter's rules (see the top of
 * this file); `lockLimits` inside an order's transaction.
 * @returns {{ quote: ShopQuote, lines: Array<{ quote, row?, unitPriceCents?, tax?, studentId? }> }}
 *   `lines` carry what an order copies, one per item; a line with a problem has no row when it is gone
 */
async function priceCart(conn, {
  school, settings, viewer, items, counter = false, family = null, lockLimits = false,
}) {
  const ids = [...new Set(items.map((i) => i.variantId).filter(isUuid))];
  const { rows } = ids.length ? await conn.query(q.selectCartVariants, [school, ids]) : { rows: [] };
  const byId = new Map(rows.map((r) => [r.variant_id, r]));
  const context = {
    viewer, settings, today: torontoDate(), mode: tax.normalizeMode(settings.tax_mode), counter,
  };
  const lines = items.map((item) => firstPass(item, byId.get(item.variantId), context));
  const have = counter
    ? { student: new Map(), family: new Map() }
    : await limits.alreadyHave(conn, {
      school, family, limited: limitedProducts(lines), lock: lockLimits,
    });
  secondPass(lines, have, { counter });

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
  priceCart, cleanItems, resolveChildren, mergeByChild, stockView, counterStock, mayOrder, firstName, PROBLEMS, MAX_SIZES, MAX_LINE,
  MAX_TOTAL_CENTS, LOW_STOCK_MAX, TOO_MANY_SIZES, TOO_MUCH, TOO_MANY_OF_ONE, SIGN_IN_AGAIN, NOT_YOUR_CHILD,
};
