// services/shop/fulfilment.js
//
// What the office does to a shop order (slice 3, /api/shop/orders/...):
// mark it ready (and email the family) or move it back to new, hand items
// over line by line, swap a size, keep a note, record cash or a cheque,
// cancel an unpaid order, and send an email again. Each answers with the
// order as it now stands (officeOrders.detail).
//
// Rules this module keeps:
//   - Marking ready, handing over, swapping, cancelling and recording a
//     payment each lock the order's row for the change, so two people at
//     once can't both win: the second sees what the first did. Recording a
//     payment and cancelling lock the charge first, then the order (the
//     order a payment locks them in).
//   - Handing over keeps, per line, how many of its quantity were handed
//     over, when and by whom. Every line in full makes the order Handed
//     over; taking one back from there returns it to Ready.
//   - A swap is to another size of the same product at the same unit price,
//     in stock or not counted, of a line with nothing handed over yet. The
//     new size's stock is taken and the old one's given back (movements
//     `swap`, sizes in id order); the order's line and its charge's line take
//     the new size's name.
//   - Cancelling goes through lifecycle.cancelUnpaidOrder (reason `office`):
//     an order with money on it is refused (PAID).
//   - Recording a payment goes through the ledger (charges.recordOfflineIn),
//     whose receipt goes to the family (to the order's email: none for a
//     counter order without one), for up to what is still owed.
//   - From the hand-out screen (shop.handout, services/shop/handout.js) an
//     order that isn't paid can't be handed over (NOT_PAID); the office can.
//   - A bundle (slice 7) is handed over on its items' lines (`part`); its own
//     line can't be ticked (IS_A_BUNDLE "Tick the bundle's items.") and counts
//     the whole bundles its parts make (the fewest any item has handed over,
//     in bundles). An item of a bundle swaps to another combination of the
//     same product, in stock or not counted, whatever its price (the bundle
//     carries the price); the bundle's own line can't be swapped.
//   - A discounted line (slice 8) swaps by the same rule, on ordinary unit
//     prices; one that had a staff price also needs the same staff price
//     (officeOrders.samePriceAs). What was paid and what came off stay as
//     they were: the line's amounts and its charge line's are not touched.

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const officeQ = require('../../queries/shopOffice.queries');
const charges = require('../payments/charges');
const { balanceCents } = require('../payments/chargeStatus');
const { formatCents } = require('../payments/paymentField');
const outbox = require('../email/outbox');
const orderEmails = require('./orderEmails');
const lifecycle = require('./lifecycle');
const officeOrders = require('./officeOrders');
const {
  ShopError, inTransaction, optionalText, isUuid,
} = require('./common');

const {
  livemodeOf, NOT_FOUND, LINE_NOT_FOUND, samePriceAs,
} = officeOrders;
const MAX_BULK = 100;
const MAX_OFFICE_NOTE = 1000;
const MAX_CANCEL_NOTE = 500;

const MESSAGES = Object.freeze({
  notNew: 'Only a new order can be marked ready.',
  notReady: 'Only a ready order can go back to new.',
  cancelled: 'This order was cancelled.',
  tooMany: "That's more than were ordered.",
  differentPrice: 'That size has a different price. Refund this one and place a new order.',
  outOfStock: 'That size is sold out.',
  sameSize: "It's already that size.",
  handedOver: "This item has been handed over, so it can't be swapped.",
  paid: 'This order has been paid. Refund it in Finance → Payments; a full refund cancels the order.',
  nothingOwed: 'There is nothing left to pay on this order.',
  tooMuch: (owed) => `That's more than is still owed. They owe ${formatCents(owed)}.`,
  notSentYet: "This order hasn't been marked ready yet.",
  sizeNotFound: "That size wasn't found.",
  sayWhich: 'Say which items were handed over.',
  sayHowMany: 'Say how many of each item were handed over.',
  chooseEmail: 'Choose which email to send again.',
  chooseKind: 'Choose cash, cheque or other.',
  amount: 'Enter an amount of $0.01 or more.',
  chooseOrders: 'Choose at least one order.',
  tooManyOrders: `Choose up to ${MAX_BULK} orders at a time.`,
  stripe: 'Stripe could not complete that. Please try again in a moment.',
  changed: 'That changed just now. Please try again.',
  notPaid: 'Not paid yet. The office takes payment.',
  noEmail: "There's no email address on this order.",
  tickTheItems: "Tick the bundle's items.",
  swapAnItem: "Swap one of the bundle's items instead.",
});

const refuse = {
  cancelled: () => new ShopError(409, MESSAGES.cancelled, 'CANCELLED'),
  notFound: () => new ShopError(404, NOT_FOUND),
};

/** The order's row, locked, if the office sees it; 404 otherwise. */
async function lockVisible(tx, school, orderId, livemode) {
  if (!isUuid(orderId)) throw refuse.notFound();
  const { rows: [o] } = await tx.query(officeQ.lockOrder, [orderId, school, livemode]);
  if (!o) throw refuse.notFound();
  return o;
}

/** The order (unlocked), if the office sees it; 404 otherwise. */
async function visible(school, orderId, livemode) {
  if (!isUuid(orderId)) throw refuse.notFound();
  const { rows: [o] } = await db.query(officeQ.selectOrder, [orderId, school, livemode]);
  if (!o) throw refuse.notFound();
  return o;
}

/**
 * Runs `change(tx, o)` with the order locked, kicks the outbox when it
 * queued email, and answers the order as it now stands (`answer`, the
 * office's ShopOrderDetail unless said).
 */
async function changeOrder({
  school, orderId, change, answer = officeOrders.detail,
}) {
  const livemode = livemodeOf();
  const result = await inTransaction(async (tx) => change(tx, await lockVisible(tx, school, orderId, livemode)));
  if (result?.emailed) outbox.kick();
  return answer(school, orderId);
}

/** Is the order's charge paid in full (or waived)? Read inside the hand-over, the order locked. */
async function isPaid(tx, o) {
  if (!o.charge_id) return false;
  const { rows: [c] } = await tx.query(officeQ.selectChargeFacts, [o.charge_id]);
  return Boolean(c) && balanceCents({ amountCents: c.amount_cents, amountPaidCents: c.amount_paid_cents, status: c.status }) === 0;
}

const event = (tx, orderId, kind, detail, user) => tx.query(q.insertOrderEvent, [orderId, kind, JSON.stringify(detail || {}), user?.userId || null]);

/** Marks a new order ready (the order locked), and queues the family's email once. */
async function markReady(tx, o, { notify, user }) {
  await tx.query(officeQ.setReady, [o.order_id]);
  const emailed = notify ? (await orderEmails.queueReady(tx, o)) > 0 : false;
  await event(tx, o.order_id, 'ready', { emailed }, user);
  return { emailed };
}

/** POST /orders/:orderId/ready { notify? } */
async function ready({ school, orderId, body = {}, user }) {
  const notify = body.notify !== false;
  return changeOrder({
    school,
    orderId,
    change: (tx, o) => {
      if (o.status === 'cancelled') throw refuse.cancelled();
      if (o.status !== 'new') throw new ShopError(409, MESSAGES.notNew, 'NOT_NEW');
      return markReady(tx, o, { notify, user });
    },
  });
}

/** POST /orders/:orderId/back-to-new */
async function backToNew({ school, orderId, user }) {
  return changeOrder({
    school,
    orderId,
    change: async (tx, o) => {
      if (o.status === 'cancelled') throw refuse.cancelled();
      if (o.status !== 'ready') throw new ShopError(409, MESSAGES.notReady, 'NOT_READY');
      await tx.query(officeQ.setNew, [o.order_id]);
      await event(tx, o.order_id, 'back_to_new', {}, user);
    },
  });
}

/** The counts asked for: { lineId → handedOver }, checked for shape (not yet against the order). */
function handOverRequest(body) {
  if (body.all === true) return { all: true, wanted: new Map() };
  if (!Array.isArray(body.lines) || body.lines.length === 0) throw new ShopError(400, MESSAGES.sayWhich);
  const wanted = new Map();
  for (const entry of body.lines) {
    if (!entry || typeof entry !== 'object' || !Number.isInteger(entry.handedOver) || entry.handedOver < 0) {
      throw new ShopError(400, MESSAGES.sayHowMany);
    }
    if (!isUuid(entry.lineId)) throw new ShopError(404, LINE_NOT_FOUND);
    wanted.set(entry.lineId.toLowerCase(), entry.handedOver);
  }
  return { all: false, wanted };
}

const lineFacts = (l, from, to) => ({ lineId: l.line_id, name: l.product_name, sizeLabel: l.variant_label || null, from, to });

const isBundleLine = (l) => l.kind === 'bundle';

/**
 * How many whole bundles a bundle line's parts make, given each line's count
 * handed over (`counts`: lineId → count): the fewest of any item, in bundles.
 */
function bundlesHandedOver(bundleLine, lines, counts) {
  const parts = lines.filter((l) => l.parent_line_id === bundleLine.line_id);
  if (parts.length === 0 || bundleLine.quantity <= 0) return counts.get(bundleLine.line_id) || 0;
  return Math.min(...parts.map((p) => {
    const perBundle = Math.max(1, Math.round(p.quantity / bundleLine.quantity));
    return Math.floor((counts.get(p.line_id) || 0) / perBundle);
  }));
}

/**
 * Every line handed over in full at once, inside the caller's transaction
 * (`o` the order's row; a counter order taken away at once): the same
 * history as handing over from the office.
 */
async function handOverAllIn(tx, o, user) {
  const { rows: lines } = await tx.query(q.selectOrderLines, [o.order_id]);
  const up = lines.filter((l) => !isBundleLine(l) && l.handed_over_qty < l.quantity).map((l) => lineFacts(l, l.handed_over_qty, l.quantity));
  if (up.length === 0) return;
  await tx.query(q.handOverAllLines, [o.order_id, user?.userId || null]);
  await event(tx, o.order_id, 'handed_over', { lines: up, all: true }, user);
  await tx.query(officeQ.setHandedOver, [o.order_id]);
}

/**
 * PUT /orders/:orderId/handed-over { lines: [{ lineId, handedOver }] } or { all: true }.
 * `onlyIfPaid` (the hand-out screen): refused with NOT_PAID unless the order is paid; `answer` as changeOrder.
 */
async function handOver({
  school, orderId, body = {}, user, onlyIfPaid = false, answer,
}) {
  const { all, wanted } = handOverRequest(body);
  return changeOrder({
    school,
    orderId,
    answer,
    change: async (tx, o) => {
      if (o.status === 'cancelled') throw refuse.cancelled();
      if (onlyIfPaid && !(await isPaid(tx, o))) throw new ShopError(409, MESSAGES.notPaid, 'NOT_PAID');
      const { rows: lines } = await tx.query(q.selectOrderLines, [o.order_id]);
      const byId = new Map(lines.map((l) => [l.line_id, l]));
      for (const [lineId, n] of wanted) {
        const line = byId.get(lineId);
        if (!line) throw new ShopError(404, LINE_NOT_FOUND);
        if (isBundleLine(line)) throw new ShopError(400, MESSAGES.tickTheItems, 'IS_A_BUNDLE');
        if (n > line.quantity) throw new ShopError(409, MESSAGES.tooMany, 'TOO_MANY');
      }
      const up = [];
      const down = [];
      const counts = new Map(lines.map((l) => [l.line_id, l.handed_over_qty]));
      for (const line of lines) {
        if (isBundleLine(line)) continue;
        const next = all ? line.quantity : wanted.get(line.line_id);
        if (next === undefined || next === line.handed_over_qty) continue;
        await tx.query(officeQ.setLineHandedOver, [line.line_id, next, user?.userId || null]);
        (next > line.handed_over_qty ? up : down).push(lineFacts(line, line.handed_over_qty, next));
        counts.set(line.line_id, next);
      }
      // A bundle's own line: the whole bundles its items make now.
      for (const line of lines.filter(isBundleLine)) {
        const next = bundlesHandedOver(line, lines, counts);
        if (next === line.handed_over_qty) continue;
        await tx.query(officeQ.setLineHandedOver, [line.line_id, next, user?.userId || null]);
        counts.set(line.line_id, next);
      }
      if (up.length === 0 && down.length === 0) return null;
      if (up.length) await event(tx, o.order_id, 'handed_over', { lines: up, all }, user);
      if (down.length) await event(tx, o.order_id, 'handed_back', { lines: down }, user);
      const full = lines.every((l) => counts.get(l.line_id) === l.quantity);
      if (full && o.status !== 'handed_over') await tx.query(officeQ.setHandedOver, [o.order_id]);
      else if (!full && o.status === 'handed_over') await tx.query(officeQ.setBackToReady, [o.order_id]);
      return null;
    },
  });
}

/** POST /orders/:orderId/swap { lineId, variantId } */
async function swap({ school, orderId, body = {}, user }) {
  if (!isUuid(body.lineId)) throw new ShopError(404, LINE_NOT_FOUND);
  if (!isUuid(body.variantId)) throw new ShopError(404, MESSAGES.sizeNotFound);
  const lineId = body.lineId.toLowerCase();
  const variantId = body.variantId.toLowerCase();
  return changeOrder({
    school,
    orderId,
    change: async (tx, o) => {
      if (o.status === 'cancelled') throw refuse.cancelled();
      const { rows: lines } = await tx.query(q.selectOrderLines, [o.order_id]);
      const line = lines.find((l) => l.line_id === lineId);
      if (!line) throw new ShopError(404, LINE_NOT_FOUND);
      if (isBundleLine(line)) throw new ShopError(409, MESSAGES.swapAnItem, 'IS_A_BUNDLE');
      if (line.handed_over_qty > 0) throw new ShopError(409, MESSAGES.handedOver, 'HANDED_OVER');
      if (variantId === line.variant_id) throw new ShopError(409, MESSAGES.sameSize, 'SAME_SIZE');
      const { rows: [target] } = await tx.query(officeQ.selectVariant, [variantId, school]);
      if (!target || target.is_hidden || !target.has_sizes || target.product_id !== line.product_id) {
        throw new ShopError(404, MESSAGES.sizeNotFound);
      }
      // An item of a bundle has no price of its own: the bundle's is the same whatever its size.
      const part = line.kind === 'part';
      const { rows: [from] } = line.variant_id ? await tx.query(officeQ.selectVariant, [line.variant_id, school]) : { rows: [] };
      if (!samePriceAs(line, target, from)) throw new ShopError(409, MESSAGES.differentPrice, 'DIFFERENT_PRICE');

      // The new size takes the line's quantity; the old one gets back what the order holds of it. Sizes in id order.
      const { rows: held } = await tx.query(q.selectHeldStock, [o.order_id]);
      const heldOld = line.variant_id ? Math.min(held.find((h) => h.variant_id === line.variant_id)?.quantity || 0, line.quantity) : 0;
      const steps = [{ variantId: target.variant_id, delta: -line.quantity }];
      if (heldOld > 0) steps.push({ variantId: line.variant_id, delta: heldOld });
      steps.sort((a, b) => (a.variantId < b.variantId ? -1 : 1));
      for (const step of steps) {
        if (step.delta < 0) {
          const { rows: [after] } = await tx.query(q.takeStock, [step.variantId, -step.delta]);
          if (!after) throw new ShopError(409, MESSAGES.outOfStock, 'OUT_OF_STOCK');
          if (after.stock_qty != null) {
            await tx.query(q.insertOrderMovement, [o.school, step.variantId, step.delta, after.stock_qty, 'swap', o.order_id, user?.userId || null]);
          }
        } else {
          const { rows: [after] } = await tx.query(q.returnStock, [step.variantId, step.delta]);
          if (after) await tx.query(q.insertOrderMovement, [o.school, step.variantId, step.delta, after.stock_qty, 'swap', o.order_id, user?.userId || null]);
        }
      }
      await tx.query(officeQ.swapLine, [line.line_id, target.variant_id, target.label]);
      // The charge has the bundle's line only: an item of a bundle has none to rename.
      if (o.charge_id && !part) await tx.query(officeQ.relabelChargeLine, [o.charge_id, line.sort_order, `${line.product_name} · ${target.label}`]);
      await event(tx, o.order_id, 'swapped', {
        lineId: line.line_id, name: line.product_name, from: line.variant_label || null, to: target.label,
      }, user);
    },
  });
}

/** PUT /orders/:orderId/note { officeNote } (empty clears it) */
async function setNote({ school, orderId, body = {}, user }) {
  const text = optionalText(body.officeNote, MAX_OFFICE_NOTE, `Keep the office note to ${MAX_OFFICE_NOTE.toLocaleString('en-CA')} characters.`);
  return changeOrder({
    school,
    orderId,
    change: async (tx, o) => {
      if ((o.office_note || null) === text) return;
      await tx.query(officeQ.setOfficeNote, [o.order_id, text]);
      await event(tx, o.order_id, 'note', { cleared: !text }, user);
    },
  });
}

/** POST /orders/:orderId/payment { kind, amountCents?, note? }: cash, a cheque or other, through the ledger. */
async function recordPayment({ school, orderId, body = {}, user }) {
  if (!charges.OFFLINE_KINDS.has(body.kind)) throw new ShopError(400, MESSAGES.chooseKind);
  if (body.amountCents != null && (!Number.isInteger(body.amountCents) || body.amountCents < 1)) throw new ShopError(400, MESSAGES.amount);
  const livemode = livemodeOf();
  const order = await visible(school, orderId, livemode);
  if (order.status === 'cancelled' || !order.charge_id) throw refuse.cancelled();
  const result = await inTransaction(async (tx) => {
    // The charge first, then the order: the order a payment locks them in.
    const { rows: [c] } = await tx.query(officeQ.lockCharge, [order.charge_id]);
    const o = await lockVisible(tx, school, orderId, livemode);
    if (o.status === 'cancelled' || !c) throw refuse.cancelled();
    const owed = balanceCents({ amountCents: c.amount_cents, amountPaidCents: c.amount_paid_cents, status: c.status });
    if (owed <= 0) throw new ShopError(409, MESSAGES.nothingOwed, 'NOTHING_OWED');
    const amount = body.amountCents ?? owed;
    if (amount > owed) throw new ShopError(409, MESSAGES.tooMuch(owed), 'TOO_MUCH', { owedCents: owed });
    // The receipt goes to the order's email; a counter order without one emails nobody.
    const recorded = await charges.recordOfflineIn(tx, {
      school, livemode, chargeId: c.charge_id, kind: body.kind, amountCents: amount, note: body.note, user, sendReceipt: Boolean(o.buyer_email),
    });
    await event(tx, o.order_id, 'payment_recorded', { kind: body.kind, amountCents: amount }, user);
    return recorded;
  });
  outbox.kick();
  const after = result.charge;
  if (balanceCents({ amountCents: after.amount_cents, amountPaidCents: after.amount_paid_cents, status: after.status }) === 0) {
    await charges.closeOpenCheckout(result.before, charges.clientOrNull());
  }
  logger.info({ school, orderId, userId: user?.userId, kind: body.kind }, 'Shop: payment recorded at the office');
  return officeOrders.detail(school, orderId);
}

/** POST /orders/:orderId/cancel { note?, restock?, notify? }: an order with nothing paid. */
async function cancel({ school, orderId, body = {}, user }) {
  const note = optionalText(body.note, MAX_CANCEL_NOTE, `Keep the note to ${MAX_CANCEL_NOTE} characters.`);
  const order = await visible(school, orderId, livemodeOf());
  if (order.status === 'cancelled') throw refuse.cancelled();
  const result = await lifecycle.cancelUnpaidOrder(order, {
    reason: 'office',
    movement: 'cancel',
    allowed: ['new', 'ready', 'handed_over'],
    restock: body.restock !== false,
    notify: body.notify !== false,
    note,
    userId: user?.userId || null,
  });
  if (result === 'paid' || result === 'paid_page') throw new ShopError(409, MESSAGES.paid, 'PAID');
  if (result === 'stripe') throw new ShopError(502, MESSAGES.stripe, 'STRIPE_RETRY');
  if (result !== 'cancelled') {
    const now = await visible(school, orderId, livemodeOf());
    if (now.status === 'cancelled') throw refuse.cancelled();
    throw new ShopError(409, MESSAGES.changed, 'CONFLICT');
  }
  outbox.kick();
  logger.info({ school, orderId, userId: user?.userId }, 'Shop: order cancelled by the office');
  return officeOrders.detail(school, orderId);
}

/** POST /orders/:orderId/resend { kind: 'received' | 'ready' }: the email again, whatever was sent before. */
async function resend({ school, orderId, body = {}, user }) {
  const { kind } = body;
  if (kind !== 'received' && kind !== 'ready') throw new ShopError(400, MESSAGES.chooseEmail);
  const livemode = livemodeOf();
  await inTransaction(async (tx) => {
    const o = await lockVisible(tx, school, orderId, livemode);
    if (o.status === 'cancelled' || !o.charge_id) throw refuse.cancelled();
    if (!o.buyer_email) throw new ShopError(409, MESSAGES.noEmail, 'NO_EMAIL');
    if (kind === 'ready' && !(o.ready_at && ['ready', 'handed_over'].includes(o.status))) {
      throw new ShopError(409, MESSAGES.notSentYet, 'NOT_SENT_YET');
    }
    if (kind === 'ready') await orderEmails.queueReady(tx, o, { again: true });
    else await orderEmails.queueReceivedAgain(tx, o);
    const emailKind = kind === 'ready' ? orderEmails.KINDS.ready : orderEmails.KINDS.received;
    await event(tx, o.order_id, 'email_sent', { kind: emailKind, to: o.buyer_email, resent: true }, user);
  });
  outbox.kick();
  return { sent: true };
}

/** POST /orders/bulk/ready { orderIds, notify? }: each new order of these marked ready; the rest skipped. */
async function bulkReady({ school, body = {}, user }) {
  const { orderIds } = body;
  if (!Array.isArray(orderIds) || orderIds.length === 0) throw new ShopError(400, MESSAGES.chooseOrders);
  if (orderIds.length > MAX_BULK) throw new ShopError(400, MESSAGES.tooManyOrders);
  const notify = body.notify !== false;
  const livemode = livemodeOf();
  let readyCount = 0;
  let skipped = 0;
  for (const id of [...new Set(orderIds.map((x) => String(x)))]) {
    if (!isUuid(id)) {
      skipped += 1;
      continue;
    }
    const done = await inTransaction(async (tx) => {
      const { rows: [o] } = await tx.query(officeQ.lockOrder, [id, school, livemode]);
      if (!o || o.status !== 'new') return false;
      await markReady(tx, o, { notify, user });
      return true;
    });
    if (done) readyCount += 1;
    else skipped += 1;
  }
  if (readyCount > 0) outbox.kick();
  return { ready: readyCount, skipped };
}

module.exports = {
  ready, backToNew, handOver, handOverAllIn, swap, setNote, recordPayment, cancel, resend, bulkReady, MESSAGES,
};
