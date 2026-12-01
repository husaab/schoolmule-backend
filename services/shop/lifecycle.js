// services/shop/lifecycle.js
//
// What happens to a shop order after it is placed, as the ledger sees it
// (services/shop/ledgerSource.js registers these with the ledger):
//
//   paid      money (or a waiver) is on its charge: an order waiting for its
//             card payment becomes `new`, its history says `paid`, and its
//             two emails are queued, in the same transaction. Those emails
//             are the family's receipt, so the ledger sends none.
//   unpaid    a card order not paid by pay_by is cancelled (cancelUnpaid):
//             its Stripe page is closed first, and checked once more, so a
//             payment can never land on a cancelled order; then its stock
//             comes back (movement `expire`), its history says `cancelled`,
//             and its charge is deleted (no money moved, so the ledger keeps
//             nothing; the order keeps its own lines and totals). Nothing is
//             emailed.
//
// cancelUnpaid runs from Stripe's `expired` event for the charge's current
// page, from the payments worker's five-minute sweep, and when the family's
// link is opened after the time is up.

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const chargeQueries = require('../../queries/charges.queries');
const accountQueries = require('../../queries/payments.queries');
const charges = require('../payments/charges');
const orderEmails = require('./orderEmails');
const { inTransaction } = require('./common');

/** How long a card order holds its stock: as long as Stripe's page stays open. */
const HOLD_MINUTES = charges.CHECKOUT_MINUTES;
/** Stripe's page must stay open at least 30 minutes; a minute more for its clock. */
const MIN_PAGE_SECONDS = 31 * 60;
/** Stripe's `expired` can come a little before our clock says the time is up. */
const GRACE_MINUTES = 2;
const ORDER_CANCELLED = "This order was cancelled because it wasn't paid in time. Nothing was charged.";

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

/** In one transaction: the stock back, the order cancelled, its charge deleted. False when it no longer applies. */
function cancelNow(order, { onlyIfDue }) {
  return inTransaction(async (tx) => {
    // The charge first, then the order: the order a payment locks them in.
    if (order.charge_id) {
      const { rows: [c] } = await tx.query(
        'SELECT charge_id, status, amount_paid_cents, checkout_session_id FROM charges WHERE charge_id = $1 FOR UPDATE',
        [order.charge_id],
      );
      if (c) {
        if (c.status !== 'unpaid' || c.amount_paid_cents > 0 || c.checkout_session_id) return false;
        const { rows: [{ n }] } = await tx.query(chargeQueries.countPayments, [c.charge_id]);
        if (n > 0) return false;
      }
    }
    const { rows: [o] } = await tx.query(q.lockOrder, [order.order_id]);
    if (!o || o.status !== 'awaiting_payment') return false;
    if (onlyIfDue) {
      const { rows: [due] } = await tx.query(q.isOverdue, [o.order_id, GRACE_MINUTES]);
      if (!due?.overdue) return false;
    }
    const { rows: taken } = await tx.query(q.selectTakenStock, [o.order_id]);
    for (const t of taken) {
      const { rows: [after] } = await tx.query(q.returnStock, [t.variant_id, t.quantity]);
      if (after) await tx.query(q.insertOrderMovement, [o.school, t.variant_id, t.quantity, after.stock_qty, 'expire', o.order_id]);
    }
    await tx.query(q.cancelOrder, [o.order_id, 'unpaid']);
    await tx.query(q.insertOrderEvent, [o.order_id, 'cancelled', JSON.stringify({ reason: 'unpaid' }), null]);
    if (o.charge_id) await tx.query(chargeQueries.deleteCharge, [o.charge_id]);
    return true;
  });
}

/**
 * Cancels a card order that wasn't paid in time: the one place that does.
 * `onlyIfDue`: only once pay_by has passed (Stripe's expiry of the page).
 * @returns 'cancelled' | 'paid' (it was paid after all) | 'kept'
 */
async function cancelUnpaid(orderId, { client = charges.clientOrNull(), onlyIfDue = false } = {}) {
  const order = await orderOf(orderId);
  if (!order || order.status !== 'awaiting_payment' || order.method !== 'card') return 'kept';
  if (onlyIfDue) {
    const { rows: [due] } = await db.query(q.isOverdue, [order.order_id, GRACE_MINUTES]);
    if (!due?.overdue) return 'kept';
  }
  if (order.charge_id) {
    const page = await closePage(order, client);
    if (page !== 'closed') return page;
  }
  const done = await cancelNow(order, { onlyIfDue });
  if (done) logger.info({ school: order.school, orderId: order.order_id, orderNumber: order.order_number }, 'Shop: unpaid card order cancelled');
  return done ? 'cancelled' : 'kept';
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

/** The ledger's `beforeCheckout`: no new Stripe page for an order that is cancelled or out of time. */
async function beforeCheckout(charge) {
  if (!charge.shop_order_id) return;
  const order = await orderOf(charge.shop_order_id);
  if (!order) return;
  const late = order.status === 'awaiting_payment' && order.pay_by && new Date(order.pay_by).getTime() <= Date.now();
  if (order.status === 'cancelled' || late) throw new charges.ChargeError(ORDER_CANCELLED, 409, 'ORDER_CANCELLED');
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
  onPaid, onExpired, cancelUnpaid, sweep, beforeCheckout, checkoutExpiresAt, HOLD_MINUTES, ORDER_CANCELLED, GRACE_MINUTES,
};
