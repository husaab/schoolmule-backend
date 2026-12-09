// services/shop/orderView.js
//
// A shop order on the family's link (/pay/<token>): PublicOrder, added to
// the ledger's PublicPayment for an order's charge (decorate), and the
// whole PublicPayment built from the order's own copy once an order was
// cancelled unpaid and its charge deleted (cancelledView). An order
// cancelled by a full refund keeps its charge, so its page is the ledger's
// as usual.
//
// A bundle (slice 7) is one entry of the order's items, with its price, and
// its items under it (`parts`: each item's name, size, how many, how many
// handed over, photo); the charge's lines carry the bundle only.
//
// Discounts (slice 8): each item's amountCents is what is paid for it (its
// unitPriceCents the ordinary price), with listAmountCents (null: nothing
// came off), discountCents and discountLabel; the order's discountCents is
// everything that came off and `discounts` per reason (its `placed` history
// entry's). The charge's lines carry the amounts paid.

const db = require('../../config/database');
const q = require('../../queries/shopOrders.queries');
const shopQueries = require('../../queries/shop.queries');
const tax = require('../payments/tax');
const imageStore = require('./imageStore');
const { DEFAULTS, displayNameOf, shopPathOf } = require('./settings');
const { discountsOf, isStaffOrder } = require('./officeView');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isToken = (value) => UUID_RE.test(String(value || ''));

/** "Falcons Shop order #1001": a shop order's charge, Stripe's page and the emails. */
const orderTitle = (shopName, orderNumber) => `${shopName} order #${orderNumber}`.slice(0, 200);

/** The one child every line is for, when there is exactly one. */
function oneChild(lines) {
  const names = [...new Set(lines.map((l) => l.student_name).filter(Boolean))];
  return names.length === 1 && lines.every((l) => l.student_name) ? names[0] : null;
}

/** The children the lines are for, in the order they first appear. */
const childrenNamed = (lines) => [...new Set(lines.map((l) => l.student_name).filter(Boolean))];

/** "Polo shirt, navy · Youth M" (the size only when the product has sizes). */
const lineLabel = (line) => (line.variant_label ? `${line.product_name} · ${line.variant_label}` : line.product_name);

/** The shop's name, link and pickup note for an order. */
async function shopFacts(order, { schoolName, schoolSlug }, conn = db) {
  const { rows: [row] } = await conn.query(shopQueries.selectSettings, [order.school]);
  const settings = row || DEFAULTS;
  return {
    shopName: displayNameOf(settings, schoolName),
    shopPath: shopPathOf(schoolSlug),
    pickupNote: settings.pickup_note || null,
  };
}

/** A bundle's items, from its `part` lines: Map bundle lineId → parts (selectOrderLines rows). */
function partsByBundle(lines) {
  const bundleIds = new Set(lines.filter((l) => l.kind === 'bundle').map((l) => l.line_id));
  const parts = new Map();
  for (const l of lines) {
    if (l.kind !== 'part' || !bundleIds.has(l.parent_line_id)) continue;
    if (!parts.has(l.parent_line_id)) parts.set(l.parent_line_id, []);
    parts.get(l.parent_line_id).push(l);
  }
  return parts;
}

/** The lines the family is charged for: items and bundles (a bundle's items are inside it). */
function chargedLines(lines) {
  const parts = partsByBundle(lines);
  return { top: lines.filter((l) => l.kind !== 'part' || !parts.has(l.parent_line_id)), parts };
}

/** One entry of PublicOrder.items: a line, and a bundle's items under it. */
function toPublicItem(l, parts) {
  const item = {
    name: l.product_name,
    sizeLabel: l.variant_label || null,
    quantity: l.quantity,
    unitPriceCents: l.unit_price_cents,
    amountCents: l.amount_cents,
    thumbUrl: imageStore.publicUrl(l.image_path),
    studentName: l.student_name || null,
    handedOver: l.handed_over_qty || 0,
    kind: l.kind === 'bundle' ? 'bundle' : 'item',
    // Slice 8: what it would have cost (null: nothing came off), what came off and why.
    listAmountCents: l.list_amount_cents ?? null,
    discountCents: l.discount_cents || 0,
    discountLabel: l.discount_label || null,
  };
  if (l.kind === 'bundle') {
    item.parts = (parts.get(l.line_id) || []).map((p) => ({
      name: p.product_name,
      sizeLabel: p.variant_label || null,
      quantity: p.quantity,
      handedOver: p.handed_over_qty || 0,
      thumbUrl: imageStore.publicUrl(p.image_path),
    }));
  }
  return item;
}

/** Why a cancelled order was cancelled, as the family's page names it. */
const CANCEL_REASONS = new Set(['unpaid', 'hold_expired', 'office', 'refunded']);

/** Did the signed-in parent on the request (`viewerId`) place this order? */
const isMine = (order, viewerId) => Boolean(viewerId && order.parent_user_id && order.parent_user_id === viewerId);

/**
 * PublicOrder. `balanceCents` is what is still owed on its charge (0 once
 * cancelled); `viewerId` the signed-in parent on the request, if any;
 * `placed` the detail of its `placed` history entry (slice 8: what came off).
 */
function toPublicOrder(order, lines, {
  shopName, shopPath, pickupNote, balanceCents, viewerId = null, placed = null,
}) {
  const cancelled = order.status === 'cancelled';
  const { top, parts } = chargedLines(lines);
  return {
    orderNumber: order.order_number,
    // The parent who placed it is looking: the page offers My orders.
    mine: isMine(order, viewerId),
    status: order.status,
    placedAt: order.created_at,
    shopName,
    shopPath,
    method: order.method,
    fulfilment: order.fulfilment,
    pickupNote: order.fulfilment === 'pickup' ? pickupNote : null,
    buyerName: order.buyer_name,
    studentName: order.student_name || oneChild(lines),
    payBy: order.status === 'awaiting_payment' ? order.pay_by : null,
    holdUntil: order.method === 'office' && order.status !== 'cancelled' && balanceCents > 0 ? order.hold_until : null,
    cancelReason: cancelled && CANCEL_REASONS.has(order.cancel_reason) ? order.cancel_reason : null,
    cancelNote: cancelled ? order.cancel_note || null : null,
    readyAt: order.ready_at || null,
    handedOverAt: order.handed_over_at || null,
    items: top.map((l) => toPublicItem(l, parts)),
    // Slice 8: what came off in all and per reason, and a staff member's own order ("Staff").
    discountCents: order.discount_cents || 0,
    discounts: discountsOf(placed),
    staffOrder: isStaffOrder(order),
  };
}

/** The detail of the order's `placed` history entry (null for none). */
async function placedDetail(orderId, conn = db) {
  const { rows: [row] } = await conn.query(q.selectPlacedEvent, [orderId]);
  return row?.detail || null;
}

/** Is a card order's time up (it can't be paid any more)? */
const isOverdue = (order, now = Date.now()) => order.status === 'awaiting_payment' && Boolean(order.pay_by) && new Date(order.pay_by).getTime() <= now;

/**
 * The ledger's hook for an order's charge (services/payments/sources.js):
 * the order, the shop as its title and link, and no card form once its time
 * is up. `viewerId`: the signed-in parent on the request, if any.
 */
async function decorate(row, view, { viewerId = null } = {}) {
  if (!row.shop_order_id) return;
  const [{ rows: [order] }, { rows: lines }, placed] = await Promise.all([
    db.query(q.selectOrderById, [row.shop_order_id]),
    db.query(q.selectOrderLines, [row.shop_order_id]),
    placedDetail(row.shop_order_id),
  ]);
  if (!order) return;
  const facts = await shopFacts(order, { schoolName: row.school_name, schoolSlug: row.school_slug });
  view.formTitle = row.description;
  view.formPath = facts.shopPath;
  view.order = toPublicOrder(order, lines, {
    ...facts, balanceCents: view.balanceCents, viewerId, placed,
  });
  if (isOverdue(order)) view.canPayOnline = false;
}

/** A cancelled order's lines in the ledger's ChargeLine shape. */
const toChargeLine = (l) => ({
  lineId: l.line_id,
  itemId: null,
  label: lineLabel(l),
  amountCents: l.amount_cents,
  taxCents: l.tax_cents || 0,
  taxName: l.tax_name || null,
  taxRateMilli: l.tax_rate_milli ?? null,
  taxIncluded: Boolean(l.tax_included),
  quantity: l.quantity,
  unitAmountCents: l.unit_price_cents,
  imageUrl: imageStore.publicUrl(l.image_path),
});

/**
 * The family's link once its order was cancelled and its charge deleted:
 * the same PublicPayment shape, from the order's own copy, with
 * status 'cancelled'. Null for any other token. `viewerId` as for decorate.
 */
async function cancelledView(token, { viewerId = null } = {}) {
  if (!isToken(token)) return null;
  const { rows: [order] } = await db.query(q.selectOrderByToken, [token]);
  if (!order || order.status !== 'cancelled' || order.charge_id) return null;
  const [{ rows: lines }, facts, { rows: [taxRow] }, placed] = await Promise.all([
    db.query(q.selectOrderLines, [order.order_id]),
    shopFacts(order, { schoolName: order.school_name, schoolSlug: order.school_slug }),
    db.query('SELECT tax_number FROM payment_settings WHERE school = $1', [order.school]),
    placedDetail(order.order_id),
  ]);
  // As the charge had them: items and bundles (a bundle's items cost nothing of their own).
  const items = chargedLines(lines).top.map(toChargeLine);
  return {
    schoolName: order.school_name,
    sourceType: 'shop_order',
    formTitle: orderTitle(facts.shopName, order.order_number),
    formPath: facts.shopPath,
    requestDescription: null,
    dueDate: null,
    studentName: order.student_name || oneChild(lines),
    allowOffline: order.method === 'office',
    currency: 'cad',
    lines: items,
    amountCents: order.total_cents,
    subtotalCents: order.subtotal_cents,
    taxCents: order.tax_cents,
    taxSummary: tax.summarize(items),
    taxNumber: taxRow?.tax_number || null,
    amountPaidCents: 0,
    amountRefundedCents: 0,
    balanceCents: 0,
    status: 'cancelled',
    paidAt: null,
    chosenMethod: order.method === 'office' ? 'offline' : 'card',
    canPayOnline: false,
    card: null,
    reference: String(order.order_id).slice(0, 8).toUpperCase(),
    testMode: !order.livemode,
    order: toPublicOrder(order, lines, {
      ...facts, balanceCents: 0, viewerId, placed,
    }),
  };
}

/** Is this token a shop order that was cancelled (its charge gone)? */
async function isCancelled(token) {
  return Boolean(await cancelledReason(token));
}

/** Why the shop order with this token was cancelled ('unpaid' for one with no reason); null when it isn't. */
async function cancelledReason(token) {
  if (!isToken(token)) return null;
  const { rows: [order] } = await db.query(q.selectOrderByToken, [token]);
  if (!order || order.status !== 'cancelled') return null;
  return order.cancel_reason || 'unpaid';
}

module.exports = {
  decorate, cancelledView, isCancelled, cancelledReason, toPublicOrder, orderTitle, lineLabel, oneChild, childrenNamed, isOverdue, shopFacts, placedDetail,
};
