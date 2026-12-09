// services/shop/discountCodes.js
//
// Discount codes (slice 8): the office's Discount codes screen
// (/api/shop/discounts, `shop` permission), and a code checked for a cart
// (pricing.js calls `check` before it prices the lines, and finishes the
// checks that need them with discounts.applyCode).
//
// Rules this module keeps:
//   - A code is 3 to 20 of A-Z, 0-9 and hyphens, stored in capitals, one of
//     each per school (409 CODE_EXISTS). It gives a percent (1 to 100) or an
//     amount (from $0.50) off, on everything that can be discounted or only on
//     chosen products, with optional first and last days (school time), a
//     smallest order, a total number of uses and "once per family".
//   - Its uses are its orders, in the server's Stripe mode, that aren't
//     cancelled (an unpaid card order counts while it waits; cancelling,
//     whatever the reason, gives the use back with no write here).
//   - A code a family types is checked in the quote, and again inside the
//     order's transaction after the code's advisory lock (taken before the
//     limits' locks and any row), so two orders can't both take its last use.
//     The office's changes to a code take the same lock.
//   - "Once per family" needs a family: a signed-in parent (their own orders,
//     and any line for one of their children), a staff member ordering as
//     themselves (their own orders), or at the counter the students the order
//     names (and the parents linked to them). Anyone else is told to sign in.
//   - A code used on an order (except a card order cancelled unpaid) can only
//     be turned off, never deleted (409 USED); deleting one keeps its text on
//     the orders that used it.

const db = require('../../config/database');
const q = require('../../queries/shopDiscounts.queries');
const { formatCents } = require('../payments/paymentField');
const { livemodeOf } = require('./limits');
const {
  CODE_MESSAGES, isCodeShape, cleanCode,
} = require('./discounts');
const {
  ShopError, inTransaction, optionalText, has, isUuid, torontoDate,
} = require('./common');

const MAX_PRODUCTS = 100;
const MAX_NOTE = 500;
const MAX_AMOUNT = 1000000;
const MAX_USES = 100000;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const NOT_FOUND = "That code wasn't found.";

const MESSAGES = Object.freeze({
  code: 'Make the code 3 to 20 letters, numbers or hyphens.',
  kind: 'Choose a percent off or an amount off.',
  percent: 'Choose a percent from 1 to 100.',
  amount: 'Enter an amount from $0.50 to $10,000.00.',
  products: "One of those products isn't in your shop. Reload the page and try again.",
  productList: 'Send the products as a list.',
  tooManyProducts: `Choose up to ${MAX_PRODUCTS} products.`,
  startsOn: 'Enter the first day as a date.',
  endsOn: 'Enter the last day as a date.',
  dates: 'The last day is before the first day.',
  minSubtotal: 'Enter a smallest order from $0.01 to $10,000.00.',
  maxUses: 'Choose how many times it can be used, from 1 to 100,000.',
  oncePerFamily: 'Say whether each family can use it once.',
  active: 'Say whether the code is on.',
  note: `Keep the note to ${MAX_NOTE} characters.`,
  exists: (code) => `You already have a code called ${code}.`,
  used: 'This code has been used, so it can only be turned off.',
});

const lockKey = (school, codeId) => `shop-code:${school}:${codeId}`;

// ─── A code for a cart ───────────────────────────────────────────────

/**
 * A family's code, checked for everything that doesn't need the cart's
 * lines: found, on, started, not ended, not used up, and once per family.
 * `family` is { parentIds, studentIds } (null: no family to count against);
 * with `lock` (inside an order's transaction) the code's lock is taken and
 * the code read again under it. Answers null for no code, else
 * { code (as typed, in capitals), row (null when not found), message }.
 */
async function check(conn, {
  school, code: typed, family = null, lock = false, today = torontoDate(),
}) {
  const code = cleanCode(typed);
  if (!code) return null;
  const refuse = (message, row = null) => ({ code, row, message });
  if (!isCodeShape(code)) return refuse(CODE_MESSAGES.notFound);
  let { rows: [row] } = await conn.query(q.selectCodeByText, [school, code]);
  if (!row) return refuse(CODE_MESSAGES.notFound);
  if (lock) {
    await conn.query(q.lockCodeKey, [lockKey(school, row.code_id)]);
    ({ rows: [row] } = await conn.query(q.selectCodeById, [school, row.code_id]));
    if (!row || row.code !== code) return refuse(CODE_MESSAGES.notFound);
  }
  if (!row.active) return refuse(CODE_MESSAGES.off, row);
  if (row.starts_on && today < row.starts_on) return refuse(CODE_MESSAGES.notStarted(row.starts_on), row);
  if (row.ends_on && today > row.ends_on) return refuse(CODE_MESSAGES.ended(row.ends_on), row);
  const livemode = livemodeOf();
  if (row.max_uses != null) {
    const { rows: [{ n }] } = await conn.query(q.countUses, [school, row.code_id, livemode]);
    if (n >= row.max_uses) return refuse(CODE_MESSAGES.usedUp, row);
  }
  if (row.once_per_family) {
    const parentIds = (family?.parentIds || []).filter(Boolean);
    const studentIds = (family?.studentIds || []).filter(Boolean);
    if (parentIds.length === 0 && studentIds.length === 0) return refuse(CODE_MESSAGES.signIn, row);
    const { rows: [{ used }] } = await conn.query(q.familyUsed, [school, row.code_id, livemode, parentIds, studentIds]);
    if (used) return refuse(CODE_MESSAGES.familyUsed, row);
  }
  return { code, row, message: null };
}

/**
 * The family a counter order names (slice 8): of the school's students on its
 * lines (`students`: [{ studentId, name }]), the children of the one parent
 * (an account, or an email on the links) linked to the most of them, in the
 * family's order (by name); and, for "once per family", every named student
 * and the parent accounts linked to them.
 * @returns {{ siblings: string[], family: { parentIds, studentIds } | null }}
 */
async function counterFamily(students) {
  const ids = [...new Set(students.map((s) => s.studentId))];
  if (ids.length === 0) return { siblings: [], family: null };
  const { rows } = await db.query(q.selectFamilyLinks, [ids]);
  const byParent = new Map();
  for (const r of rows) {
    if (!byParent.has(r.parent_key)) byParent.set(r.parent_key, new Set());
    byParent.get(r.parent_key).add(r.student_id);
  }
  let best = [];
  for (const key of [...byParent.keys()].sort()) {
    const kids = [...byParent.get(key)];
    if (kids.length > best.length) best = kids;
  }
  const nameOf = new Map(students.map((s) => [s.studentId, s.name || '']));
  const siblings = best.length >= 2
    ? best.sort((a, b) => nameOf.get(a).localeCompare(nameOf.get(b), 'en', { sensitivity: 'base' }) || (a < b ? -1 : 1))
    : [];
  return {
    siblings,
    family: { parentIds: [...new Set(rows.map((r) => r.parent_id).filter(Boolean))], studentIds: ids },
  };
}

// ─── The office's codes ──────────────────────────────────────────────

/** 'on', 'off', 'not_started', 'ended' or 'used_up', today (school time). */
function stateOf(row, uses, today = torontoDate()) {
  if (!row.active) return 'off';
  if (row.ends_on && today > row.ends_on) return 'ended';
  if (row.starts_on && today < row.starts_on) return 'not_started';
  if (row.max_uses != null && uses >= row.max_uses) return 'used_up';
  return 'on';
}

/** "10% off everything", "$5.00 off 2 products, on orders of $50.00 or more", "15% off Polo shirt". */
function summaryOf(row, products) {
  const what = row.kind === 'percent' ? `${row.percent}% off` : `${formatCents(row.amount_cents)} off`;
  let where = 'everything';
  if ((row.product_ids || []).length) where = products.length === 1 ? products[0].name : `${products.length} products`;
  const min = row.min_subtotal_cents != null ? `, on orders of ${formatCents(row.min_subtotal_cents)} or more` : '';
  return `${what} ${where}${min}`;
}

/** The products a code names that are still the school's: Map codeId → [{ productId, name }]. */
async function productsOf(conn, school, rows) {
  const ids = [...new Set(rows.flatMap((r) => r.product_ids || []))];
  const { rows: found } = ids.length ? await conn.query(q.selectProductNames, [school, ids]) : { rows: [] };
  const out = new Map();
  for (const r of rows) {
    const mine = new Set(r.product_ids || []);
    out.set(r.code_id, found.filter((p) => mine.has(p.product_id)).map((p) => ({ productId: p.product_id, name: p.name })));
  }
  return out;
}

/** DiscountCode. */
function toCode(row, products, today = torontoDate()) {
  const uses = row.uses ?? 0;
  return {
    codeId: row.code_id,
    code: row.code,
    kind: row.kind,
    percent: row.kind === 'percent' ? row.percent : null,
    amountCents: row.kind === 'amount' ? row.amount_cents : null,
    productIds: products.map((p) => p.productId),
    startsOn: row.starts_on || null,
    endsOn: row.ends_on || null,
    minSubtotalCents: row.min_subtotal_cents ?? null,
    maxUses: row.max_uses ?? null,
    oncePerFamily: Boolean(row.once_per_family),
    active: Boolean(row.active),
    note: row.note || null,
    uses,
    state: stateOf(row, uses, today),
    summary: summaryOf(row, products),
    products,
    // Never used on an order (a card order cancelled unpaid aside): only then can it be deleted.
    canDelete: !row.ever_used,
    createdAt: row.created_at,
  };
}

async function shape(conn, school, rows) {
  const products = await productsOf(conn, school, rows);
  const today = torontoDate();
  return rows.map((r) => toCode(r, products.get(r.code_id) || [], today));
}

/** GET /api/shop/discounts: { codes }, newest first. */
async function list(school) {
  const { rows } = await db.query(q.selectCodes, [school, livemodeOf()]);
  return { codes: await shape(db, school, rows) };
}

async function getCode(school, codeId, conn = db) {
  if (!isUuid(codeId)) throw new ShopError(404, NOT_FOUND);
  const { rows } = await conn.query(q.selectCode, [school, livemodeOf(), codeId]);
  if (rows.length === 0) throw new ShopError(404, NOT_FOUND);
  return (await shape(conn, school, rows))[0];
}

// ─── What the office typed ───────────────────────────────────────────

const intOrNull = (value, { min, max }, message) => {
  if (value == null || value === '') return null;
  if (!Number.isInteger(value) || value < min || value > max) throw new ShopError(400, message);
  return value;
};

function dayOrNull(value, message) {
  if (value == null || value === '') return null;
  const day = String(value);
  const ok = DATE_RE.test(day) && new Date(`${day}T12:00:00Z`).toISOString().slice(0, 10) === day;
  if (!ok) throw new ShopError(400, message);
  return day;
}

const yesNo = (value, message) => {
  if (typeof value !== 'boolean') throw new ShopError(400, message);
  return value;
};

/** The fields that were sent, checked, as columns (the products are checked against the school in `withProducts`). */
function normalize(body = {}) {
  const out = {};
  if (has(body, 'code')) {
    const code = cleanCode(body.code);
    if (!isCodeShape(code)) throw new ShopError(400, MESSAGES.code);
    out.code = code;
  }
  if (has(body, 'kind')) {
    if (!['percent', 'amount'].includes(body.kind)) throw new ShopError(400, MESSAGES.kind);
    out.kind = body.kind;
  }
  if (has(body, 'percent')) out.percent = intOrNull(body.percent, { min: 1, max: 100 }, MESSAGES.percent);
  if (has(body, 'amountCents')) out.amount_cents = intOrNull(body.amountCents, { min: 50, max: MAX_AMOUNT }, MESSAGES.amount);
  if (has(body, 'productIds')) {
    if (body.productIds !== null && !Array.isArray(body.productIds)) throw new ShopError(400, MESSAGES.productList);
    const ids = (body.productIds || []).map((id) => String(id).trim().toLowerCase());
    if (ids.length > MAX_PRODUCTS) throw new ShopError(400, MESSAGES.tooManyProducts);
    if (ids.some((id) => !isUuid(id))) throw new ShopError(400, MESSAGES.products);
    out.product_ids = [...new Set(ids)];
  }
  if (has(body, 'startsOn')) out.starts_on = dayOrNull(body.startsOn, MESSAGES.startsOn);
  if (has(body, 'endsOn')) out.ends_on = dayOrNull(body.endsOn, MESSAGES.endsOn);
  if (has(body, 'minSubtotalCents')) out.min_subtotal_cents = intOrNull(body.minSubtotalCents, { min: 1, max: MAX_AMOUNT }, MESSAGES.minSubtotal);
  if (has(body, 'maxUses')) out.max_uses = intOrNull(body.maxUses, { min: 1, max: MAX_USES }, MESSAGES.maxUses);
  if (has(body, 'oncePerFamily')) out.once_per_family = yesNo(body.oncePerFamily, MESSAGES.oncePerFamily);
  if (has(body, 'active')) out.active = yesNo(body.active, MESSAGES.active);
  if (has(body, 'note')) out.note = optionalText(body.note, MAX_NOTE, MESSAGES.note);
  return out;
}

/** The whole code once the changes are on it: the kind's own value set (the other cleared), the days in order. */
function complete(next) {
  if (!next.code) throw new ShopError(400, MESSAGES.code);
  if (!['percent', 'amount'].includes(next.kind)) throw new ShopError(400, MESSAGES.kind);
  const out = { ...next };
  if (out.kind === 'percent') {
    if (out.percent == null) throw new ShopError(400, MESSAGES.percent);
    out.amount_cents = null;
  } else {
    if (out.amount_cents == null) throw new ShopError(400, MESSAGES.amount);
    out.percent = null;
  }
  if (out.starts_on && out.ends_on && out.ends_on < out.starts_on) throw new ShopError(400, MESSAGES.dates);
  return out;
}

/** Every product id is one of the school's (any status). */
async function checkProducts(tx, school, ids) {
  if (!ids || ids.length === 0) return;
  const { rows } = await tx.query(q.selectProductNames, [school, ids]);
  if (rows.length !== ids.length) throw new ShopError(400, MESSAGES.products);
}

async function refuseSameCode(tx, school, code, codeId = null) {
  const { rows } = await tx.query(q.selectSameCode, [school, code, codeId]);
  if (rows.length) throw new ShopError(409, MESSAGES.exists(code), 'CODE_EXISTS');
}

/** A unique-index refusal (two saves at once) reads as the code existing. */
async function sameCodeRaced(work, code) {
  try {
    return await work();
  } catch (error) {
    if (error?.code === '23505') throw new ShopError(409, MESSAGES.exists(code()), 'CODE_EXISTS');
    throw error;
  }
}

const DEFAULTS = Object.freeze({
  percent: null,
  amount_cents: null,
  product_ids: [],
  starts_on: null,
  ends_on: null,
  min_subtotal_cents: null,
  max_uses: null,
  once_per_family: false,
  active: true,
  note: null,
});

const columns = (c) => [
  c.code, c.kind, c.percent, c.amount_cents, c.product_ids, c.starts_on, c.ends_on, c.min_subtotal_cents, c.max_uses, c.once_per_family, c.active, c.note,
];

/** POST /api/shop/discounts: 201 DiscountCode. */
async function create({ school, body = {}, user }) {
  const next = complete({ ...DEFAULTS, ...normalize(body) });
  const codeId = await sameCodeRaced(() => inTransaction(async (tx) => {
    await refuseSameCode(tx, school, next.code);
    await checkProducts(tx, school, next.product_ids);
    const { rows: [row] } = await tx.query(q.insertCode, [school, ...columns(next), user?.userId || null]);
    return row.code_id;
  }), () => next.code);
  return getCode(school, codeId);
}

/** The code's row, locked (its advisory lock first: the one an order takes). 404 when it isn't the school's. */
async function lock(tx, school, codeId) {
  if (!isUuid(codeId)) throw new ShopError(404, NOT_FOUND);
  await tx.query(q.lockCodeKey, [lockKey(school, codeId.toLowerCase())]);
  const { rows: [row] } = await tx.query(q.lockCode, [school, codeId]);
  if (!row) throw new ShopError(404, NOT_FOUND);
  return row;
}

/** PATCH /api/shop/discounts/:id: any of the input's fields. */
async function update({ school, codeId, body = {} }) {
  const changes = normalize(body);
  let next;
  await sameCodeRaced(() => inTransaction(async (tx) => {
    const row = await lock(tx, school, codeId);
    next = complete({ ...row, ...changes });
    if (next.code !== row.code) await refuseSameCode(tx, school, next.code, row.code_id);
    if (has(changes, 'product_ids')) await checkProducts(tx, school, next.product_ids);
    await tx.query(q.updateCode, [school, row.code_id, ...columns(next)]);
  }), () => next?.code || '');
  return getCode(school, codeId);
}

/** DELETE /api/shop/discounts/:id: { deleted: true }; 409 USED once an order used it. */
async function remove({ school, codeId }) {
  await inTransaction(async (tx) => {
    const row = await lock(tx, school, codeId);
    if (row.ever_used) throw new ShopError(409, MESSAGES.used, 'USED');
    await tx.query(q.deleteCode, [school, row.code_id]);
  });
  return { deleted: true };
}

/** GET /api/shop/discounts/:id/orders: the orders the office sees that used it, newest first. */
async function orders(school, codeId) {
  await getCode(school, codeId);
  const { rows } = await db.query(q.selectCodeOrders, [school, livemodeOf(), codeId]);
  return {
    orders: rows.map((r) => ({
      orderId: r.order_id,
      orderNumber: r.order_number,
      placedAt: r.created_at,
      buyerName: r.buyer_name,
      discountCents: r.discount_cents,
      status: r.status,
    })),
  };
}

module.exports = {
  check, counterFamily, list, getCode, create, update, remove, orders, stateOf, summaryOf, toCode, normalize, complete, lockKey, MESSAGES, NOT_FOUND,
};
