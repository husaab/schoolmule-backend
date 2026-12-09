// services/shop/lifecycle.js
//
// What happens to a shop order after it is placed, as the ledger and the
// payments worker see it (services/shop/ledgerSource.js registers these):
//
//   paid      money (or a waiver) is on its charge: an order waiting for its
//             card payment becomes `new`, its history says `paid`, and its
//             two emails are queued, in the same transaction. Those emails
//             are the family's receipt, so the ledger sends none. The
//             office's low-stock email goes now too, for the sizes the order
//             took to the low mark when it was placed.
//   unpaid    an order nothing was paid on is cancelled in one place
//             (cancelUnpaidOrder): a card order not paid by pay_by (reason
//             `unpaid`), a pay-at-the-office order whose hold ran out
//             (`hold_expired`), or one the office cancels (`office`,
//             services/shop/fulfilment.js). No new Stripe page can open
//             while it runs; the open one is closed first, and checked once
//             more, so a payment can never land on a cancelled order. Then
//             its stock comes back, its history says `cancelled`, and its
//             charge is deleted (no money moved, so the ledger keeps
//             nothing; the order keeps its own lines and totals). A card
//             order is cancelled silently; the others email the family
//             (unless the office says not to).
//   refunded  a full refund of its charge (here or in the school's Stripe
//             Dashboard) cancels the order (`refunded`), keeping its charge;
//             its stock comes back only when the office ticked "Put the
//             items back in stock". A partial refund is only written to the
//             history.
//   hourly    the payments worker's hourly pass: one reminder two days
//             before an unpaid pay-at-the-office order's hold runs out, the
//             hold's expiry, and the daily summary when it is due.

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const officeQ = require('../../queries/shopOffice.queries');
const chargeQueries = require('../../queries/charges.queries');
const accountQueries = require('../../queries/payments.queries');
const charges = require('../payments/charges');
const outbox = require('../email/outbox');
const orderEmails = require('./orderEmails');
const dailySummary = require('./dailySummary');
const { inTransaction } = require('./common');

/** How long a card order holds its stock: as long as Stripe's page stays open. */
const HOLD_MINUTES = charges.CHECKOUT_MINUTES;
/** Stripe's page must stay open at least 30 minutes; a minute more for its clock. */
const MIN_PAGE_SECONDS = 31 * 60;
/** Stripe's `expired` can come a little before our clock says the time is up. */
const GRACE_MINUTES = 2;
const ORDER_CANCELLED = "This order was cancelled because it wasn't paid in time. Nothing was charged.";
const CANCELLED_BY_SCHOOL = 'The school cancelled this order. Nothing was charged.';
/** The family's answer when a cancelled order's page is asked for a payment. */
const cancelledMessage = (reason) => (reason === 'office' ? CANCELLED_BY_SCHOOL : ORDER_CANCELLED);

/** The same lock charges.openCheckout takes, so no Stripe page opens for the charge meanwhile. */
const PAGE_LOCK = 'SELECT pg_advisory_xact_lock(hashtextextended($1, 0))';

const orderOf = async (orderId, conn = db) => (await conn.query(q.selectOrderById, [orderId])).rows[0] || null;

/**
 * The ledger's `onPaid` (inside the payment's transaction).
 * @returns {{ replacesReceipt: boolean }} true when the order's own emails went in its place
 */
async function onPaid(tx, charge) {
  if (!charge.shop_order_id) return {};
  const { rows: [order] } = await tx.query(q.markPaid, [charge.shop_order_id]);
  if (!order) return {};
  await tx.query(q.insertOrderEvent, [order.order_id, 'paid', JSON.stringify({ amountPaidCents: charge.amount_paid_cents }), null]);
  await orderEmails.queueOrderEmails(tx, order);
  const { rows: [placedEvent] } = await tx.query(q.selectPlacedEvent, [order.order_id]);
  await orderEmails.queueLowStock(tx, order, placedEvent?.detail?.lowStock);
  logger.info({ school: order.school, orderId: order.order_id, orderNumber: order.order_number }, 'Shop: order paid');
  return { replacesReceipt: true };
}

/**
 * Closes the family's open Stripe page for the order's charge.
 * @returns 'closed' (none is open now), 'paid' (it turned out paid: recorded),
 *   or 'kept' (Stripe couldn't be reached; try again later)
 */
async function closePage(order, client) {
  const { rows: [charge] } = await db.query(
    'SELECT charge_id, school, livemode, checkout_session_id FROM charges WHERE charge_id = $1',
    [order.charge_id],
  );
  if (!charge || !charge.checkout_session_id) return 'closed';
  if (!client || client.livemode !== charge.livemode) return 'kept';
  const { rows: [account] } = await db.query(accountQueries.selectAccount, [charge.school, charge.livemode]);
  if (!account) {
    logger.warn({ orderId: order.order_id, chargeId: charge.charge_id }, 'Shop: an unpaid order’s school has no Stripe account to close its page on');
    return 'closed';
  }
  let session;
  try {
    session = await client.retrieveCheckoutSession(account.stripe_account_id, charge.checkout_session_id);
    if (session.status === 'open') {
      try {
        await client.expireCheckoutSession(account.stripe_account_id, session.id);
        session = { ...session, status: 'expired' };
      } catch (error) {
        // Paid a moment ago, or Stripe is out of reach: look once more.
        session = await client.retrieveCheckoutSession(account.stripe_account_id, session.id);
        if (session.status === 'open') throw error;
      }
    }
  } catch (error) {
    logger.warn({ orderId: order.order_id, chargeId: charge.charge_id, err: error.message }, 'Shop: could not close an unpaid order’s payment page; will try again');
    return 'kept';
  }
  if (session.status === 'complete') {
    await charges.fulfillSession({ client, accountId: account.stripe_account_id, session });
    return 'paid';
  }
  await db.query(chargeQueries.clearCheckout, [charge.charge_id, charge.checkout_session_id]);
  return 'closed';
}

/**
 * Gives back what the order still holds of each counted size (stock
 * movement `reason`, the order's id). Items already handed over stay with
 * the family unless `includeHandedOver`. A size no longer counted gets
 * nothing back. A bundle's items (its `part` lines) are sizes like any
 * other; the bundle's own line holds no stock.
 * @returns how many items went back
 */
async function returnHeldStock(tx, o, { reason, includeHandedOver = false, userId = null }) {
  const { rows: held } = await tx.query(q.selectHeldStock, [o.order_id]);
  if (held.length === 0) return 0;
  let open = null;
  if (!includeHandedOver) {
    const { rows: lines } = await tx.query(q.selectOrderLines, [o.order_id]);
    open = new Map();
    for (const l of lines) {
      if (l.variant_id && l.kind !== 'bundle') open.set(l.variant_id, (open.get(l.variant_id) || 0) + l.quantity - l.handed_over_qty);
    }
  }
  let returned = 0;
  for (const h of held) {
    const quantity = open ? Math.min(h.quantity, open.get(h.variant_id) || 0) : h.quantity;
    if (quantity <= 0) continue;
    const { rows: [after] } = await tx.query(q.returnStock, [h.variant_id, quantity]);
    if (!after) continue;
    await tx.query(q.insertOrderMovement, [o.school, h.variant_id, quantity, after.stock_qty, reason, o.order_id, userId]);
    returned += quantity;
  }
  return returned;
}

/**
 * The cancellation itself, inside the caller's transaction, the order's row
 * locked (`o`): its stock back (when `restock`), its status, the family's
 * email (when `notify`), its history, and its charge deleted unless
 * `keepCharge` (a refunded order keeps the money's record).
 */
async function cancelIn(tx, o, {
  reason, movement, restock = true, includeHandedOver = false, note = null, userId = null, notify = false, keepCharge = false,
}) {
  const restocked = restock ? await returnHeldStock(tx, o, { reason: movement, includeHandedOver, userId }) : 0;
  await tx.query(q.cancelOrder, [o.order_id, reason, note, userId]);
  const emailed = notify ? (await orderEmails.queueCancelled(tx, o)) > 0 : false;
  await tx.query(q.insertOrderEvent, [o.order_id, 'cancelled', JSON.stringify({
    reason, restocked, emailed, ...(note ? { note } : {}),
  }), userId]);
  if (!keepCharge && o.charge_id) await tx.query(chargeQueries.deleteCharge, [o.charge_id]);
  return { restocked, emailed };
}

/**
 * Cancels an order nothing was paid on: the one place that does. In one
 * transaction holding the charge's checkout lock: the open Stripe page
 * closed (and looked at once more), the charge checked for money (any
 * payment that stands, of any kind), the order checked (`allowed` statuses,
 * then `ensure(tx, o)`), then cancelIn.
 * @returns 'cancelled'; 'paid_page' (the open page turned out paid: recorded);
 *   'paid' (money is on it); 'stripe' (its page couldn't be closed: try
 *   again); or 'changed' (it no longer applies)
 */
async function cancelUnpaidOrder(order, {
  reason, movement, allowed, ensure = null, client = charges.clientOrNull(), restock = true, note = null, userId = null, notify = false,
}) {
  return inTransaction(async (tx) => {
    if (order.charge_id) {
      await tx.query(PAGE_LOCK, [`checkout:${order.charge_id}`]);
      const page = await closePage(order, client);
      if (page === 'paid') return 'paid_page';
      if (page === 'kept') return 'stripe';
      // The charge first, then the order: the order a payment locks them in.
      const { rows: [c] } = await tx.query(officeQ.lockCharge, [order.charge_id]);
      if (c) {
        if (c.status !== 'unpaid' || c.amount_paid_cents > 0) return 'paid';
        if (c.checkout_session_id) return 'stripe';
        const { rows: [{ n }] } = await tx.query(officeQ.countStandingPayments, [c.charge_id]);
        if (n > 0) return 'paid';
      }
    }
    const { rows: [o] } = await tx.query(q.lockOrder, [order.order_id]);
    if (!o || !allowed.includes(o.status) || o.charge_id !== order.charge_id) return 'changed';
    if (ensure && !(await ensure(tx, o))) return 'changed';
    await cancelIn(tx, o, { reason, movement, restock, note, userId, notify });
    return 'cancelled';
  });
}

/**
 * Cancels a card order that wasn't paid in time.
 * `onlyIfDue`: only once pay_by has passed (Stripe's expiry of the page).
 * @returns 'cancelled' | 'paid' (it was paid after all) | 'kept'
 */
async function cancelUnpaid(orderId, { client = charges.clientOrNull(), onlyIfDue = false } = {}) {
  const order = await orderOf(orderId);
  if (!order || order.status !== 'awaiting_payment' || order.method !== 'card') return 'kept';
  const due = async (conn) => Boolean((await conn.query(q.isOverdue, [order.order_id, GRACE_MINUTES])).rows[0]?.overdue);
  if (onlyIfDue && !(await due(db))) return 'kept';
  const result = await cancelUnpaidOrder(order, {
    reason: 'unpaid', movement: 'expire', allowed: ['awaiting_payment'], client, ensure: onlyIfDue ? (tx) => due(tx) : null,
  });
  if (result === 'cancelled') logger.info({ school: order.school, orderId: order.order_id, orderNumber: order.order_number }, 'Shop: unpaid card order cancelled');
  if (result === 'cancelled') return 'cancelled';
  return result === 'paid_page' ? 'paid' : 'kept';
}

/**
 * The payments worker's five-minute pass: every card order of this Stripe
 * mode past its time. One failing does not stop the rest.
 * @returns how many were cancelled
 */
async function sweep({ client }) {
  const { rows } = await db.query(q.selectOverdueOrders, [client.livemode]);
  let cancelled = 0;
  for (const { order_id: orderId } of rows) {
    try {
      if (await cancelUnpaid(orderId, { client }) === 'cancelled') cancelled += 1;
    } catch (error) {
      logger.warn({ orderId, err: error.message }, 'Shop: could not cancel an unpaid order; will try again');
    }
  }
  return cancelled;
}

// ─── The hold on unpaid pay-at-the-office orders ─────────────────────

/** An unpaid pay-at-the-office order past its hold, cancelled and its family emailed. */
async function expireHold(orderId, { client }) {
  const order = await orderOf(orderId);
  if (!order || order.method !== 'office' || !['new', 'ready'].includes(order.status)) return 'changed';
  const result = await cancelUnpaidOrder(order, {
    reason: 'hold_expired',
    movement: 'expire',
    allowed: ['new', 'ready'],
    client,
    notify: true,
    ensure: async (tx, o) => Boolean((await tx.query(officeQ.isHoldOver, [o.order_id])).rows[0]?.over),
  });
  if (result === 'cancelled') logger.info({ school: order.school, orderId, orderNumber: order.order_number }, 'Shop: unpaid office order cancelled, its hold ran out');
  return result;
}

/** The one reminder before an unpaid pay-at-the-office order's hold runs out. */
function remindHold(orderId) {
  return inTransaction(async (tx) => {
    const { rows: [o] } = await tx.query(q.lockOrder, [orderId]);
    if (!o) return false;
    const { rows: [claimed] } = await tx.query(officeQ.claimReminder, [orderId]);
    if (!claimed) return false;
    const queued = await orderEmails.queueReminder(tx, o);
    await tx.query(q.insertOrderEvent, [orderId, 'reminded', JSON.stringify({ holdUntil: o.hold_until, emailed: queued > 0 }), null]);
    return true;
  });
}

/**
 * Unpaid pay-at-the-office orders of this Stripe mode: those past their hold
 * are cancelled, then those within two days of it are reminded. Only orders
 * that are new or ready with nothing paid and nothing handed over; anything
 * else is left for the office. One failing does not stop the rest.
 */
async function holdPass({ client }) {
  let expired = 0;
  let reminded = 0;
  const { rows: over } = await db.query(officeQ.selectExpiredHolds, [client.livemode]);
  for (const { order_id: orderId } of over) {
    try {
      if (await expireHold(orderId, { client }) === 'cancelled') expired += 1;
    } catch (error) {
      logger.warn({ orderId, err: error.message }, 'Shop: could not cancel an office order past its hold; will try again');
    }
  }
  const { rows: due } = await db.query(officeQ.selectDueReminders, [client.livemode]);
  for (const { order_id: orderId } of due) {
    try {
      if (await remindHold(orderId)) reminded += 1;
    } catch (error) {
      logger.warn({ orderId, err: error.message }, 'Shop: could not remind a family about an office order; will try again');
    }
  }
  if (expired + reminded > 0) outbox.kick();
  return { expired, reminded };
}

/**
 * The payments worker's hourly pass: the hold, then the daily summary when
 * it is due. One failing does not stop the other.
 */
async function hourly({ client, now = new Date() }) {
  const done = { expired: 0, reminded: 0, summaries: 0 };
  try {
    Object.assign(done, await holdPass({ client }));
  } catch (error) {
    logger.error({ err: error }, 'Shop: the hold pass failed');
  }
  try {
    done.summaries = await dailySummary.sendDue({ livemode: client.livemode, now });
  } catch (error) {
    logger.error({ err: error }, 'Shop: the daily summary pass failed');
  }
  return done;
}

// ─── Refunds ─────────────────────────────────────────────────────────

/**
 * The ledger's `onRefunded`, inside the refund's transaction (the charge is
 * already recomputed and locked). A new refund is written to the history; a
 * full one cancels the order (`refunded`), its stock back only when the
 * office asked (`restock`), the items handed over included (they came back).
 */
async function onRefunded(tx, charge, { restock = false, newRefund = false, amountCents = 0, userId = null } = {}) {
  if (!charge.shop_order_id) return;
  const { rows: [o] } = await tx.query(q.lockOrder, [charge.shop_order_id]);
  if (!o) return;
  const full = charge.status === 'refunded';
  if (newRefund) {
    await tx.query(q.insertOrderEvent, [o.order_id, 'refunded', JSON.stringify({ amountCents, full }), userId]);
  }
  if (!full) return;
  if (o.status !== 'cancelled') {
    const { restocked } = await cancelIn(tx, o, {
      reason: 'refunded', movement: 'refund', restock, includeHandedOver: true, userId, keepCharge: true,
    });
    logger.info({ school: o.school, orderId: o.order_id, orderNumber: o.order_number, restocked }, 'Shop: refunded order cancelled');
  } else if (restock && o.cancel_reason === 'refunded') {
    // Stripe's own report of the refund got here first (without the tick).
    await returnHeldStock(tx, o, { reason: 'refund', includeHandedOver: true, userId });
  }
}

// ─── The family's payment page ───────────────────────────────────────

/** The ledger's `beforeCheckout`: no new Stripe page for an order that is cancelled or out of time. */
async function beforeCheckout(charge) {
  if (!charge.shop_order_id) return;
  const order = await orderOf(charge.shop_order_id);
  if (!order) return;
  const late = order.status === 'awaiting_payment' && order.pay_by && new Date(order.pay_by).getTime() <= Date.now();
  if (order.status === 'cancelled' || late) throw new charges.ChargeError(cancelledMessage(order.cancel_reason), 409, 'ORDER_CANCELLED');
}

/**
 * The ledger's `checkoutExpiresAt`: a card order's page closes when its hold
 * ends, or as soon after as Stripe allows (30 minutes from opening).
 */
async function checkoutExpiresAt(charge) {
  if (!charge.shop_order_id) return null;
  const order = await orderOf(charge.shop_order_id);
  if (!order || order.status !== 'awaiting_payment' || !order.pay_by) return null;
  return Math.max(Math.floor(new Date(order.pay_by).getTime() / 1000), Math.floor(Date.now() / 1000) + MIN_PAGE_SECONDS);
}

/** The ledger's `onExpired`: the charge's current page expired. Cancels only once the order's time is up. */
async function onExpired({ charge, client }) {
  if (!charge.shop_order_id) return;
  await cancelUnpaid(charge.shop_order_id, { client, onlyIfDue: true });
}

module.exports = {
  onPaid,
  onExpired,
  onRefunded,
  cancelUnpaid,
  cancelUnpaidOrder,
  expireHold,
  remindHold,
  holdPass,
  hourly,
  sweep,
  beforeCheckout,
  checkoutExpiresAt,
  cancelledMessage,
  HOLD_MINUTES,
  ORDER_CANCELLED,
  CANCELLED_BY_SCHOOL,
  GRACE_MINUTES,
};
