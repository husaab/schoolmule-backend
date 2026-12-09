// services/shop/orderEmails.js
//
// The emails about a shop order, sent through the email outbox in the
// school's voice:
//   shop_order_received   to the buyer: what they ordered, how it was or will
//                         be paid, how they get it, and a link to the order
//   shop_order_new        to everyone with the `shop` permission and the
//                         shop's extra addresses: a new order to get ready,
//                         with "Open the order". Not sent when the school
//                         chose the daily summary.
//   shop_order_ready      to the buyer, when the office marks it ready:
//                         "ready to pick up" or "on its way home"
//   shop_order_cancelled  to the buyer, when the office cancels an unpaid
//                         order or its hold at the office ran out
//   shop_order_reminder   to the buyer, once, two days before an unpaid
//                         pay-at-the-office order's hold runs out
//   shop_daily_summary    to the office, once a day at 4 p.m. school time,
//                         when the school chose it (services/shop/dailySummary.js)
//   shop_low_stock        to the office (as shop_order_new), when an order
//                         took a counted size from above the school's low
//                         mark to at or below it: one per order, listing
//                         the sizes that just ran low or sold out. Queued
//                         with the order (a card order's when it is paid:
//                         the office hears nothing of a card order before).
//                         Never when the school turned it off.
//
// A counter order (channel 'counter', made by the office for someone in
// front of them) never sends shop_order_new, and none of the buyer's emails
// goes to an order without an email address.
//
// Each is queued once per event (its dedupe key), and the office can send
// the buyer's received and ready emails again (each its own). Rows hold ids
// only; each email is built from the order (its own copy of the lines) and
// its charge when it is sent, and none goes for an order cancelled since
// (except the cancellation itself). A sent email is written to the order's
// history (email_sent); one sent again was written when it was asked for.
//
// A bundle (slice 7) reads as its name and price, with its items under it
// ("2 × Polo shirt · Youth M"), and counts as its items in "3 items".
//
// Discounts (slice 8): each line's amount is what is paid, followed by what
// it would have cost and why ("$50.40 (was $56.00, Sibling 10%)"); the
// buyer's and the office's emails show a "Discounts" row (per reason) above
// the subtotal, which is after them. A staff member's own order reads
// "Staff" where it would name a student.

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const officeQ = require('../../queries/shopOffice.queries');
const chargeQueries = require('../../queries/charges.queries');
const schoolQueries = require('../../queries/school.queries');
const shopQueries = require('../../queries/shop.queries');
const outbox = require('../email/outbox');
const { schoolSender } = require('../email/senderIdentity');
const { recipientEmails } = require('../access/recipients');
const {
  renderEmail, schoolBrand, paragraph, button, facts, signOff, schoolContact, escapeHtml, multiline, note,
} = require('../../templates/emailLayout');
const { getSchoolName } = require('../../utils/schoolUtils');
const { formatCents } = require('../payments/paymentField');
const { balanceCents, canPayOnline } = require('../payments/chargeStatus');
const { paidWith } = require('../payments/emails');
const tax = require('../payments/tax');
const { DEFAULTS, displayNameOf, shopPathOf, lowMarkOf } = require('./settings');
const { lineLabel, childrenNamed, placedDetail } = require('./orderView');
const officeView = require('./officeView');

const KINDS = Object.freeze({
  received: 'shop_order_received',
  placed: 'shop_order_new',
  ready: 'shop_order_ready',
  cancelled: 'shop_order_cancelled',
  reminder: 'shop_order_reminder',
  summary: 'shop_daily_summary',
  lowStock: 'shop_low_stock',
});
const SUBJECT_TYPE = 'shop_order';

const site = () => process.env.FRONTEND_URL || '';
const orderUrl = (token) => `${site()}/pay/${token}`;
/** The office's page for one order, and the Orders screen. */
const staffOrderUrl = (orderId) => `${site()}/admin-panel/shop/orders/${orderId}`;
const staffOrdersUrl = () => `${site()}/admin-panel/shop/orders`;
/** The office's page for one product, and the Stock screen. */
const staffProductUrl = (productId) => `${site()}/admin-panel/shop/products/${productId}`;
const staffStockUrl = () => `${site()}/admin-panel/shop/stock`;

/** "Tuesday, December 8", school time. */
const dayOf = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'long', month: 'long', day: 'numeric' });

// ─── Queueing ─────────────────────────────────────────────────────────

/** Everyone the office's emails go to: holders of `shop`, and the shop's extra addresses. */
async function officeAddresses(school, settings) {
  return [...new Set([
    ...(await recipientEmails(school, 'shop')),
    ...((settings || DEFAULTS).notify_extra_emails || []),
  ].map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
}

const base = (order) => ({ school: order.school, subjectType: SUBJECT_TYPE, subjectId: order.order_id, priority: 2 });

/**
 * Both emails for a new order, inside the caller's transaction: the
 * buyer's (when the order has an email), and one for each address the
 * office gets them at (none when the school chose the daily summary, and
 * none for a counter order: the office made it).
 * @returns how many rows were added
 */
async function queueOrderEmails(tx, order) {
  const { rows: [settings] } = await tx.query(shopQueries.selectSettings, [order.school]);
  const daily = (settings || DEFAULTS).notify_mode === 'daily';
  const office = daily || order.channel === 'counter' ? [] : await officeAddresses(order.school, settings);
  return outbox.enqueue(tx, [
    ...(order.buyer_email
      ? [{ ...base(order), kind: KINDS.received, recipientEmail: order.buyer_email, dedupeKey: `shop:received:${order.order_id}` }]
      : []),
    ...office.map((email) => ({ ...base(order), kind: KINDS.placed, recipientEmail: email, dedupeKey: `shop:new:${order.order_id}` })),
  ]);
}

/**
 * The low-stock email for an order that took sizes to the school's mark or
 * below (`sizes` [{ variantId, productId, name, sizeLabel, left }]), inside
 * the caller's transaction (the order's own; a card order's payment): one to
 * each address the office gets its emails at. Nothing when the school
 * turned it off.
 * @returns how many rows were added
 */
async function queueLowStock(tx, order, sizes) {
  if (!Array.isArray(sizes) || sizes.length === 0) return 0;
  const { rows: [settings] } = await tx.query(shopQueries.selectSettings, [order.school]);
  if ((settings || DEFAULTS).low_stock_alerts === false) return 0;
  const office = await officeAddresses(order.school, settings);
  return outbox.enqueue(tx, office.map((email) => ({
    kind: KINDS.lowStock,
    school: order.school,
    recipientEmail: email,
    subjectType: 'shop_stock',
    subjectId: order.order_id,
    dedupeKey: `shop:low:${order.order_id}`,
    payload: { sizes },
    priority: 3,
  })));
}

/** One email to the buyer (none for an order without an email). `again`: the office asked for it once more (always a new row). */
function queueToBuyer(tx, order, kind, { again = false } = {}) {
  if (!order.buyer_email) return Promise.resolve(0);
  const event = kind.replace(/^shop_order_/, '');
  return outbox.enqueue(tx, [{
    ...base(order),
    kind,
    recipientEmail: order.buyer_email,
    dedupeKey: again ? `shop:${event}:${order.order_id}:again:${Date.now()}` : `shop:${event}:${order.order_id}`,
    payload: again ? { resent: true } : {},
  }]);
}

/** "Your order is ready" (once per order; `again` from the office's Resend). */
const queueReady = (tx, order, options) => queueToBuyer(tx, order, KINDS.ready, options);
/** The order confirmation again (the office's Resend). */
const queueReceivedAgain = (tx, order) => queueToBuyer(tx, order, KINDS.received, { again: true });
const queueCancelled = (tx, order) => queueToBuyer(tx, order, KINDS.cancelled);
const queueReminder = (tx, order) => queueToBuyer(tx, order, KINDS.reminder);

/** The daily summary to the office, once per school, Stripe mode and day. */
async function queueSummary(tx, { school, livemode, day, orderIds, since, until }) {
  const { rows: [settings] } = await tx.query(shopQueries.selectSettings, [school]);
  const office = await officeAddresses(school, settings);
  return outbox.enqueue(tx, office.map((email) => ({
    kind: KINDS.summary,
    school,
    recipientEmail: email,
    subjectType: 'shop_summary',
    subjectId: null,
    dedupeKey: `shop:summary:${school}:${livemode ? 'live' : 'test'}:${day}`,
    payload: { orderIds, since, until, livemode },
    priority: 3,
  })));
}

// ─── Building (when sent) ─────────────────────────────────────────────

async function schoolOf(school) {
  const info = await db.query(schoolQueries.selectSchoolByCode, [school]).then((r) => r.rows[0] || null).catch((error) => {
    logger.warn({ err: error, school }, 'School lookup failed for a shop email');
    return null;
  });
  return { schoolInfo: info, schoolName: (info && info.name) || getSchoolName(school) };
}

async function load(job) {
  const { rows: [order] } = await db.query(q.selectOrderById, [job.subject_id]);
  if (!order) return null;
  const [{ rows: lines }, { rows: [settings] }, { schoolInfo, schoolName }, { rows: [charge] }, { rows: payments }, { rows: [taxRow] }, placed] = await Promise.all([
    db.query(q.selectOrderLines, [order.order_id]),
    db.query(shopQueries.selectSettings, [order.school]),
    schoolOf(order.school),
    order.charge_id ? db.query('SELECT * FROM charges WHERE charge_id = $1', [order.charge_id]) : { rows: [] },
    order.charge_id ? db.query(chargeQueries.selectPayments, [order.charge_id]) : { rows: [] },
    db.query('SELECT tax_number FROM payment_settings WHERE school = $1', [order.school]),
    placedDetail(order.order_id),
  ]);
  return {
    order,
    lines,
    settings: settings || DEFAULTS,
    shopName: displayNameOf(settings || DEFAULTS, schoolName),
    schoolInfo,
    schoolName,
    charge: charge || null,
    payments,
    taxNumber: taxRow?.tax_number || null,
    discounts: officeView.discountsOf(placed),
  };
}

/** A bundle's items, by its line's id (selectOrderLines rows). */
function partsByBundle(lines) {
  const parts = new Map();
  for (const l of lines) {
    if (l.kind !== 'part' || !l.parent_line_id) continue;
    if (!parts.has(l.parent_line_id)) parts.set(l.parent_line_id, []);
    parts.get(l.parent_line_id).push(l);
  }
  return parts;
}

/**
 * "2 × Polo shirt, navy · Youth M (for Aisha)  $56.00", one per line; a
 * bundle as "1 × Grade 1 starter kit (for Aisha)  $70.00" with its items
 * under it, indented, each with how many.
 */
function itemsHtml(lines, { amounts = true } = {}) {
  const parts = partsByBundle(lines);
  const bundleIds = new Set(lines.filter((l) => l.kind === 'bundle').map((l) => l.line_id));
  return lines
    .filter((l) => !(l.kind === 'part' && bundleIds.has(l.parent_line_id)))
    .map((l) => {
      const child = l.student_name ? ` (for ${escapeHtml(l.student_name)})` : '';
      const was = l.discount_cents > 0 && l.list_amount_cents != null
        ? ` <span style="color:#64748b;">(was ${escapeHtml(formatCents(l.list_amount_cents))}${l.discount_label ? `, ${escapeHtml(l.discount_label)}` : ''})</span>`
        : '';
      const amount = amounts ? ` &nbsp;${escapeHtml(formatCents(l.amount_cents))}${was}` : '';
      const head = `${l.quantity} × ${escapeHtml(lineLabel(l))}${child}${amount}`;
      if (l.kind !== 'bundle') return head;
      const inside = (parts.get(l.line_id) || []).map((p) => `&nbsp;&nbsp;&nbsp;&nbsp;${p.quantity} × ${escapeHtml(lineLabel(p))}`);
      return [head, ...inside].join('<br>');
    })
    .join('<br>');
}

/** How many things the order is (a bundle counts as its items). */
const thingsOn = (lines) => lines.filter((l) => l.kind !== 'bundle').reduce((n, l) => n + l.quantity, 0);

/** "Sibling 10%: −$5.60<br>WELCOME10: −$5.00": what came off, per reason (null for nothing). */
function discountsHtml(ctx) {
  if (!(ctx.order.discount_cents > 0)) return null;
  const rows = ctx.discounts.length ? ctx.discounts : [{ label: 'Discounts', cents: ctx.order.discount_cents }];
  return rows.map((d) => `${escapeHtml(d.label)}: &minus;${escapeHtml(formatCents(d.cents))}`).join('<br>');
}

/** The order's tax, from its own lines: added (a row per rate) and included (one line each). */
function taxRows(lines) {
  const entries = tax.summarize(lines.map((l) => ({
    taxCents: l.tax_cents, taxName: l.tax_name, taxRateMilli: l.tax_rate_milli, taxIncluded: l.tax_included,
  })));
  return {
    added: entries.filter((t) => !t.included).map((t) => [tax.taxLineName(t), escapeHtml(formatCents(t.cents))]),
    included: entries.filter((t) => t.included).map((t) => ['', escapeHtml(`Includes ${formatCents(t.cents)} ${t.name}`)]),
  };
}

const PAID_KINDS = new Set(['card', 'cash', 'cheque', 'other']);

const owedOn = (charge) => (charge ? balanceCents({ amountCents: charge.amount_cents, amountPaidCents: charge.amount_paid_cents, status: charge.status }) : 0);

/** "Paid by Visa ending 4242" / "To pay at the office by Tuesday, December 8: $61.02". */
function paymentLine(ctx) {
  const { order, charge, payments } = ctx;
  if (!charge) return null;
  const owed = owedOn(charge);
  if (owed > 0) {
    if (order.method === 'office' && order.hold_until) return `To pay at the office by ${dayOf(order.hold_until)}: ${formatCents(owed)}`;
    return order.method === 'office' ? `To pay at the office: ${formatCents(owed)}` : `Still to pay: ${formatCents(owed)}`;
  }
  const last = [...payments].reverse().find((p) => PAID_KINDS.has(p.kind) && p.status === 'succeeded');
  if (!last) return 'Nothing to pay';
  if (last.kind === 'cash') return 'Paid in cash';
  if (last.kind === 'cheque') return 'Paid by cheque';
  if (last.kind === 'other') return 'Paid at the office';
  return `Paid by ${paidWith(last)}`;
}

/** Who the order goes home with: the guest's student, or the children named on its lines. */
function studentWords(ctx) {
  if (ctx.order.student_name) return ctx.order.student_name;
  const names = childrenNamed(ctx.lines);
  return names.length ? names.join(' and ') : null;
}

/** How they get it: the pickup note, or "It will be sent home with Aisha."; once handed over, that it was. */
function gettingIt(ctx) {
  if (ctx.order.status === 'handed_over') return 'Handed over at the office.';
  if (ctx.order.fulfilment === 'send_home') {
    // A staff member's own order (slice 8) has no student to send it home with.
    if (officeView.isStaffOrder(ctx.order) && !studentWords(ctx)) return 'The office will get it to you at school.';
    const who = studentWords(ctx);
    return who ? `It will be sent home with ${who}.` : 'It will be sent home with your child.';
  }
  return ctx.settings.pickup_note || 'Pick it up at the school office.';
}

function render({ to, school, schoolInfo, schoolName, subject, heading, preheader, content, signed = true }) {
  const html = renderEmail({
    brand: schoolBrand(schoolInfo, schoolName),
    heading,
    preheader,
    content: [...content, signed ? signOff(schoolName) : ''].join(''),
    footer: schoolContact(schoolInfo, schoolName),
  });
  return {
    ...schoolSender({ school, schoolInfo, role: 'messages' }),
    to: [to],
    subject,
    html,
  };
}

const message = ({ job, ctx, ...rest }) => render({
  to: job.recipient_email, school: ctx.order.school, schoolInfo: ctx.schoolInfo, schoolName: ctx.schoolName, ...rest,
});

/** The email went: the order's history says so (one sent again was written when the office asked). */
const historyAfterSend = (job) => () => (job.payload?.resent ? null : db.query(q.insertOrderEvent, [
  job.subject_id, 'email_sent', JSON.stringify({ kind: job.kind, to: job.recipient_email }), null,
]));

const sent = (subject, order, extra = {}) => ({
  subject, orderId: order.order_id, orderNumber: order.order_number, totalCents: order.total_cents, ...extra,
});

/** The order is gone, cancelled, or has no charge any more: nothing to send. */
const skipIfCancelled = (ctx) => {
  if (!ctx) return { skip: 'Order removed' };
  if (ctx.order.status === 'cancelled' || !ctx.charge) return { skip: 'Order cancelled' };
  return null;
};

/** Can the family pay what is left by card now (the school takes cards, and enough is owed)? */
async function payableByCard(ctx) {
  const { charge } = ctx;
  if (!charge || ctx.order.method !== 'office') return false;
  const facts_ = { amountCents: charge.amount_cents, amountPaidCents: charge.amount_paid_cents, status: charge.status };
  if (!canPayOnline(facts_)) return false;
  const { rows: [account] } = await db.query(
    `SELECT 1 FROM payment_accounts WHERE school = $1 AND livemode = $2 AND status = 'active'`, [ctx.order.school, charge.livemode],
  );
  return Boolean(account);
}

/** "Delivery" or "Pickup" (or "Handed over" once it was), for the facts. */
const gettingItLabel = (order) => {
  if (order.status === 'handed_over') return 'Handed over';
  return order.fulfilment === 'pickup' ? 'Pickup' : 'Delivery';
};

const receivedHandler = {
  async build(job) {
    const ctx = await load(job);
    const skip = skipIfCancelled(ctx);
    if (skip) return skip;
    const { order } = ctx;
    const subject = `Your order #${order.order_number} from ${ctx.shopName}`;
    const taxes = taxRows(ctx.lines);
    const thanks = order.channel === 'counter'
      ? 'Thank you for your order at the office.'
      : `Thank you, ${escapeHtml(order.buyer_name)}. <strong>${escapeHtml(ctx.shopName)}</strong> has your order.`;
    const byCard = await payableByCard(ctx);
    return {
      message: message({
        job, ctx, subject,
        heading: `Order #${order.order_number} received`,
        preheader: `${ctx.shopName} has your order #${order.order_number}: ${formatCents(order.total_cents)}.`,
        content: [
          paragraph(thanks),
          facts([
            ['Items', itemsHtml(ctx.lines)],
            ['Discounts', discountsHtml(ctx)],
            ['Subtotal', escapeHtml(formatCents(order.subtotal_cents))],
            ...taxes.added,
            ['Total', `<strong>${escapeHtml(formatCents(order.total_cents))}</strong>`],
            ...taxes.included,
            ['Payment', escapeHtml(paymentLine(ctx))],
            [gettingItLabel(order), multiline(gettingIt(ctx))],
            ['Order', escapeHtml(`#${order.order_number}`)],
            ['Tax no.', ctx.taxNumber ? escapeHtml(ctx.taxNumber) : null],
          ]),
          byCard ? paragraph('You can pay by card on your order page.') : '',
          button(byCard ? 'See your order and pay' : 'See your order', orderUrl(order.public_token)),
        ].filter(Boolean),
      }),
      sentContent: sent(subject, order),
      afterSend: historyAfterSend(job),
    };
  },
};

/** "Aisha K. (Grade 5)" for a guest; the children named on the lines for a parent; "Staff" for a staff member's own order. */
function forWhom(ctx) {
  const { order } = ctx;
  if (order.student_name) return order.student_grade ? `${order.student_name} (Grade ${order.student_grade})` : order.student_name;
  const names = childrenNamed(ctx.lines);
  if (names.length) return names.join(', ');
  return officeView.isStaffOrder(order) ? officeView.STAFF_WORD : null;
}

const placedHandler = {
  async build(job) {
    const ctx = await load(job);
    const skip = skipIfCancelled(ctx);
    if (skip) return skip;
    const { order } = ctx;
    const count = thingsOn(ctx.lines);
    const subject = `New order #${order.order_number}: ${count} ${count === 1 ? 'item' : 'items'}, ${formatCents(order.total_cents)}`;
    const owed = owedOn(ctx.charge);
    const from = [order.buyer_name, order.buyer_email, order.buyer_phone].filter(Boolean).map(escapeHtml).join('<br>');
    const paid = owed > 0
      ? `To be paid at the office: ${formatCents(owed)}`
      : paymentLine(ctx);
    return {
      message: message({
        job, ctx, subject,
        heading: `New order #${order.order_number}`,
        preheader: `${order.buyer_name} ordered ${count} ${count === 1 ? 'item' : 'items'} from ${ctx.shopName}.`,
        signed: false,
        content: [
          paragraph(`${escapeHtml(order.buyer_name)} placed an order in <strong>${escapeHtml(ctx.shopName)}</strong>.`),
          facts([
            ['From', from],
            ['For', forWhom(ctx) ? escapeHtml(forWhom(ctx)) : null],
            ['Items', itemsHtml(ctx.lines)],
            ['Discounts', discountsHtml(ctx)],
            ['Total', escapeHtml(formatCents(order.total_cents))],
            ['Getting it', order.fulfilment === 'pickup' ? 'Pickup at the office' : 'Sent home with the student'],
            ['Note', order.note ? multiline(order.note) : null],
            ['Payment', escapeHtml(paid)],
          ]),
          button('Open the order', staffOrderUrl(order.order_id)),
        ],
      }),
      sentContent: sent(subject, order),
      afterSend: historyAfterSend(job),
    };
  },
};

const readyHandler = {
  async build(job) {
    const ctx = await load(job);
    const skip = skipIfCancelled(ctx);
    if (skip) return skip;
    const { order } = ctx;
    const pickup = order.fulfilment === 'pickup';
    const subject = pickup ? `Your order #${order.order_number} is ready to pick up` : `Your order #${order.order_number} is on its way home`;
    const owed = owedOn(ctx.charge);
    const toPay = order.method === 'office' ? `${formatCents(owed)}, at the office` : formatCents(owed);
    return {
      message: message({
        job, ctx, subject,
        heading: pickup ? `Order #${order.order_number} is ready` : `Order #${order.order_number} is on its way`,
        preheader: pickup
          ? `Your order from ${ctx.shopName} is ready to pick up.`
          : `Your order from ${ctx.shopName} is on its way home.`,
        content: [
          paragraph(pickup
            ? `Your order from <strong>${escapeHtml(ctx.shopName)}</strong> is ready to pick up.`
            : `Your order from <strong>${escapeHtml(ctx.shopName)}</strong> is on its way home.`),
          facts([
            ['Items', itemsHtml(ctx.lines, { amounts: false })],
            [pickup ? 'Pickup' : 'Sent home', multiline(gettingIt(ctx))],
            ['Still to pay', owed > 0 ? `<strong>${escapeHtml(toPay)}</strong>` : null],
            ['Order', escapeHtml(`#${order.order_number}`)],
          ]),
          button('See your order', orderUrl(order.public_token)),
        ],
      }),
      sentContent: sent(subject, order, { owedCents: owed }),
      afterSend: historyAfterSend(job),
    };
  },
};

const cancelledHandler = {
  async build(job) {
    const ctx = await load(job);
    if (!ctx) return { skip: 'Order removed' };
    const { order } = ctx;
    if (order.status !== 'cancelled') return { skip: 'Order not cancelled' };
    const subject = `Your order #${order.order_number} was cancelled`;
    let why = '';
    if (order.cancel_reason === 'hold_expired') why = paragraph("It wasn't paid for at the office in time.");
    else if (order.cancel_note) why = note('A note from the school', multiline(order.cancel_note));
    const shopPath = shopPathOf(ctx.schoolInfo?.slug);
    return {
      message: message({
        job, ctx, subject,
        heading: `Order #${order.order_number} cancelled`,
        preheader: `Your order #${order.order_number} from ${ctx.shopName} was cancelled. Nothing was charged.`,
        content: [
          paragraph(`Your order from <strong>${escapeHtml(ctx.shopName)}</strong> was cancelled.`),
          why,
          paragraph('Nothing was charged.'),
          facts([
            ['Items', itemsHtml(ctx.lines)],
            ['Order', escapeHtml(`#${order.order_number}`)],
          ]),
          shopPath ? button('Back to the shop', `${site()}${shopPath}`) : '',
        ].filter(Boolean),
      }),
      sentContent: sent(subject, order, { reason: order.cancel_reason }),
      afterSend: historyAfterSend(job),
    };
  },
};

const reminderHandler = {
  async build(job) {
    const ctx = await load(job);
    const skip = skipIfCancelled(ctx);
    if (skip) return skip;
    const { order } = ctx;
    const owed = owedOn(ctx.charge);
    if (owed <= 0) return { skip: 'Nothing left to pay' };
    const subject = `Your order #${order.order_number} is waiting at the office`;
    const held = order.hold_until ? dayOf(order.hold_until) : null;
    const facts_ = { amountCents: ctx.charge.amount_cents, amountPaidCents: ctx.charge.amount_paid_cents, status: ctx.charge.status };
    const { rows: [account] } = await db.query(
      `SELECT 1 FROM payment_accounts WHERE school = $1 AND livemode = $2 AND status = 'active'`, [order.school, ctx.charge.livemode],
    );
    const byCard = Boolean(account) && canPayOnline(facts_);
    return {
      message: message({
        job, ctx, subject,
        heading: subject,
        preheader: `${formatCents(owed)} to pay at the office${held ? ` by ${held}` : ''}.`,
        content: [
          paragraph(`Your order from <strong>${escapeHtml(ctx.shopName)}</strong> is waiting for you at the office.`),
          facts([
            ['Items', itemsHtml(ctx.lines)],
            ['To pay', `<strong>${escapeHtml(formatCents(owed))}</strong>`],
            ['Held until', held ? escapeHtml(held) : null],
            [order.fulfilment === 'pickup' ? 'Pickup' : 'Delivery', multiline(gettingIt(ctx))],
            ['Order', escapeHtml(`#${order.order_number}`)],
          ]),
          held ? paragraph(`If it isn't paid by ${escapeHtml(held)}, the order will be cancelled.`) : '',
          byCard ? paragraph('You can also pay by card on your order page.') : '',
          button('See your order', orderUrl(order.public_token)),
        ].filter(Boolean),
      }),
      sentContent: sent(subject, order, { owedCents: owed }),
      afterSend: historyAfterSend(job),
    };
  },
};

/** "Polo shirt, navy · Youth M" for a size of a product with sizes; the product's name otherwise. */
const sizeName = (s) => (s.sizeLabel ? `${s.name} · ${s.sizeLabel}` : s.name);
const leftWords = (left) => (left === 0 ? 'Sold out' : `${left} left`);

/**
 * The sizes as they stand when the email is sent: still counted, still at
 * the school's mark or below (a restock since drops a size), named as now.
 */
async function sizesNow(job, mark) {
  const wanted = (Array.isArray(job.payload?.sizes) ? job.payload.sizes : []).filter((x) => x && x.variantId);
  if (wanted.length === 0) return [];
  const { rows } = await db.query(q.selectStockNow, [job.school, wanted.map((x) => x.variantId)]);
  const byId = new Map(rows.map((r) => [r.variant_id, r]));
  return wanted
    .map((w) => byId.get(w.variantId))
    .filter((r) => r && r.product_status !== 'archived' && r.stock_qty != null && r.stock_qty <= mark)
    .map((r) => ({
      variantId: r.variant_id, productId: r.product_id, name: r.product_name, sizeLabel: r.has_sizes ? r.label : null, left: r.stock_qty,
    }));
}

const lowStockHandler = {
  async build(job) {
    const [{ schoolInfo, schoolName }, { rows: [settings] }] = await Promise.all([
      schoolOf(job.school),
      db.query(shopQueries.selectSettings, [job.school]),
    ]);
    const row = settings || DEFAULTS;
    if (row.low_stock_alerts === false) return { skip: 'Low-stock emails are off' };
    const mark = lowMarkOf(row);
    const sizes = await sizesNow(job, mark);
    if (sizes.length === 0) return { skip: 'Nothing is low any more' };
    const shopName = displayNameOf(row, schoolName);
    const one = sizes.length === 1;
    const subject = one
      ? `Running low: ${sizeName(sizes[0])} (${sizes[0].left === 0 ? 'sold out' : `${sizes[0].left} left`})`
      : `${sizes.length} sizes are running low`;
    const list = sizes.map((x) => (
      `<a href="${escapeHtml(staffProductUrl(x.productId))}" target="_blank" style="font-weight:600;">${escapeHtml(sizeName(x))}</a> · ${escapeHtml(leftWords(x.left))}`
    )).join('<br>');
    return {
      message: render({
        to: job.recipient_email,
        school: job.school,
        schoolInfo,
        schoolName,
        subject,
        heading: one ? 'A size is running low' : subject,
        preheader: one ? `${sizeName(sizes[0])}: ${leftWords(sizes[0].left)}.` : `${sizes.length} sizes in ${shopName} are running low.`,
        signed: false,
        content: [
          paragraph(one
            ? `An order just took this size to ${mark} or fewer left in <strong>${escapeHtml(shopName)}</strong>.`
            : `An order just took these sizes to ${mark} or fewer left in <strong>${escapeHtml(shopName)}</strong>.`),
          paragraph(list),
          button('Open stock', staffStockUrl()),
          paragraph(`You hear about a size again only after its stock goes back above ${mark}. Change this in Shop settings.`, { muted: true, size: 13 }),
        ],
      }),
      sentContent: { subject, orderId: job.subject_id, sizes: sizes.map((x) => ({ variantId: x.variantId, left: x.left })) },
    };
  },
};

/** "Paid" / "To pay $12.00" / "Part paid, $5.00 to pay", for the summary's lines. */
function summaryPayment(row) {
  const payment = officeView.paymentOf(row);
  const owed = officeView.balanceOf(row);
  if (payment === 'to_pay') return `To pay ${formatCents(owed)}`;
  if (payment === 'part_paid') return `Part paid, ${formatCents(owed)} to pay`;
  return officeView.PAYMENT_LABELS[payment];
}

const summaryHandler = {
  async build(job) {
    const ids = Array.isArray(job.payload?.orderIds) ? job.payload.orderIds : [];
    const { rows } = ids.length
      ? await db.query(officeQ.selectOrders, [job.school, Boolean(job.payload?.livemode), null, null, null, null, ids.length, ids, null, null, null])
      : { rows: [] };
    // Oldest first; none cancelled since.
    const orders = rows.filter((r) => r.status !== 'cancelled').sort((a, b) => a.order_number - b.order_number);
    if (orders.length === 0) return { skip: 'No orders left to tell about' };
    const [{ schoolInfo, schoolName }, { rows: [settings] }] = await Promise.all([
      schoolOf(job.school),
      db.query(shopQueries.selectSettings, [job.school]),
    ]);
    const shopName = displayNameOf(settings || DEFAULTS, schoolName);
    const total = orders.reduce((s, o) => s + o.total_cents, 0);
    const n = orders.length;
    const since = job.payload?.since ? new Date(job.payload.since) : null;
    const until = job.payload?.until ? new Date(job.payload.until) : new Date();
    const when = !since || until - since <= 25 * 3600 * 1000 ? 'today' : `since ${dayOf(since)}`;
    const subject = `${n} new ${n === 1 ? 'order' : 'orders'} ${when}: ${formatCents(total)}`;
    const list = orders.map((o) => {
      const row = officeView.toRow(o);
      const parts = [row.buyerName, row.forWhom ? `for ${row.forWhom}` : null, row.itemsSummary, summaryPayment(o)].filter(Boolean);
      return `<a href="${escapeHtml(staffOrderUrl(o.order_id))}" target="_blank" style="font-weight:600;">#${o.order_number}</a> · ${parts.map(escapeHtml).join(' · ')}`;
    }).join('<br>');
    return {
      message: render({
        to: job.recipient_email,
        school: job.school,
        schoolInfo,
        schoolName,
        subject,
        heading: `${n} new ${n === 1 ? 'order' : 'orders'}`,
        preheader: `${shopName}: ${n} new ${n === 1 ? 'order' : 'orders'}, ${formatCents(total)}.`,
        signed: false,
        content: [
          paragraph(`New orders in <strong>${escapeHtml(shopName)}</strong> ${escapeHtml(when)}, ${escapeHtml(formatCents(total))} in all.`),
          paragraph(list),
          button('Open orders', staffOrdersUrl()),
        ],
      }),
      sentContent: { subject, orderIds: orders.map((o) => o.order_id), totalCents: total },
    };
  },
};

module.exports = {
  KINDS,
  queueOrderEmails,
  queueLowStock,
  queueReady,
  queueReceivedAgain,
  queueCancelled,
  queueReminder,
  queueSummary,
  receivedHandler,
  placedHandler,
  readyHandler,
  cancelledHandler,
  reminderHandler,
  summaryHandler,
  lowStockHandler,
  paymentLine,
  gettingIt,
  staffOrderUrl,
  staffOrdersUrl,
  staffProductUrl,
  staffStockUrl,
};
