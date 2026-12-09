// services/shop/officeOrders.js
//
// What the office reads about the shop's orders (slice 3, /api/shop):
// the Orders list with its tabs' counts and tiles, one order, the sizes a
// line can be swapped to, packing slips, totals by item, the two CSVs and
// the count beside Shop in the menu.
//
// Rules this module keeps:
//   - Only orders that reached the office (OFFICE_SEES), of the caller's
//     school and the server's Stripe mode; any other answers "Order not
//     found".
//   - The list is newest first, 50 a page; `next` is the cursor for the
//     page after (an order number). The counts and tiles ignore the search
//     and the tab.
//   - A search matches the order number (1042 or #1042), the buyer's name
//     or email, and a student's name.
//   - Dates are days in school time (America/Toronto), YYYY-MM-DD.
//   - A size is "low" at the school's own mark (shop_settings.low_stock_at).
//   - A bundle (slice 7): its items' lines swap to any other combination of
//     their product (the price is the bundle's, so samePrice is always true);
//     its own line has nothing to swap to. Totals by item count its items
//     under their own products and sizes, and list the bundles sold
//     (`bundles`); the orders CSV says the bundle beside each of its items.
//   - Discounts (slice 8): a line's amount is what was paid for it, its unit
//     price the ordinary one. A line with a staff price swaps only to a
//     combination of the same ordinary price and the same staff price (its
//     own, else the product's, as both are now); a line with the sibling
//     percent or a code keeps what came off (the same ordinary price comes
//     to the same reduction). The orders CSV adds what each line would have
//     cost, what came off and why, and the order's code; totals by item are
//     what was paid.

const db = require('../../config/database');
const officeQ = require('../../queries/shopOffice.queries');
const shopQueries = require('../../queries/shop.queries');
const charges = require('../payments/charges');
const { formatCents } = require('../payments/paymentField');
const view = require('./officeView');
const { DEFAULTS, displayNameOf, lowMarkOf } = require('./settings');
const { STAFF_LABEL } = require('./discounts');
const { ShopError, isUuid, torontoDate } = require('./common');

const PAGE = 50;
const MAX_IDS = 100;
const MAX_SLIPS = 500;
const MAX_EXPORT = 10000;
const STATUSES = ['new', 'ready', 'handed_over', 'cancelled'];
const NOT_FOUND = 'Order not found';
const LINE_NOT_FOUND = "That item isn't on this order.";
const CHANNELS = ['online', 'counter'];

/** The Stripe mode this server works in (the ledger's rule): without a key, test mode. */
const livemodeOf = () => {
  const client = charges.clientOrNull();
  return client ? client.livemode : false;
};

const statusOf = (value) => (STATUSES.includes(value) ? value : null);
const channelOf = (value) => (CHANNELS.includes(value) ? value : null);

/** A search as typed: an ILIKE pattern (wildcards escaped) and, when it reads as one, an order number. */
function searchOf(raw) {
  const text = String(raw ?? '').trim().slice(0, 80);
  if (!text) return { pattern: null, number: null };
  const digits = text.replace(/^#\s*/, '');
  return {
    pattern: `%${text.replace(/[\\%_]/g, (c) => `\\${c}`)}%`,
    number: /^\d{1,9}$/.test(digits) ? Number(digits) : null,
  };
}

/** 'YYYY-MM-DD' (a real day) or null; anything else is refused. */
function dayParam(value, which) {
  if (value == null || value === '') return null;
  const s = String(value);
  const ok = /^\d{4}-\d{2}-\d{2}$/.test(s) && new Date(`${s}T12:00:00Z`).toISOString().slice(0, 10) === s;
  if (!ok) throw new ShopError(400, `Choose the ${which} date as YYYY-MM-DD.`);
  return s;
}

/** The day `offset` days from `day` ('YYYY-MM-DD'). */
function shiftDay(day, offset) {
  const d = new Date(`${day}T12:00:00Z`);
  d.setUTCDate(d.getUTCDate() + offset);
  return d.toISOString().slice(0, 10);
}

function checkOrder(from, to) {
  if (from && to && from > to) throw new ShopError(400, 'The end date is before the start date.');
}

/** selectOrders' parameters, in order. */
const orderArgs = (school, {
  status = null, search = {}, before = null, limit = PAGE, ids = null, from = null, to = null, livemode = livemodeOf(), channel = null,
}) => [school, livemode, status, search.pattern || null, search.number ?? null, before, limit, ids, from, to, channel];

/** GET /api/shop/orders?status&q&before&channel */
async function list(school, query = {}) {
  const livemode = livemodeOf();
  const before = /^\d{1,9}$/.test(String(query.before || '')) ? Number(query.before) : null;
  const [{ rows }, { rows: [ov] }] = await Promise.all([
    db.query(officeQ.selectOrders, orderArgs(school, {
      status: statusOf(query.status), search: searchOf(query.q), before, limit: PAGE + 1, livemode, channel: channelOf(query.channel),
    })),
    db.query(officeQ.selectOverview, [school, livemode]),
  ]);
  const page = rows.slice(0, PAGE);
  return {
    orders: page.map((r) => view.toRow(r)),
    next: rows.length > PAGE ? String(page[page.length - 1].order_number) : null,
    counts: {
      new: ov.new_count, ready: ov.ready_count, handed_over: ov.handed_over_count, cancelled: ov.cancelled_count, all: ov.all_count,
    },
    tiles: {
      newOrders: ov.new_count,
      readyWaiting: ov.ready_count,
      toCollectCents: ov.to_collect_cents,
      toCollectOrders: ov.to_collect_orders,
      soldThisMonthCents: ov.sold_cents,
      soldThisMonthOrders: ov.sold_orders,
    },
  };
}

/** The order (the office's view of it) and its lines, or 404. */
async function orderAndLines(school, orderId, livemode = livemodeOf()) {
  if (!isUuid(orderId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [row] } = await db.query(officeQ.selectOrder, [orderId, school, livemode]);
  if (!row) throw new ShopError(404, NOT_FOUND);
  const { rows: lines } = await db.query(officeQ.selectLines, [orderId]);
  return { row, lines };
}

/** GET /api/shop/orders/:orderId: ShopOrderDetail. */
async function detail(school, orderId) {
  const { row, lines } = await orderAndLines(school, orderId);
  const [{ rows: events }, { online }] = await Promise.all([
    db.query(officeQ.selectHistory, [orderId]),
    charges.availability(school),
  ]);
  return view.toDetail(row, lines, events, { cards: online });
}

/** The school's low mark (a size with this many or fewer left is low). */
async function lowMark(school, conn = db) {
  const { rows: [row] } = await conn.query(shopQueries.selectSettings, [school]);
  return lowMarkOf(row || DEFAULTS);
}

/** A size's stock for a swap of `needed`: in, low (the school's mark or fewer left) or out (fewer than needed). */
function swapStock(stockQty, needed, mark = DEFAULTS.low_stock_at) {
  if (stockQty == null) return 'in';
  if (stockQty < needed || stockQty <= 0) return 'out';
  return stockQty <= mark ? 'low' : 'in';
}

/** Did a staff price come off this order line (slice 8)? */
const hadStaffPrice = (line) => String(line.discount_label || '').split(' + ').includes(STAFF_LABEL);

/** A combination's staff price as staff pay it ({ price_cents, staff_price_cents }, each its own else its product's): null when it isn't lower. */
const staffPaid = (v) => (v && v.staff_price_cents != null && v.price_cents != null && v.staff_price_cents < v.price_cents ? v.staff_price_cents : null);

/**
 * Can `line` be swapped to `target` without changing what it costs? The same
 * ordinary unit price; and for a line that had a staff price (slice 8), the
 * same staff price as its own combination has now (`from`). An item of a
 * bundle has no price of its own: always.
 */
function samePriceAs(line, target, from) {
  if (line.kind === 'part') return true;
  if (target.price_cents == null || target.price_cents !== line.unit_price_cents) return false;
  return !hadStaffPrice(line) || staffPaid(target) === staffPaid(from);
}

/** GET /api/shop/orders/:orderId/swap-options/:lineId: the product's other sizes (combinations), each with whether it can be chosen. */
async function swapOptions(school, orderId, lineId) {
  const { lines } = await orderAndLines(school, orderId);
  const line = isUuid(lineId) ? lines.find((l) => l.line_id === lineId.toLowerCase()) : null;
  if (!line) throw new ShopError(404, LINE_NOT_FOUND);
  if (!line.product_id || line.kind === 'bundle') return { options: [] };
  const [{ rows }, mark, { rows: [from] }] = await Promise.all([
    db.query(officeQ.selectSwapOptions, [line.product_id, line.variant_id, school]),
    lowMark(school),
    line.variant_id ? db.query(officeQ.selectVariant, [line.variant_id, school]) : { rows: [] },
  ]);
  return {
    options: rows.map((v) => ({
      variantId: v.variant_id,
      label: v.label,
      optionValues: v.option_values || [],
      stock: swapStock(v.stock_qty, line.quantity, mark),
      left: v.stock_qty ?? null,
      samePrice: samePriceAs(line, v, from),
    })),
  };
}

/** The shop's and the school's names, for slips. */
async function names(school) {
  const [{ rows: [settings] }, { rows: [schoolRow] }] = await Promise.all([
    db.query(shopQueries.selectSettings, [school]),
    db.query(shopQueries.selectSchoolName, [school]),
  ]);
  return { shopName: displayNameOf(settings || DEFAULTS, schoolRow?.name), schoolName: schoolRow?.name || null };
}

/** The ids a request names ("a,b,c"), at most MAX_IDS; ids that can't be one are dropped. */
function idsOf(raw, tooMany) {
  const all = (Array.isArray(raw) ? raw : String(raw).split(',')).map((s) => String(s).trim()).filter(Boolean);
  if (all.length > MAX_IDS) throw new ShopError(400, tooMany);
  return [...new Set(all.filter(isUuid).map((id) => id.toLowerCase()))];
}

/** GET /api/shop/orders/slips?ids=… or ?status=…: by grade, then student, then order number. */
async function slips(school, query = {}) {
  let ids = null;
  let status = null;
  if (query.ids != null && query.ids !== '') ids = idsOf(query.ids, `Print up to ${MAX_IDS} slips at a time.`);
  else if (statusOf(query.status)) status = statusOf(query.status);
  else throw new ShopError(400, 'Choose which orders to print.');
  const [found, shop] = await Promise.all([
    ids && ids.length === 0 ? { rows: [] } : db.query(officeQ.selectOrders, orderArgs(school, { status, ids, limit: ids ? MAX_IDS : MAX_SLIPS })),
    names(school),
  ]);
  return { ...shop, slips: view.sortSlips(found.rows.map(view.toSlip)) };
}

// ─── CSVs ────────────────────────────────────────────────────────────

/** A cell as text a spreadsheet won't run as a formula, quoted when it needs to be. */
function csvCell(value) {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const toCsv = (rows) => `${rows.map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

const placedDay = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

const ORDER_HEADER = [
  'Order', 'Placed', 'Status', 'Payment', 'Buyer', 'Email', 'Phone', 'For', 'Item', 'Size', 'Quantity', 'Handed over',
  'Unit price', 'Amount', 'Student', 'Grade', 'Getting it', 'Order total', 'Still owed', 'Family note', 'Office note',
  'Placed at', 'Placed by', 'In bundle',
  // Slice 8: what the line would have cost, what came off and why, and the order's code.
  'List amount', 'Discount', 'Why', 'Code',
];

/**
 * GET /api/shop/orders.csv?status&q&from&to: one row per order line. A
 * bundle's own line is a row with its price; each of its items a row of
 * its own (no price) with the bundle's name in "In bundle". "Amount" is what
 * was paid for the line; "List amount" what it would have cost, "Discount"
 * and "Why" what came off (empty for nothing), "Code" the order's code. A
 * staff member's own order says "Staff" under "For" and "Student".
 */
async function ordersCsv(school, query = {}) {
  const from = dayParam(query.from, 'start');
  const to = dayParam(query.to, 'end');
  checkOrder(from, to);
  const { rows } = await db.query(officeQ.selectOrders, orderArgs(school, {
    status: statusOf(query.status), search: searchOf(query.q), from, to, limit: MAX_EXPORT, channel: channelOf(query.channel),
  }));
  const out = [ORDER_HEADER];
  for (const r of rows) {
    const row = view.toRow(r);
    const bundleNames = new Map(r.lines.filter((l) => l.kind === 'bundle').map((l) => [l.lineId, l.name]));
    for (const l of r.lines) {
      out.push([
        `#${r.order_number}`,
        placedDay(r.created_at),
        view.STATUS_LABELS[r.status] || r.status,
        view.PAYMENT_LABELS[row.payment],
        r.buyer_name,
        r.buyer_email,
        r.buyer_phone || '',
        row.forWhom,
        l.name,
        l.sizeLabel || '',
        l.quantity,
        l.handedOver || 0,
        formatCents(l.unitPriceCents),
        formatCents(l.amountCents),
        l.studentName || r.student_name || (row.staffOrder ? view.STAFF_WORD : ''),
        l.studentName ? l.studentGrade || '' : r.student_grade || '',
        r.fulfilment === 'pickup' ? 'Pickup' : 'Sent home',
        formatCents(r.total_cents),
        row.balanceCents ? formatCents(row.balanceCents) : '',
        r.note || '',
        r.office_note || '',
        row.channel === 'counter' ? 'Counter' : 'Online',
        row.placedBy || '',
        l.kind === 'part' ? bundleNames.get(l.parentLineId) || '' : '',
        l.kind === 'part' ? '' : formatCents(l.listAmountCents ?? l.amountCents),
        l.discountCents ? formatCents(l.discountCents) : '',
        l.discountLabel || '',
        r.discount_code || '',
      ]);
    }
  }
  const suffix = from || to ? `${from || 'start'}-to-${to || torontoDate()}` : torontoDate();
  return { filename: `shop-orders-${suffix}.csv`, csv: toCsv(out) };
}

/** from and to for totals by item: the last 30 days (school time) unless said. */
function rangeOf(query = {}) {
  const to = dayParam(query.to, 'end') || torontoDate();
  const from = dayParam(query.from, 'start') || shiftDay(to, -29);
  checkOrder(from, to);
  return { from, to };
}

/**
 * GET /api/shop/reports/items?from&to: each product and size (a bundle's
 * items under their own, amount 0), their totals, and the bundles sold.
 */
async function itemTotals(school, query = {}) {
  const { from, to } = rangeOf(query);
  const livemode = livemodeOf();
  const [{ rows }, { rows: bundleRows }] = await Promise.all([
    db.query(officeQ.selectItemTotals, [school, livemode, from, to]),
    db.query(officeQ.selectBundleTotals, [school, livemode, from, to]),
  ]);
  const items = rows.map((r) => ({
    productId: r.product_id,
    variantId: r.variant_id,
    name: r.product_name,
    sizeLabel: r.variant_label || null,
    ordered: r.ordered,
    handedOver: r.handed_over,
    toHandOver: r.ordered - r.handed_over,
    amountCents: r.amount_cents,
  }));
  const totals = items.reduce((t, i) => ({
    ordered: t.ordered + i.ordered,
    handedOver: t.handedOver + i.handedOver,
    toHandOver: t.toHandOver + i.toHandOver,
    amountCents: t.amountCents + i.amountCents,
  }), { ordered: 0, handedOver: 0, toHandOver: 0, amountCents: 0 });
  const bundles = bundleRows.map((r) => ({
    productId: r.product_id, name: r.product_name, ordered: r.ordered, amountCents: r.amount_cents,
  }));
  return {
    from, to, items, totals, bundles,
  };
}

/** GET /api/shop/reports/items.csv?from&to */
async function itemTotalsCsv(school, query = {}) {
  const {
    from, to, items, totals, bundles,
  } = await itemTotals(school, query);
  const out = [
    ['Item', 'Size', 'Ordered', 'Handed over', 'Still to hand over', 'Amount'],
    ...items.map((i) => [i.name, i.sizeLabel || '', i.ordered, i.handedOver, i.toHandOver, formatCents(i.amountCents)]),
    ['Total', '', totals.ordered, totals.handedOver, totals.toHandOver, formatCents(totals.amountCents)],
  ];
  // The bundles sold, after the items (their items are counted above, under their own products).
  if (bundles.length) {
    out.push([], ['Bundle', '', 'Sold', '', '', 'Amount']);
    for (const b of bundles) out.push([b.name, '', b.ordered, '', '', formatCents(b.amountCents)]);
  }
  return { filename: `shop-totals-${from}-to-${to}.csv`, csv: toCsv(out) };
}

/** The count beside Shop in the menu: New orders. */
async function newOrders(school) {
  const { rows: [{ n }] } = await db.query(officeQ.countNewOrders, [school, livemodeOf()]);
  return n;
}

module.exports = {
  list,
  detail,
  swapOptions,
  slips,
  ordersCsv,
  itemTotals,
  itemTotalsCsv,
  newOrders,
  livemodeOf,
  lowMark,
  searchOf,
  dayParam,
  rangeOf,
  csvCell,
  toCsv,
  swapStock,
  samePriceAs,
  hadStaffPrice,
  NOT_FOUND,
  LINE_NOT_FOUND,
  PAGE,
};
