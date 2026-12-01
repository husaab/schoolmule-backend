// services/shop/orderEmails.js
//
// The emails about a shop order, sent through the email outbox in the
// school's voice:
//   shop_order_received  to the buyer: what they ordered, how it was or will
//                        be paid, how they get it, and a link to the order
//   shop_order_new       to everyone with the `shop` permission and the
//                        shop's extra addresses: a new order to get ready
//
// Both are queued together, once per order (the dedupe key is the order),
// when a card order is paid or at once for a pay-at-the-office order. An
// order that expired unpaid gets neither. Rows hold ids only; each email is
// built from the order (its own copy of the lines) and its charge when it
// is sent. A sent email is written to the order's history (email_sent).
//
// In this slice the office's email goes for every order, whatever the
// shop's notify setting says (the daily summary comes with slice 3).

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const chargeQueries = require('../../queries/charges.queries');
const schoolQueries = require('../../queries/school.queries');
const shopQueries = require('../../queries/shop.queries');
const outbox = require('../email/outbox');
const { schoolSender } = require('../email/senderIdentity');
const { recipientEmails } = require('../access/recipients');
const {
  renderEmail, schoolBrand, paragraph, button, facts, signOff, schoolContact, escapeHtml, multiline,
} = require('../../templates/emailLayout');
const { getSchoolName } = require('../../utils/schoolUtils');
const { formatCents } = require('../payments/paymentField');
const { balanceCents } = require('../payments/chargeStatus');
const { paidWith } = require('../payments/emails');
const tax = require('../payments/tax');
const { DEFAULTS, displayNameOf } = require('./settings');
const { lineLabel, childrenNamed } = require('./orderView');

const KINDS = Object.freeze({ received: 'shop_order_received', placed: 'shop_order_new' });
const SUBJECT_TYPE = 'shop_order';

const orderUrl = (token) => `${process.env.FRONTEND_URL || ''}/pay/${token}`;

/** "Tuesday, December 8", school time. */
const dayOf = (value) => new Date(value).toLocaleDateString('en-CA', { timeZone: 'America/Toronto', weekday: 'long', month: 'long', day: 'numeric' });

// ─── Queueing ─────────────────────────────────────────────────────────

/**
 * Both emails for an order, inside the caller's transaction: the buyer's,
 * and one for each address the office gets them at.
 * @returns how many rows were added
 */
async function queueOrderEmails(tx, order) {
  const { rows: [settings] } = await tx.query(shopQueries.selectSettings, [order.school]);
  const office = [...new Set([
    ...(await recipientEmails(order.school, 'shop')),
    ...((settings || DEFAULTS).notify_extra_emails || []),
  ].map((e) => String(e).trim().toLowerCase()).filter(Boolean))];
  const base = { school: order.school, subjectType: SUBJECT_TYPE, subjectId: order.order_id, priority: 2 };
  return outbox.enqueue(tx, [
    { ...base, kind: KINDS.received, recipientEmail: order.buyer_email, dedupeKey: `shop:received:${order.order_id}` },
    ...office.map((email) => ({ ...base, kind: KINDS.placed, recipientEmail: email, dedupeKey: `shop:new:${order.order_id}` })),
  ]);
}

// ─── Building (when sent) ─────────────────────────────────────────────

async function load(job) {
  const { rows: [order] } = await db.query(q.selectOrderById, [job.subject_id]);
  if (!order) return null;
  const [{ rows: lines }, { rows: [settings] }, schoolInfo, { rows: [charge] }, { rows: payments }, { rows: [taxRow] }] = await Promise.all([
    db.query(q.selectOrderLines, [order.order_id]),
    db.query(shopQueries.selectSettings, [order.school]),
    db.query(schoolQueries.selectSchoolByCode, [order.school]).then((r) => r.rows[0] || null).catch((error) => {
      logger.warn({ err: error, school: order.school }, 'School lookup failed for a shop order email');
      return null;
    }),
    order.charge_id ? db.query('SELECT * FROM charges WHERE charge_id = $1', [order.charge_id]) : { rows: [] },
    order.charge_id ? db.query(chargeQueries.selectPayments, [order.charge_id]) : { rows: [] },
    db.query('SELECT tax_number FROM payment_settings WHERE school = $1', [order.school]),
  ]);
  const schoolName = (schoolInfo && schoolInfo.name) || getSchoolName(order.school);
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
  };
}

/** "2 × Polo shirt, navy · Youth M (for Aisha)  $56.00", one per line. */
const itemsHtml = (lines, { amounts = true } = {}) => lines.map((l) => {
  const child = l.student_name ? ` (for ${escapeHtml(l.student_name)})` : '';
  const amount = amounts ? ` &nbsp;${escapeHtml(formatCents(l.amount_cents))}` : '';
  return `${l.quantity} × ${escapeHtml(lineLabel(l))}${child}${amount}`;
}).join('<br>');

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

/** "Paid by Visa ending 4242" / "To pay at the office by Tuesday, December 8: $61.02". */
function paymentLine(ctx) {
  const { order, charge, payments } = ctx;
  if (!charge) return null;
  const owed = balanceCents({ amountCents: charge.amount_cents, amountPaidCents: charge.amount_paid_cents, status: charge.status });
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

/** How they get it: the pickup note, or "It will be sent home with Aisha." */
function gettingIt(ctx) {
  if (ctx.order.fulfilment === 'send_home') {
    const who = studentWords(ctx);
    return who ? `It will be sent home with ${who}.` : 'It will be sent home with your child.';
  }
  return ctx.settings.pickup_note || 'Pick it up at the school office.';
}

function message({ job, ctx, subject, heading, preheader, content, signed = true }) {
  const html = renderEmail({
    brand: schoolBrand(ctx.schoolInfo, ctx.schoolName),
    heading,
    preheader,
    content: [...content, signed ? signOff(ctx.schoolName) : ''].join(''),
    footer: schoolContact(ctx.schoolInfo, ctx.schoolName),
  });
  return {
    ...schoolSender({ school: ctx.order.school, schoolInfo: ctx.schoolInfo, role: 'messages' }),
    to: [job.recipient_email],
    subject,
    html,
  };
}

/** The email went: the order's history says so. */
const historyAfterSend = (job) => () => db.query(q.insertOrderEvent, [
  job.subject_id, 'email_sent', JSON.stringify({ kind: job.kind, to: job.recipient_email }), null,
]);

const receivedHandler = {
  async build(job) {
    const ctx = await load(job);
    if (!ctx) return { skip: 'Order removed' };
    if (ctx.order.status === 'cancelled' || !ctx.charge) return { skip: 'Order cancelled' };
    const { order } = ctx;
    const subject = `Your order #${order.order_number} from ${ctx.shopName}`;
    const taxes = taxRows(ctx.lines);
    return {
      message: message({
        job, ctx, subject,
        heading: `Order #${order.order_number} received`,
        preheader: `${ctx.shopName} has your order #${order.order_number}: ${formatCents(order.total_cents)}.`,
        content: [
          paragraph(`Thank you, ${escapeHtml(order.buyer_name)}. <strong>${escapeHtml(ctx.shopName)}</strong> has your order.`),
          facts([
            ['Items', itemsHtml(ctx.lines)],
            ['Subtotal', escapeHtml(formatCents(order.subtotal_cents))],
            ...taxes.added,
            ['Total', `<strong>${escapeHtml(formatCents(order.total_cents))}</strong>`],
            ...taxes.included,
            ['Payment', escapeHtml(paymentLine(ctx))],
            [order.fulfilment === 'pickup' ? 'Pickup' : 'Delivery', multiline(gettingIt(ctx))],
            ['Order', escapeHtml(`#${order.order_number}`)],
            ['Tax no.', ctx.taxNumber ? escapeHtml(ctx.taxNumber) : null],
          ]),
          button('See your order', orderUrl(order.public_token)),
        ],
      }),
      sentContent: { subject, orderId: order.order_id, orderNumber: order.order_number, totalCents: order.total_cents },
      afterSend: historyAfterSend(job),
    };
  },
};

/** "Aisha K. (Grade 5)" for a guest; the children named on the lines for a parent. */
function forWhom(ctx) {
  const { order } = ctx;
  if (order.student_name) return order.student_grade ? `${order.student_name} (Grade ${order.student_grade})` : order.student_name;
  const names = childrenNamed(ctx.lines);
  return names.length ? names.join(', ') : null;
}

const placedHandler = {
  async build(job) {
    const ctx = await load(job);
    if (!ctx) return { skip: 'Order removed' };
    if (ctx.order.status === 'cancelled' || !ctx.charge) return { skip: 'Order cancelled' };
    const { order } = ctx;
    const count = ctx.lines.reduce((n, l) => n + l.quantity, 0);
    const subject = `New order #${order.order_number}: ${count} ${count === 1 ? 'item' : 'items'}, ${formatCents(order.total_cents)}`;
    const owed = balanceCents({ amountCents: ctx.charge.amount_cents, amountPaidCents: ctx.charge.amount_paid_cents, status: ctx.charge.status });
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
            ['Total', escapeHtml(formatCents(order.total_cents))],
            ['Getting it', order.fulfilment === 'pickup' ? 'Pickup at the office' : 'Sent home with the student'],
            ['Note', order.note ? multiline(order.note) : null],
            ['Payment', escapeHtml(paid)],
          ]),
        ],
      }),
      sentContent: { subject, orderId: order.order_id, orderNumber: order.order_number, totalCents: order.total_cents },
      afterSend: historyAfterSend(job),
    };
  },
};

module.exports = {
  KINDS, queueOrderEmails, receivedHandler, placedHandler, paymentLine, gettingIt,
};
