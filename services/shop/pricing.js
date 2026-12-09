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
//   - A bundle (slice 7) is one line priced and taxed as a product, its items
//     under it (`parts`), each with the combination chosen (`choices`, one per
//     item; an item with only one combination needs none). Two lines of the
//     same bundle with different choices are different lines. Its own
//     problems come after NOT_FOR_GRADE: CHOOSE_ITEMS (an item still to
//     choose), then SOLD_OUT and LIMITED naming the item ("Polo shirt · Youth M
//     is sold out.", "Only 2 of Polo shirt · Youth M left.", what is left in
//     the shop, said only from 1 to 3). GONE when the bundle is, or an item is
//     archived or has nothing to choose. Stock counts each combination's
//     total across the cart (the items' counts times the bundles, and the
//     same size bought on its own); a bundle line is also at most what an
//     order line holds of each item (99). The items' own order-by dates,
//     limits, most per order and "who can order" don't apply inside it: only
//     the bundle's. At the counter too (its hidden combinations can't be
//     chosen there either).
//   - Discounts (slice 8, services/shop/discounts.js): on the lines without a
//     problem, a staff price (signed-in staff of the school, `viewer.staff`;
//     at the counter, "Staff price" ticked) or the sibling percent (a
//     signed-in parent's order naming more than one of their children; at
//     the counter, more than one of a found family's), the lower one; then
//     one code (services/shop/discountCodes.js: checked before the lines are
//     priced, under its lock inside an order's transaction, before the limits'
//     locks). A line's `amountCents` is then what is paid for it, its
//     `unitPriceCents` still the ordinary price; `listAmountCents` what it
//     would have cost (null when nothing came off), `discountCents` and
//     `discountLabel` what came off and why. A bundle's line takes them like
//     any product; its parts carry no price. Tax is worked out on what is paid.
//     A code that would bring the total under $0.50 is refused, and a code that
//     can't be used leaves the cart priced without it.
//   - A staff member ordering as themselves (not in the parent view) can't
//     order a product that needs a child (signed-in families only, certain
//     grades, a limit per student or family): FAMILIES, "Switch to your
//     parent view to order this." when they have children at the school,
//     else "This is for families.". A shop open to signed-in families only
//     takes their orders.

const q = require('../../queries/shopOrders.queries');
const tax = require('../payments/tax');
const imageStore = require('./imageStore');
const limits = require('./limits');
const bundles = require('./bundles');
const discounts = require('./discounts');
const discountCodes = require('./discountCodes');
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
  // A staff member ordering as themselves, and a product that needs a child (slice 8).
  SWITCH_TO_PARENT: 'Switch to your parent view to order this.',
  FAMILIES: 'This is for families.',
});
const onlyLeft = (n) => `Only ${n} left.`;
const upTo = (n) => `You can order up to ${n} of these.`;
const TOO_MANY_SIZES = `An order can have up to ${MAX_SIZES} different items. Remove some and try again.`;
const TOO_MUCH = 'An order can be at most $10,000.00. Remove something and try again.';
const TOO_MANY_OF_ONE = `An order can have up to ${MAX_LINE} of one item.`;
const SIGN_IN_AGAIN = 'Sign in again to say which child this is for.';
const NOT_YOUR_CHILD = "That child isn't linked to your account at this school.";

/**
 * Why this viewer can't order it, or null when they can. "Signed-in
 * families" (the shop's setting or the product's), and a limited product,
 * need a parent of the school ('sign_in'). A staff member ordering as
 * themselves (`viewer.staff`, not in the parent view) may order in a shop
 * for signed-in families, but not a product that needs a child: one for
 * signed-in families only, or limited ('families').
 */
function blockOf(viewer, shopWho, productWho, limited = false) {
  if (viewer.signedIn) return null;
  if (viewer.staff) return productWho === 'families' || limited ? 'families' : null;
  return shopWho !== 'families' && productWho !== 'families' && !limited ? null : 'sign_in';
}

/** May this viewer order it (blockOf finds no reason why not)? */
const mayOrder = (viewer, shopWho, productWho, limited = false) => blockOf(viewer, shopWho, productWho, limited) === null;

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

const BAD_CHOICES = "Send a bundle's choices as a list of its items and their sizes.";
const CHOICE_TWICE = 'Choose one size for each item of a bundle.';

/** A bundle's choices, as sent: [{ itemId, variantId }] (lower case), sorted by item; [] for none. */
function cleanChoices(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw) || raw.length > bundles.MAX_ITEMS) throw new ShopError(400, BAD_CHOICES);
  const seen = new Set();
  return raw.map((c) => {
    if (!c || typeof c !== 'object' || Array.isArray(c)) throw new ShopError(400, BAD_CHOICES);
    const itemId = String(c.itemId ?? '').trim().toLowerCase();
    const variantId = String(c.variantId ?? '').trim().toLowerCase();
    if (!itemId || !variantId) throw new ShopError(400, BAD_CHOICES);
    if (seen.has(itemId)) throw new ShopError(400, CHOICE_TWICE);
    seen.add(itemId);
    return { itemId, variantId };
  }).sort((a, b) => (a.itemId < b.itemId ? -1 : a.itemId > b.itemId ? 1 : 0));
}

/** One line per size, child and (for a bundle) choices. */
const lineKey = (variantId, studentId, choices = []) => `${variantId}|${studentId || ''}|${choices.map((c) => `${c.itemId}=${c.variantId}`).join(',')}`;

/**
 * The cart's items, checked and merged by size, child and a bundle's
 * choices (a child is kept only `withStudents`). With `counter`, a line is
 * at most 99 once merged.
 * Answers [{ variantId, quantity, studentId, choices }], in the order first sent.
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
    const choices = cleanChoices(item.choices);
    const k = lineKey(variantId, studentId && studentId.toLowerCase(), choices);
    const line = merged.get(k);
    if (line) line.quantity += quantity;
    else merged.set(k, {
      variantId, quantity, studentId, choices,
    });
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
    const k = lineKey(item.variantId, (item.child?.studentId || item.studentId || '').toLowerCase(), item.choices || []);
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

const goneLine = (item, bundle = false) => ({
  variantId: item.variantId,
  productId: null,
  name: 'This item',
  sizeLabel: null,
  thumbUrl: null,
  unitPriceCents: 0,
  quantity: item.quantity,
  amountCents: 0,
  listAmountCents: null,
  discountCents: 0,
  discountLabel: null,
  maxQuantity: 0,
  ...whoOf(item),
  problem: { code: 'GONE', message: PROBLEMS.GONE },
  kind: bundle ? 'bundle' : 'item',
  ...(bundle ? { parts: [] } : {}),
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
  const block = counter ? null : blockOf(viewer, settings.who_can_order, row.who_can_order, limited);
  if (block === 'sign_in') return { code: 'SIGN_IN', message: PROBLEMS.SIGN_IN };
  if (block === 'families') return { code: 'FAMILIES', message: viewer.canSwitchToParent ? PROBLEMS.SWITCH_TO_PARENT : PROBLEMS.FAMILIES };
  if (!counter && item.badChild) return { code: 'CHOOSE_CHILD', message: PROBLEMS.CHOOSE_CHILD };
  if (!counter && limited && !item.child) return { code: 'CHOOSE_CHILD', message: PROBLEMS.CHOOSE_CHILD };
  if (!counter && grades.length && !grades.includes(String(item.child.grade ?? '').trim().toUpperCase())) {
    return { code: 'NOT_FOR_GRADE', message: notForGrade(row, item.child) };
  }
  if (view.stock === 'out') return { code: 'SOLD_OUT', message: PROBLEMS.SOLD_OUT };
  return null;
}

/** "Polo shirt · Youth M is sold out." */
const partSoldOut = (part) => `${bundles.partName(bundles.partWords(part))} is sold out.`;
/** "Only 2 of Polo shirt · Youth M left." */
const partOnlyLeft = (part) => `Only ${part.row.stock_qty} of ${bundles.partName(bundles.partWords(part))} left.`;

/**
 * A bundle's items on its line: each one's combination (chosen, or the only
 * one), and the first problem among them (CHOOSE_ITEMS, then SOLD_OUT: a
 * combination that can't make one bundle). Answers null when the bundle
 * can't be ordered at all (GONE).
 */
function bundleParts(item, row, context) {
  const resolved = bundles.resolveParts(context.bundleItems.get(row.product_id) || [], item.choices);
  if (resolved.gone) return null;
  const parts = resolved.parts.map((p) => {
    let problem = null;
    if (!p.row) problem = { code: 'CHOOSE_ITEMS', message: bundles.chooseMessage(p.item) };
    else if (p.row.stock_qty != null && p.row.stock_qty < p.perBundle) problem = { code: 'SOLD_OUT', message: partSoldOut(p) };
    return { ...p, problem };
  });
  const first = parts.find((p) => p.problem?.code === 'CHOOSE_ITEMS') || parts.find((p) => p.problem);
  return { parts, problem: first ? first.problem : null };
}

/** A part as the quote says it (QuoteLine.parts[]). */
const partQuote = (part, quantity) => ({
  itemId: part.item.itemId,
  ...bundles.partWords(part),
  quantity: part.perBundle * quantity,
  variantId: part.row ? part.row.variant_id : null,
  problem: part.problem ? part.problem.message : null,
});

/** One line on its own: its QuoteLine (problem from ownProblem), and what pricing it further needs. */
function firstPass(item, row, context) {
  const bundle = bundles.isBundle(row);
  if (isGone(row, context.counter)) return { quote: goneLine(item, bundle), item };
  const unit = row.price_cents ?? row.product_price_cents;
  if (unit == null) return { quote: goneLine(item, bundle), item };
  const inside = bundle ? bundleParts(item, row, context) : null;
  if (bundle && !inside) return { quote: goneLine(item, true), item };
  const view = context.counter ? counterStock(bundle ? null : row.stock_qty) : stockView(bundle ? null : row.stock_qty, row.max_per_order);
  const amount = unit * item.quantity;
  const quote = {
    variantId: row.variant_id,
    productId: row.product_id,
    name: row.product_name,
    sizeLabel: row.has_sizes ? row.label : null,
    thumbUrl: imageStore.publicUrl(row.thumb_path),
    unitPriceCents: unit,
    quantity: item.quantity,
    // What is paid for the line: the ordinary amount, until discounts (applyDiscounts) take something off.
    amountCents: amount,
    listAmountCents: null,
    discountCents: 0,
    discountLabel: null,
    maxQuantity: view.maxQuantity,
    ...whoOf(item),
    problem: ownProblem(item, row, view, context) || (inside ? inside.problem : null),
    kind: bundle ? 'bundle' : 'item',
  };
  const rate = row.tax_rate_id && row.tax_name ? { name: row.tax_name, rateMilli: row.tax_rate_milli } : null;
  const line = {
    quote, row, item, view, unitPriceCents: unit, rate, tax: tax.taxLine(amount, rate, context.mode), studentId: item.child?.studentId ?? item.studentId ?? null,
  };
  if (inside) {
    line.parts = inside.parts;
    quote.parts = inside.parts.map((p) => partQuote(p, item.quantity));
  }
  return line;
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

/** What a line takes of each size's stock: its own size, or (a bundle) each item's combination, its count times the bundles. */
const usesOf = (l) => (l.parts
  ? l.parts.map((p) => ({ variantId: p.row.variant_id, quantity: p.perBundle * l.quote.quantity }))
  : [{ variantId: l.row.variant_id, quantity: l.quote.quantity }]);

/** How many of a size the other lines take, bundles' items included. */
const takenBy = (others, variantId) => others.reduce(
  (n, o) => n + usesOf(o).filter((u) => u.variantId === variantId).reduce((m, u) => m + u.quantity, 0),
  0,
);

/**
 * How many bundles this line may hold, given the others: its most per order
 * (none at the counter), what an order line holds of each item (99), and
 * each item's combination's stock. Answers { room, alone, limiting }:
 * `alone` what it could hold without the other lines (the limit a LIMITED
 * says, as a size's does), `limiting` the part whose stock decides, when
 * stock does.
 */
function bundleRoom(l, others, { counter }) {
  const sameBundle = sumOf(others.filter((o) => o.row.variant_id === l.row.variant_id));
  const perOrder = counter ? MAX_LINE : l.row.max_per_order;
  let room = perOrder - sameBundle;
  let alone = perOrder;
  for (const p of l.parts) {
    const cap = Math.floor(MAX_LINE / p.perBundle);
    room = Math.min(room, cap);
    alone = Math.min(alone, cap);
  }
  let limiting = null;
  for (const p of l.parts) {
    if (p.row.stock_qty == null) continue;
    const fits = Math.floor(Math.max(0, p.row.stock_qty - takenBy(others, p.row.variant_id)) / p.perBundle);
    alone = Math.min(alone, Math.floor(Math.max(0, p.row.stock_qty) / p.perBundle));
    if (fits < room) {
      room = fits;
      limiting = p;
    }
  }
  return { room: Math.max(0, room), alone: Math.max(0, alone), limiting };
}

/**
 * The problems that depend on the other lines and on earlier orders: stock
 * and the most per order on the size's total (LIMITED), and the limit per
 * student or family (LIMIT_REACHED). `maxQuantity` becomes what this line
 * may hold, given the others. A size's stock counts what bundles' items take
 * of it too; its most per order only the size's own lines.
 */
function secondPass(lines, have, { counter }) {
  const open = lines.filter((l) => l.row && !l.quote.problem);
  for (const l of open) {
    const { row, view, quote } = l;
    const others = open.filter((o) => o !== l);
    let stockRoom;
    let limiting = null;
    let alone = null;
    if (l.parts) {
      ({ room: stockRoom, alone, limiting } = bundleRoom(l, others, { counter }));
    } else {
      const sameSize = sumOf(others.filter((o) => !o.parts && o.row.variant_id === row.variant_id));
      const taken = takenBy(others, row.variant_id);
      if (counter) stockRoom = row.stock_qty == null ? MAX_LINE : Math.min(MAX_LINE, row.stock_qty - taken);
      else stockRoom = Math.min(view.maxQuantity - sameSize, row.stock_qty == null ? Infinity : row.stock_qty - taken);
      stockRoom = Math.max(0, stockRoom);
    }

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
    } else if (quote.quantity > stockRoom && l.parts) {
      const byStock = limiting && (counter || limiting.row.stock_qty <= LOW_STOCK_MAX);
      const message = byStock ? partOnlyLeft(limiting) : upTo(alone);
      quote.problem = { code: 'LIMITED', message, availableQuantity: stockRoom };
      if (limiting) quote.parts[l.parts.indexOf(limiting)].problem = message;
    } else if (quote.quantity > stockRoom) {
      const byStock = counter || (row.stock_qty != null && row.stock_qty < row.max_per_order && row.stock_qty <= LOW_STOCK_MAX);
      quote.problem = { code: 'LIMITED', message: byStock ? onlyLeft(row.stock_qty) : upTo(view.maxQuantity), availableQuantity: stockRoom };
    }
  }
}

/** What the lines cost with these amounts paid: their sum and the tax added on top. */
function totalWith(ok, paid, mode) {
  const taxes = ok.map((l, i) => tax.taxLine(paid[i], l.rate, mode));
  return paid.reduce((s, c) => s + c, 0) + tax.addedTaxCents(taxes);
}

/**
 * The discounts on the lines without a problem (slice 8): the staff price or
 * the sibling percent, then the code (`typed`, discountCodes.check's answer).
 * Writes each line's amounts and tax; answers the quote's discount facts.
 */
function applyDiscounts(ok, {
  staffPricing, siblingPercent, siblings, typed, mode,
}) {
  const facts = ok.map((l) => ({
    listCents: l.quote.amountCents,
    quantity: l.quote.quantity,
    staffUnitCents: staffPricing ? discounts.staffUnit(l.row) : null,
    studentId: l.item.child?.studentId || null,
    discountable: l.row.discountable !== false,
    productId: l.row.product_id,
  }));
  const reduced = discounts.reduce(facts, { siblingPercent, siblings });
  let codeCents = reduced.map(() => 0);
  let message = typed ? typed.message : null;
  if (typed && !message) {
    const applied = discounts.applyCode(reduced.map((r, i) => ({ ...facts[i], baseCents: r.baseCents })), typed.row);
    ({ message } = applied);
    if (!message) {
      // An order can't be free: a code that would bring it under $0.50 is refused.
      const total = totalWith(ok, reduced.map((r, i) => r.baseCents - applied.cents[i]), mode);
      if (total < discounts.MIN_ORDER_CENTS) message = discounts.CODE_MESSAGES.free;
      else codeCents = applied.cents;
    }
  }
  const codeText = typed && !message ? typed.row.code : null;
  ok.forEach((l, i) => {
    const r = reduced[i];
    const parts = { staffCents: r.staffCents, siblingCents: r.siblingCents, codeCents: codeCents[i] };
    const off = parts.staffCents + parts.siblingCents + parts.codeCents;
    const paid = r.listCents - off;
    l.reduction = parts;
    l.quote.amountCents = paid;
    l.quote.listAmountCents = off > 0 ? r.listCents : null;
    l.quote.discountCents = off;
    l.quote.discountLabel = discounts.labelOf(parts, { siblingPercent, code: codeText });
    l.tax = tax.taxLine(paid, l.rate, mode);
  });
  const codeOff = codeCents.reduce((s, c) => s + c, 0);
  return {
    listSubtotalCents: reduced.reduce((s, r) => s + r.listCents, 0),
    discounts: discounts.summarize(ok.map((l) => l.reduction), { siblingPercent, code: codeText }),
    code: typed ? {
      code: typed.code, applied: !message, cents: codeOff, message: message || null,
    } : null,
    codeRow: codeText ? typed.row : null,
  };
}

/**
 * Prices items (cleanItems, then resolveChildren and mergeByChild) against
 * the school's catalogue. `settings` is the shop's settings row; `viewer`
 * { signedIn, staff, canSwitchToParent }; `family` { parentId, children } for
 * a signed-in parent (the limits count against it); `counter` the counter's
 * rules (see the top of this file); `lockLimits` inside an order's
 * transaction. Slice 8: `code` as typed (or null), checked against
 * `codeFamily` ({ parentIds, studentIds }: who "once per family" counts, or
 * null), under its lock with `lockCode`; `siblings` the family's children's
 * ids in order (the sibling percent's family; [] for none).
 * @returns {{ quote: ShopQuote, lines: Array<{ quote, row?, unitPriceCents?, tax?, studentId?, parts? }>, codeRow }}
 *   `lines` carry what an order copies, one per item; a line with a problem has no row when it is gone;
 *   a bundle's line its `parts` [{ item, row, perBundle }] (each item's combination); `codeRow` the code applied, or null
 */
async function priceCart(conn, {
  school, settings, viewer, items, counter = false, family = null, lockLimits = false,
  code = null, codeFamily = null, siblings = [], lockCode = false,
}) {
  // The code first: inside an order its lock comes before the limits' locks and any row.
  const typed = await discountCodes.check(conn, {
    school, code, family: codeFamily, lock: lockCode,
  });
  const ids = [...new Set(items.map((i) => i.variantId).filter(isUuid))];
  const { rows } = ids.length ? await conn.query(q.selectCartVariants, [school, ids]) : { rows: [] };
  const byId = new Map(rows.map((r) => [r.variant_id, r]));
  const bundleIds = [...new Set(rows.filter(bundles.isBundle).map((r) => r.product_id))];
  const context = {
    viewer, settings, today: torontoDate(), mode: tax.normalizeMode(settings.tax_mode), counter,
    bundleItems: await bundles.loadItems(conn, school, bundleIds),
  };
  const lines = items.map((item) => firstPass(item, byId.get(item.variantId), context));
  const have = counter
    ? { student: new Map(), family: new Map() }
    : await limits.alreadyHave(conn, {
      school, family, limited: limitedProducts(lines), lock: lockLimits,
    });
  secondPass(lines, have, { counter });

  const ok = lines.filter((l) => !l.quote.problem);
  const off = applyDiscounts(ok, {
    staffPricing: Boolean(viewer.staff),
    siblingPercent: settings.sibling_percent ?? null,
    siblings: siblings || [],
    typed,
    mode: context.mode,
  });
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
      // Slice 8: before the reductions, what came off (one entry per reason, largest first), and the code.
      listSubtotalCents: off.listSubtotalCents,
      discountCents: off.listSubtotalCents - subtotalCents,
      discounts: off.discounts,
      code: off.code,
    },
    lines,
    codeRow: off.codeRow,
  };
}

module.exports = {
  priceCart, cleanItems, cleanChoices, resolveChildren, mergeByChild, stockView, counterStock, mayOrder, blockOf, firstName, PROBLEMS, MAX_SIZES, MAX_LINE,
  MAX_TOTAL_CENTS, LOW_STOCK_MAX, TOO_MANY_SIZES, TOO_MUCH, TOO_MANY_OF_ONE, SIGN_IN_AGAIN, NOT_YOUR_CHILD, BAD_CHOICES, CHOICE_TWICE,
};
