// services/shop/discounts.js
//
// Discounts (slice 8), pure: what comes off each line of a cart before tax.
// Pricing (services/shop/pricing.js) calls these with the lines it priced;
// the codes themselves (the office's list, and a code checked against the
// database under its lock) are services/shop/discountCodes.js.
//
// Rules this module keeps:
//   - A staff price is a combination's own, else its product's, else none,
//     and only when it is lower than the ordinary price it replaces. Signed-in
//     staff of the school pay it (and the counter, when "Staff price" is
//     ticked).
//   - The sibling percent (1 to 90, the school's): on an order naming more
//     than one child of one family, the child whose items come to the most
//     (after any staff price) pays full price, and every other child's lines
//     of products that can be discounted get the percent off. A tie goes to
//     the child listed first in the family. Lines for no child get nothing.
//   - One reduction per line before a code: a line that could have both a
//     staff price and the sibling percent gets the lower price (the staff
//     price on a tie).
//   - A code comes after: a percent off each line it applies to (products
//     that can be discounted, and only its chosen ones when it has some); an
//     amount spread across those lines in proportion, to the cent, the
//     remainder on the largest line (then the next), never below zero.
//   - A code's smallest order is counted on the lines that can be discounted,
//     after the reductions above.
//   - Every amount is integer cents; a percent off is rounded to the cent
//     (half up), line by line.

const { formatCents } = require('../payments/paymentField');

const CODE_RE = /^[A-Z0-9-]{3,20}$/;
const STAFF_LABEL = 'Staff price';
/** An order can't be free (Stripe's smallest card payment). */
const MIN_ORDER_CENTS = 50;
const SIBLING_MIN = 1;
const SIBLING_MAX = 90;

/** "December 15", from 'YYYY-MM-DD'. */
const dayWords = (day) => new Date(`${day}T12:00:00Z`).toLocaleDateString('en-CA', { timeZone: 'UTC', month: 'long', day: 'numeric' });

/** Why a code can't be used, in the family's words (ShopQuote.code.message). */
const CODE_MESSAGES = Object.freeze({
  notFound: "We couldn't find that code.",
  off: 'That code is no longer in use.',
  notStarted: (day) => `That code starts on ${dayWords(day)}.`,
  ended: (day) => `That code ended on ${dayWords(day)}.`,
  usedUp: 'That code has been used up.',
  familyUsed: 'Your family has already used that code.',
  signIn: 'Sign in to use that code.',
  minimum: (cents) => `That code needs an order of ${formatCents(cents)} or more.`,
  nothing: "That code doesn't apply to anything in your cart.",
  free: 'This code would make the order free. Ask the office.',
});

/** "Sibling 10%" */
const siblingLabel = (percent) => `Sibling ${percent}%`;

/** A code as the family typed it: trimmed, in capitals; null for none. Its shape is checked by isCodeShape. */
function cleanCode(raw) {
  if (raw == null) return null;
  const text = String(raw).trim().toUpperCase();
  return text ? text.slice(0, 40) : null;
}

const isCodeShape = (code) => typeof code === 'string' && CODE_RE.test(code);

/**
 * The staff price of a cart variant row (CART_VARIANT_SELECT, or anything
 * with its four fields): its own, else its product's, when lower than its
 * ordinary price; else null.
 */
function staffUnit(row) {
  if (!row) return null;
  const own = row.staff_price_cents ?? row.product_staff_price_cents ?? null;
  const unit = row.price_cents ?? row.product_price_cents ?? null;
  return own != null && unit != null && own < unit ? own : null;
}

/** `percent` of `cents`, rounded to the cent (half up), never more than `cents`. */
const percentOf = (cents, percent) => Math.min(cents, Math.round((cents * percent) / 100));

/**
 * `amount` spread across `bases` (each line's amount) in proportion: each
 * line its share rounded down, then the cents left over on the largest line
 * (then the next largest, on a tie the first), never more than a line's
 * own amount. Answers the cents per line, summing to min(amount, the total).
 */
function spread(amount, bases) {
  const total = bases.reduce((s, b) => s + b, 0);
  if (total <= 0 || amount <= 0) return bases.map(() => 0);
  const take = Math.min(amount, total);
  const shares = bases.map((b) => Math.floor((take * b) / total));
  let left = take - shares.reduce((s, c) => s + c, 0);
  const order = bases.map((b, i) => i).sort((a, b) => bases[b] - bases[a] || a - b);
  for (const i of order) {
    if (left <= 0) break;
    const room = bases[i] - shares[i];
    const more = Math.min(room, left);
    shares[i] += more;
    left -= more;
  }
  return shares;
}

/**
 * Which child pays full price: of the family's children (`siblings`, in the
 * family's order) named on at least one line, the one whose lines come to
 * the most (`baseOf`); a tie goes to the first. Null unless two or more are
 * named.
 */
function fullPriceChild(lines, siblings, baseOf) {
  const named = siblings.filter((id) => lines.some((l) => l.studentId === id));
  if (named.length < 2) return { full: null, named: [] };
  let full = null;
  let most = -1;
  for (const id of named) {
    const total = lines.filter((l) => l.studentId === id).reduce((s, l) => s + baseOf(l), 0);
    if (total > most) {
      most = total;
      full = id;
    }
  }
  return { full, named };
}

/**
 * The reductions before a code. `lines` are
 * [{ listCents, quantity, staffUnitCents, studentId, discountable }]
 * (staffUnitCents null when no staff price applies); `siblingPercent` the
 * school's (null: off); `siblings` the family's children's ids in order.
 * Answers, per line, { listCents, baseCents (after the reduction),
 * staffCents, siblingCents }.
 */
function reduce(lines, { siblingPercent = null, siblings = [] } = {}) {
  const staffAmount = (l) => (l.staffUnitCents != null ? l.staffUnitCents * l.quantity : null);
  const before = (l) => staffAmount(l) ?? l.listCents;
  const { full, named } = siblingPercent ? fullPriceChild(lines, siblings || [], before) : { full: null, named: [] };
  return lines.map((l) => {
    const staff = staffAmount(l);
    const sibling = full && l.studentId && l.studentId !== full && named.includes(l.studentId) && l.discountable
      ? l.listCents - percentOf(l.listCents, siblingPercent)
      : null;
    if (sibling != null && (staff == null || sibling < staff)) {
      return {
        listCents: l.listCents, baseCents: sibling, staffCents: 0, siblingCents: l.listCents - sibling,
      };
    }
    if (staff != null) {
      return {
        listCents: l.listCents, baseCents: staff, staffCents: l.listCents - staff, siblingCents: 0,
      };
    }
    return {
      listCents: l.listCents, baseCents: l.listCents, staffCents: 0, siblingCents: 0,
    };
  });
}

/**
 * A code on the reduced lines. `lines` are [{ baseCents, discountable,
 * productId }]; `code` a shop_discount_codes row (kind, percent,
 * amount_cents, product_ids, min_subtotal_cents). Answers
 * { cents: per line, message } (message null when it applies; then the
 * cents are what comes off each line).
 */
function applyCode(lines, code) {
  const zero = lines.map(() => 0);
  const chosen = (code.product_ids || []).map((id) => String(id).toLowerCase());
  const applies = (l) => l.discountable && (chosen.length === 0 || chosen.includes(String(l.productId).toLowerCase()));
  const eligible = lines.map((l, i) => (applies(l) && l.baseCents > 0 ? i : -1)).filter((i) => i >= 0);
  if (eligible.length === 0) return { cents: zero, message: CODE_MESSAGES.nothing };
  const counted = lines.filter((l) => l.discountable).reduce((s, l) => s + l.baseCents, 0);
  if (code.min_subtotal_cents != null && counted < code.min_subtotal_cents) {
    return { cents: zero, message: CODE_MESSAGES.minimum(code.min_subtotal_cents) };
  }
  const cents = [...zero];
  if (code.kind === 'percent') {
    for (const i of eligible) cents[i] = percentOf(lines[i].baseCents, code.percent);
  } else {
    const shares = spread(code.amount_cents, eligible.map((i) => lines[i].baseCents));
    eligible.forEach((i, k) => { cents[i] = shares[k]; });
  }
  return { cents, message: null };
}

/** A line's reason: "Staff price", "Sibling 10%", "WELCOME10", or two joined with " + "; null when nothing came off. */
function labelOf({ staffCents = 0, siblingCents = 0, codeCents = 0 }, { siblingPercent = null, code = null } = {}) {
  const parts = [];
  if (staffCents > 0) parts.push(STAFF_LABEL);
  if (siblingCents > 0) parts.push(siblingLabel(siblingPercent));
  if (codeCents > 0 && code) parts.push(code);
  return parts.length ? parts.join(' + ') : null;
}

/** The totals' "Discounts": one entry per reason, largest first (staff, sibling, code on a tie); none for nothing. */
function summarize(lines, { siblingPercent = null, code = null } = {}) {
  const sum = (key) => lines.reduce((s, l) => s + (l[key] || 0), 0);
  return [
    { label: STAFF_LABEL, cents: sum('staffCents') },
    { label: siblingPercent ? siblingLabel(siblingPercent) : null, cents: sum('siblingCents') },
    { label: code, cents: sum('codeCents') },
  ]
    .map((d, i) => ({ ...d, i }))
    .filter((d) => d.cents > 0 && d.label)
    .sort((a, b) => b.cents - a.cents || a.i - b.i)
    .map(({ label, cents }) => ({ label, cents }));
}

module.exports = {
  CODE_RE,
  CODE_MESSAGES,
  STAFF_LABEL,
  MIN_ORDER_CENTS,
  SIBLING_MIN,
  SIBLING_MAX,
  dayWords,
  siblingLabel,
  cleanCode,
  isCodeShape,
  staffUnit,
  percentOf,
  spread,
  fullPriceChild,
  reduce,
  applyCode,
  labelOf,
  summarize,
};
