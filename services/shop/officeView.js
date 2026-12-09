// services/shop/officeView.js
//
// How the office sees a shop order (slice 3): ShopOrderRow (the Orders
// list), ShopOrderDetail (one order, with its history as ready sentences and
// what the panel offers), PackingSlip, and the labels the CSVs use; and
// HandoutOrder (slice 5, the hand-out screen: no money, no contact details,
// no notes). Pure: every function shapes rows the queries already read.
//
// Whether an order is paid is never stored on it: it is read from its
// charge. A waived charge reads as paid (a waiver is for Finance only), and
// a cancelled order whose charge is gone reads as nothing paid and nothing
// owed.
//
// A bundle (slice 7) is a `bundle` line with its price, its items (`part`
// lines, parentLineId the bundle's) straight after it. Counts of things
// (itemCount, handedOverCount) count item and part lines, never the bundle's
// own; the items line reads "Grade 1 starter kit (Polo shirt · Youth M,
// Kilt · 8, Agenda)".
//
// Discounts (slice 8): a line's amountCents is what is paid for it and
// unitPriceCents the ordinary price; listAmountCents (null: nothing came
// off), discountCents and discountLabel say what came off and why. An order
// keeps what came off in all (discountCents), its code, and per reason its
// `placed` history entry's `discounts`. A staff member's own order reads
// "Staff" where it would name a student.

const tax = require('../payments/tax');
const { formatCents } = require('../payments/paymentField');
const { canPayOnline } = require('../payments/chargeStatus');
const imageStore = require('./imageStore');

const PAYMENT_OF = Object.freeze({
  unpaid: 'to_pay', partially_paid: 'part_paid', paid: 'paid', waived: 'paid', refunded: 'refunded', partially_refunded: 'part_refunded',
});
const STATUS_LABELS = Object.freeze({ new: 'New', ready: 'Ready', handed_over: 'Handed over', cancelled: 'Cancelled' });
const PAYMENT_LABELS = Object.freeze({
  paid: 'Paid', part_paid: 'Part paid', to_pay: 'To pay', refunded: 'Refunded', part_refunded: 'Part refunded',
});
const OFFICE_REASONS = new Set(['hold_expired', 'office', 'refunded']);

/** OrderPayment, from the order's charge. */
const paymentOf = (row) => (row.charge_status ? PAYMENT_OF[row.charge_status] || 'to_pay' : 'to_pay');

/** What is still owed on the order's charge: nothing once waived, cancelled or gone. */
function balanceOf(row) {
  if (!row.charge_status || row.charge_status === 'waived' || row.status === 'cancelled') return 0;
  return Math.max(0, row.charge_amount_cents - row.charge_paid_cents);
}

/** Why a cancelled order was cancelled ('hold_expired', 'office', 'refunded'); null otherwise (and for an unpaid card order's 'unpaid'). */
const cancelReasonOf = (row) => (row.status === 'cancelled' && OFFICE_REASONS.has(row.cancel_reason) ? row.cancel_reason : null);

/** Nothing paid on it (no charge any more counts as nothing). */
const nothingPaid = (row) => !row.charge_status || (row.charge_status === 'unpaid' && row.charge_paid_cents === 0);

/** "Gr 5" (a number), "SK" (anything else); null without one. */
const shortGrade = (g) => (g == null || String(g).trim() === '' ? null : /^\d+$/.test(String(g).trim()) ? `Gr ${String(g).trim()}` : String(g).trim());
/** "Grade 5", or the grade as typed. */
const longGrade = (g) => (g == null || String(g).trim() === '' ? null : /^\d+$/.test(String(g).trim()) ? `Grade ${String(g).trim()}` : String(g).trim());

/** The children named on the lines, in the order they first appear, each with their grade. */
function childrenOf(lines) {
  const seen = new Map();
  for (const l of lines) {
    if (!l.studentName) continue;
    const key = l.studentId || `name:${l.studentName}`;
    if (!seen.has(key)) seen.set(key, { name: l.studentName, grade: l.studentGrade || null });
  }
  return [...seen.values()];
}

/** What a staff member's own order says where it would name a student (slice 8). */
const STAFF_WORD = 'Staff';

/** A staff member's own order (slice 8): placed by them, as themselves. */
const isStaffOrder = (row) => Boolean(row.staff_user_id);

/**
 * "Noor Gr 5 · Zayd Gr 2" for a signed-in parent's children; the guest's
 * "Omar Ali, Grade 5"; "Staff" for a staff member's own order; '' when
 * nobody is named.
 */
function forWhom(row, lines) {
  if (row.student_name) {
    const grade = longGrade(row.student_grade);
    return grade ? `${row.student_name}, ${grade}` : row.student_name;
  }
  const children = childrenOf(lines).map((c) => [c.name, shortGrade(c.grade)].filter(Boolean).join(' ')).join(' · ');
  return children || (isStaffOrder(row) ? STAFF_WORD : '');
}

/** What came off the order, per reason (its `placed` history entry's; [] for none or an order before slice 8). */
const discountsOf = (placedDetail) => (Array.isArray(placedDetail?.discounts)
  ? placedDetail.discounts.filter((d) => d && d.label && d.cents > 0).map((d) => ({ label: String(d.label), cents: d.cents }))
  : []);

/** "Polo shirt · M" */
const lineLabel = (l) => (l.sizeLabel ? `${l.name} · ${l.sizeLabel}` : l.name);

/** A line's kind: 'item', 'bundle' or 'part' (an item of a bundle). */
const kindOf = (l) => l.kind || 'item';
/** A thing handed over (an item, or an item of a bundle), not a bundle's own line. */
const isThing = (l) => kindOf(l) !== 'bundle';

/** Each bundle line's parts (camelCase lines): Map lineId → parts, in order. */
function partsOf(lines) {
  const bundleIds = new Set(lines.filter((l) => kindOf(l) === 'bundle').map((l) => l.lineId));
  const parts = new Map();
  for (const l of lines) {
    if (kindOf(l) !== 'part' || !bundleIds.has(l.parentLineId)) continue;
    if (!parts.has(l.parentLineId)) parts.set(l.parentLineId, []);
    parts.get(l.parentLineId).push(l);
  }
  return parts;
}

/** How many of an item each bundle holds (a part's quantity is that times the bundles). */
const perBundle = (part, bundle) => (bundle.quantity > 0 ? Math.max(1, Math.round(part.quantity / bundle.quantity)) : part.quantity);

/**
 * "Polo navy · Youth M × 2 · Spirit hoodie · Youth L"; a bundle as its name
 * and its items, each as many as one bundle holds: "Grade 1 starter kit × 2
 * (Polo shirt · Youth M, Kilt · 8, Agenda)".
 */
function itemsSummary(lines) {
  const parts = partsOf(lines);
  return lines
    .filter((l) => kindOf(l) !== 'part' || !parts.has(l.parentLineId))
    .map((l) => {
      const head = l.quantity > 1 ? `${lineLabel(l)} × ${l.quantity}` : lineLabel(l);
      if (kindOf(l) !== 'bundle') return head;
      const inside = (parts.get(l.lineId) || []).map((p) => {
        const each = perBundle(p, l);
        return each > 1 ? `${lineLabel(p)} × ${each}` : lineLabel(p);
      });
      return inside.length ? `${head} (${inside.join(', ')})` : head;
    })
    .join(' · ');
}

/** How many things are on the lines, and how many were handed over (item and part lines). */
const countOf = (lines) => lines.filter(isThing).reduce((n, l) => n + l.quantity, 0);
const handedOverOf = (lines) => lines.filter(isThing).reduce((n, l) => n + (l.handedOver || 0), 0);

/** A line from selectLines, in the camelCase the shared helpers read. */
const camelLine = (l) => ({
  lineId: l.line_id,
  productId: l.product_id,
  variantId: l.variant_id,
  name: l.product_name,
  sizeLabel: l.variant_label || null,
  quantity: l.quantity,
  handedOver: l.handed_over_qty || 0,
  unitPriceCents: l.unit_price_cents,
  amountCents: l.amount_cents,
  studentId: l.student_id || null,
  studentName: l.student_name || null,
  studentGrade: l.student_grade || null,
  kind: l.kind || 'item',
  parentLineId: l.parent_line_id || null,
  // Slice 8: what it would have cost (null: nothing came off), what came off and why.
  listAmountCents: l.list_amount_cents ?? null,
  discountCents: l.discount_cents || 0,
  discountLabel: l.discount_label || null,
});

/** ShopOrderRow. `lines` in camelCase (selectOrders' JSON, or camelLine). */
function toRow(row, lines = row.lines || []) {
  const payment = paymentOf(row);
  return {
    orderId: row.order_id,
    orderNumber: row.order_number,
    placedAt: row.created_at,
    status: row.status,
    payment,
    method: row.method,
    fulfilment: row.fulfilment,
    buyerName: row.buyer_name,
    guest: !row.parent_user_id,
    forWhom: forWhom(row, lines),
    itemsSummary: itemsSummary(lines),
    itemCount: countOf(lines),
    handedOverCount: handedOverOf(lines),
    totalCents: row.total_cents,
    balanceCents: balanceOf(row),
    holdUntil: row.method === 'office' && row.status !== 'cancelled' && payment === 'to_pay' ? row.hold_until : null,
    // Made at the counter by the office (and by whom), or placed online.
    channel: row.channel === 'counter' ? 'counter' : 'online',
    placedBy: row.channel === 'counter' ? row.placed_by_name || null : null,
    // Slice 8: what came off in all, the code used, and whether it is a staff member's own order.
    discountCents: row.discount_cents || 0,
    discountCode: row.discount_code || null,
    staffOrder: isStaffOrder(row),
  };
}

// ─── The history, as sentences ───────────────────────────────────────

/** "Thursday, December 10", school time. */
const dayOf = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'long', month: 'long', day: 'numeric' });

const items = (n) => `${n} ${n === 1 ? 'item' : 'items'}`;
const labelled = (l, n) => (n > 1 ? `${lineLabel(l)} × ${n}` : lineLabel(l));

const EMAIL_NAMES = Object.freeze({
  shop_order_received: 'Order confirmation',
  shop_order_ready: 'The “ready” email',
  shop_order_reminder: 'The reminder',
  shop_order_cancelled: 'The cancellation email',
});
const OFFLINE_WORDS = Object.freeze({ cash: 'Cash payment', cheque: 'Cheque', other: 'Payment' });
const CANCELLED_WHY = Object.freeze({
  hold_expired: 'Cancelled: not paid for at the office in time',
  refunded: 'Cancelled: fully refunded',
  unpaid: 'Cancelled: not paid in time',
});

/** One history entry's sentence (null: not shown, e.g. the office's own copies of the new-order email). */
function historyText(e, order) {
  const d = e.detail || {};
  const by = e.by_name ? ` by ${e.by_name}` : '';
  switch (e.kind) {
    case 'placed':
      if (d.channel === 'counter') {
        return [`Made at the counter${by}`, `${items(d.items || 0)}, ${formatCents(d.totalCents ?? order.total_cents)}`].join(' · ');
      }
      return [`Placed by ${order.buyer_name}`, `${items(d.items || 0)}, ${formatCents(d.totalCents ?? order.total_cents)}`,
        d.method === 'card' ? 'paying by card' : 'to pay at the office'].join(' · ');
    case 'paid':
      return d.amountPaidCents ? `Paid · ${formatCents(d.amountPaidCents)}` : 'Paid';
    case 'email_sent': {
      const name = EMAIL_NAMES[d.kind];
      if (!name) return null;
      if (d.resent) return `${name} sent again to ${d.to}${by}`;
      // The others are told by their own entry (marked ready, reminded, cancelled).
      return d.kind === 'shop_order_received' ? `Order confirmation emailed to ${d.to}` : null;
    }
    case 'ready':
      return `Marked ready${by}${d.emailed ? ' · family emailed' : ''}`;
    case 'back_to_new':
      return `Moved back to new${by}`;
    case 'handed_over':
      return `Handed over${by}: ${(d.lines || []).map((l) => labelled(l, l.to - l.from)).join(', ')}`;
    case 'handed_back':
      return `Taken back${by}: ${(d.lines || []).map((l) => labelled(l, l.from - l.to)).join(', ')}`;
    case 'swapped':
      return `${d.name}: ${d.from || 'one size'} swapped for ${d.to}${by}`;
    case 'note':
      return d.cleared ? `Office note cleared${by}` : `Office note saved${by}`;
    case 'payment_recorded':
      return `${OFFLINE_WORDS[d.kind] || 'Payment'} of ${formatCents(d.amountCents)} recorded${by}`;
    case 'refunded':
      return `${d.full ? 'Refunded' : 'Part refunded'}: ${formatCents(d.amountCents)}${by}`;
    case 'reminded':
      return `Reminder emailed to the family · held until ${dayOf(d.holdUntil || order.hold_until)}`;
    case 'cancelled': {
      const head = d.reason === 'office' ? `Cancelled${by}` : CANCELLED_WHY[d.reason] || `Cancelled${by}`;
      return [head, d.restocked ? 'items put back in stock' : null, d.emailed ? 'family emailed' : null].filter(Boolean).join(' · ');
    }
    default:
      return null;
  }
}

const toHistory = (events, order) => events
  .map((e) => ({ kind: e.kind, text: historyText(e, order), at: e.created_at, by: e.by_name || null }))
  .filter((h) => h.text);

/** Can the family pay what is left by card now? `cards`: the school takes card payments in this mode. */
function payableByCard(row, { cards = false } = {}) {
  if (!cards || row.status === 'cancelled' || !row.charge_id || !row.charge_status) return false;
  return canPayOnline({ amountCents: row.charge_amount_cents, amountPaidCents: row.charge_paid_cents, status: row.charge_status });
}

/** What the order panel offers. `cards`: the school takes card payments now (payByCard, the QR code and link). */
function canOf(row, balance, { cards = false } = {}) {
  const open = row.status !== 'cancelled';
  const email = Boolean(row.buyer_email);
  return {
    ready: row.status === 'new',
    backToNew: row.status === 'ready',
    handOver: ['new', 'ready', 'handed_over'].includes(row.status),
    cancel: open && nothingPaid(row),
    recordPayment: open && row.method === 'office' && Boolean(row.charge_id) && balance > 0,
    resendReceived: open && Boolean(row.charge_id) && email,
    resendReady: ['ready', 'handed_over'].includes(row.status) && Boolean(row.ready_at) && email,
    payByCard: payableByCard(row, { cards }),
  };
}

/** ShopOrderDetail from selectOrder, selectLines and selectHistory. `cards`: the school takes card payments now. */
function toDetail(row, lineRows, events, { cards = false } = {}) {
  const camel = lineRows.map(camelLine);
  const base = toRow(row, camel);
  const cancelled = row.status === 'cancelled';
  return {
    ...base,
    buyerEmail: row.buyer_email || null,
    buyerPhone: row.buyer_phone || null,
    studentName: row.student_name || null,
    studentGrade: row.student_grade || null,
    note: row.note || null,
    officeNote: row.office_note || null,
    pickupNote: row.fulfilment === 'pickup' ? row.pickup_note || null : null,
    subtotalCents: row.subtotal_cents,
    taxCents: row.tax_cents,
    taxSummary: tax.summarize(lineRows.map((l) => ({
      taxCents: l.tax_cents, taxName: l.tax_name, taxRateMilli: l.tax_rate_milli, taxIncluded: l.tax_included,
    }))),
    amountPaidCents: row.charge_paid_cents ?? 0,
    amountRefundedCents: row.charge_refunded_cents ?? 0,
    card: row.card ? { brand: row.card.brand || null, last4: row.card.last4 || null } : null,
    chargeId: row.charge_id || null,
    orderPath: `/pay/${row.public_token}`,
    readyAt: row.ready_at || null,
    handedOverAt: row.handed_over_at || null,
    cancelledAt: cancelled ? row.cancelled_at : null,
    cancelReason: cancelReasonOf(row),
    cancelNote: cancelled ? row.cancel_note || null : null,
    lines: lineRows.map((l, i) => ({
      ...camel[i],
      thumbUrl: imageStore.publicUrl(l.image_path),
      handedOverAt: l.handed_over_at || null,
      handedOverBy: l.handed_over_by_name || null,
      // A bundle's own line never swaps: its items do.
      canSwap: !cancelled && camel[i].kind !== 'bundle' && (l.handed_over_qty || 0) === 0 && l.other_sizes > 0,
    })),
    history: toHistory(events, row),
    can: canOf(row, base.balanceCents, { cards }),
    // Slice 8: what came off, per reason, largest first.
    discounts: discountsOf((events.find((e) => e.kind === 'placed') || {}).detail),
  };
}

// ─── Hand out (slice 5) ──────────────────────────────────────────────

/** "Noor Haddad" (one child), "Noor · Zayd" (several, first names), the typed student, else the buyer. */
function handoutWho(row, lines) {
  if (row.student_name) return row.student_name;
  const children = childrenOf(lines);
  if (children.length === 1) return children[0].name;
  if (children.length > 1) return children.map((c) => String(c.name).trim().split(/\s+/)[0]).join(' · ');
  return row.buyer_name || '';
}

/** Every grade on the order, JK and SK first, then numbers. */
const gradesOf = (grades) => [...new Set((grades || []).map((g) => String(g).trim()).filter(Boolean))]
  .sort((a, b) => gradeRank(a) - gradeRank(b) || a.localeCompare(b));

/**
 * HandoutOrder from a selectHandoutOrders row: what is handed over and to
 * whom, and whether it is paid. Never prices, totals, the buyer's email or
 * phone, or the family's or the office's notes.
 */
function toHandout(row) {
  const lines = row.lines || [];
  return {
    orderId: row.order_id,
    orderNumber: row.order_number,
    placedAt: row.created_at,
    status: row.status,
    fulfilment: row.fulfilment,
    forWhom: handoutWho(row, lines),
    grades: gradesOf(row.grades),
    paid: Boolean(row.charge_status) && balanceOf(row) === 0,
    itemCount: countOf(lines),
    handedOverCount: handedOverOf(lines),
    lines: lines.map((l) => ({
      lineId: l.lineId,
      name: l.name,
      sizeLabel: l.sizeLabel || null,
      thumbUrl: imageStore.publicUrl(l.imagePath || null),
      quantity: l.quantity,
      handedOver: l.handedOver || 0,
      studentName: l.studentName || null,
      studentGrade: l.studentGrade || null,
      kind: kindOf(l),
      parentLineId: l.parentLineId || null,
    })),
  };
}

// ─── Packing slips ───────────────────────────────────────────────────

/** JK and SK before grade 1, numbers in order, anything else after, none last. */
function gradeRank(grade) {
  const g = String(grade ?? '').trim().toUpperCase();
  if (!g) return 10000;
  if (g === 'JK') return -2;
  if (g === 'SK' || g === 'K') return -1;
  if (/^\d+$/.test(g)) return Number(g);
  return 1000;
}

/** PackingSlip from a selectOrders row: the grade is the guest's, else the first child's. */
function toSlip(row) {
  const lines = row.lines || [];
  const first = childrenOf(lines)[0];
  return {
    orderId: row.order_id,
    orderNumber: row.order_number,
    placedAt: row.created_at,
    buyerName: row.buyer_name,
    forWhom: forWhom(row, lines),
    grade: row.student_name ? row.student_grade || null : first?.grade || null,
    fulfilment: row.fulfilment,
    payment: paymentOf(row),
    balanceCents: balanceOf(row),
    note: row.note || null,
    channel: row.channel === 'counter' ? 'counter' : 'online',
    placedBy: row.channel === 'counter' ? row.placed_by_name || null : null,
    // Slice 8: what came off in all, the code used, and a staff member's own order.
    discountCents: row.discount_cents || 0,
    discountCode: row.discount_code || null,
    staffOrder: isStaffOrder(row),
    lines: lines.map((l) => ({
      name: l.name,
      sizeLabel: l.sizeLabel || null,
      quantity: l.quantity,
      handedOver: l.handedOver || 0,
      studentName: l.studentName || null,
      kind: kindOf(l),
      lineId: l.lineId || null,
      parentLineId: l.parentLineId || null,
    })),
    // For sorting only (dropped before answering).
    sortName: row.student_name || first?.name || row.buyer_name || '',
  };
}

/** By grade, then student, then order number. */
function sortSlips(slips) {
  return [...slips]
    .sort((a, b) => gradeRank(a.grade) - gradeRank(b.grade)
      || a.sortName.localeCompare(b.sortName, 'en', { sensitivity: 'base' })
      || a.orderNumber - b.orderNumber)
    .map(({ sortName, ...slip }) => slip);
}

module.exports = {
  STAFF_WORD,
  isStaffOrder,
  discountsOf,
  paymentOf,
  balanceOf,
  nothingPaid,
  cancelReasonOf,
  childrenOf,
  forWhom,
  itemsSummary,
  lineLabel,
  partsOf,
  perBundle,
  countOf,
  handedOverOf,
  shortGrade,
  longGrade,
  toRow,
  toDetail,
  toHistory,
  historyText,
  canOf,
  payableByCard,
  toSlip,
  sortSlips,
  gradeRank,
  toHandout,
  handoutWho,
  gradesOf,
  camelLine,
  STATUS_LABELS,
  PAYMENT_LABELS,
};
