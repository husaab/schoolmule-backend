// services/shop/orders.js
//
// Placing an order (POST /api/shop/public/:schoolSlug/orders). In one
// transaction: who may order, every line priced from the catalogue, the
// stock taken, the order's number, the order with its lines and history,
// and its charge in the ledger with the same lines. Any failure rolls all
// of it back.
//
// Rules this module keeps:
//   - The family's total must be the server's (expectedTotalCents), or
//     nothing is saved and the fresh quote comes back (CART_CHANGED).
//   - Stock is taken with one "subtract if enough" update per size, sizes
//     by id, so two orders can't wait on each other; the one that loses is
//     told before paying (OUT_OF_STOCK). Each counted size writes a stock
//     movement (reason `order`, the order's id).
//   - A repeated request with the same clientKey answers with the first
//     order (200) instead of making a second.
//   - Card orders wait for their payment (awaiting_payment, pay_by an hour
//     from now) and open Stripe's page at once; pay-at-the-office orders are
//     `new` at once, held for the shop's hold days, and emailed at once.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const chargeQueries = require('../../queries/charges.queries');
const shopQueries = require('../../queries/shop.queries');
const charges = require('../payments/charges');
const emails = require('../payments/emails');
const { EMAIL_RE } = require('../payments/guardians');
const { displayNameOf } = require('./settings');
const { settingsOf } = require('./storefront');
const { priceCart, cleanItems } = require('./pricing');
const orderEmails = require('./orderEmails');
const { HOLD_MINUTES } = require('./lifecycle');
const { orderTitle } = require('./orderView');
const {
  ShopError, inTransaction, plain, isUuid,
} = require('./common');

const MESSAGES = Object.freeze({
  closed: "The shop isn't taking orders right now.",
  cartChanged: 'Something in your cart changed. Check it and place your order again.',
  outOfStock: 'Someone just bought the last of something in your cart.',
  signInAgain: 'Sign in again to say which child this is for.',
  notYourChild: "That child isn't linked to your account at this school.",
  noWayToPay: "That way of paying isn't available. Choose another.",
  fulfilment: "Choose how you'd like to get your order.",
  method: "Choose how you'd like to pay.",
  studentName: "Add the student's name so the school knows who it's for.",
  emptyCart: 'Your cart is empty.',
  clientKey: 'Something went wrong with this order. Reload the page and try again.',
});

/** Required text, trimmed and without HTML, 1 to `max` characters. */
function required(value, max, { empty, tooLong }) {
  const text = plain(value);
  if (!text) throw new ShopError(400, empty);
  if (text.length > max) throw new ShopError(400, tooLong);
  return text;
}

/** Optional text, trimmed and without HTML, at most `max` characters; empty is null. */
function optional(value, max, tooLong) {
  const text = plain(value);
  if (text.length > max) throw new ShopError(400, tooLong);
  return text || null;
}

/** What the family typed, checked. The items are checked by pricing.cleanItems. */
function cleanOrder(body, settings) {
  const buyer = body.buyer && typeof body.buyer === 'object' ? body.buyer : {};
  const name = required(buyer.name, 120, { empty: 'Add your name.', tooLong: 'Keep your name to 120 characters.' });
  const email = plain(buyer.email).toLowerCase();
  if (!email || email.length > 254 || !EMAIL_RE.test(email)) throw new ShopError(400, 'Add your email address so the school can send your receipt.');
  const phone = optional(buyer.phone, 30, 'Keep the phone number to 30 characters.');
  const note = optional(body.note, 500, 'Keep the note to 500 characters.');
  const offered = (body.fulfilment === 'pickup' && settings.offer_pickup) || (body.fulfilment === 'send_home' && settings.offer_send_home);
  if (!offered) throw new ShopError(400, MESSAGES.fulfilment);
  if (!['card', 'office'].includes(body.method)) throw new ShopError(400, MESSAGES.method);
  if (!Array.isArray(body.items) || body.items.length === 0) throw new ShopError(400, MESSAGES.emptyCart);
  return {
    buyer: { name, email, phone },
    note,
    fulfilment: body.fulfilment,
    method: body.method,
    items: cleanItems(body.items, { withStudents: true }),
    ui: body.ui === 'embedded' ? 'embedded' : 'hosted',
    expectedTotalCents: body.expectedTotalCents,
  };
}

/** A guest's student: a name (required) and a grade (optional). */
function cleanStudent(student) {
  const s = student && typeof student === 'object' ? student : {};
  return {
    name: required(s.name, 120, { empty: MESSAGES.studentName, tooLong: "Keep the student's name to 120 characters." }),
    grade: optional(s.grade, 20, 'Keep the grade to 20 characters.'),
  };
}

/**
 * The child each line is for: one of the signed-in parent's children at
 * this school, or none. A parent with exactly one child has every line for
 * that child unless it says otherwise.
 */
function assignChildren(items, { parent, children }) {
  const byId = new Map(children.map((c) => [c.studentId, c]));
  return items.map((item) => {
    if (item.studentId) {
      if (!parent) throw new ShopError(401, MESSAGES.signInAgain, 'SIGN_IN_AGAIN');
      const child = isUuid(item.studentId) ? byId.get(item.studentId) : null;
      if (!child) throw new ShopError(403, MESSAGES.notYourChild);
      return { ...item, child };
    }
    return { ...item, child: children.length === 1 ? children[0] : null };
  });
}

/** Stripe's payment for a card order, or null when it can't be opened just now (the order page tries again). */
async function openPayment(chargeId, { client, ui }) {
  try {
    const opened = await charges.openCheckout(chargeId, { client, ui });
    return {
      clientSecret: opened.clientSecret,
      stripeAccountId: opened.clientSecret ? opened.stripeAccountId : null,
      url: opened.url,
    };
  } catch (error) {
    // Refused (the order's time is up) is expected; anything else is Stripe failing.
    if (error instanceof charges.ChargeError && error.status < 500) logger.info({ chargeId, code: error.code }, 'Shop: no Stripe payment for this order');
    else logger.error({ err: error, chargeId }, 'Shop: could not open Stripe’s payment for an order');
    return null;
  }
}

/** PlacedOrder. */
const placed = (order, payment) => ({
  orderNumber: order.order_number,
  token: order.public_token,
  payPath: `/pay/${order.public_token}`,
  method: order.method,
  payment,
});

/** The answer for an order placed already with this clientKey: the same order (its payment opened again if it still waits for one). */
async function repeatAnswer(order, { ui }) {
  const waiting = order.method === 'card' && order.status === 'awaiting_payment' && order.charge_id;
  const payment = waiting ? await openPayment(order.charge_id, { client: charges.clientOrNull(), ui }) : null;
  return { status: 200, data: placed(order, payment) };
}

const byVariantId = (a, b) => (a.row.variant_id < b.row.variant_id ? -1 : a.row.variant_id > b.row.variant_id ? 1 : 0);

/** Everything the order saves, inside its transaction. */
async function saveOrder(tx, { school, settings, viewer, clean, guestStudent, parent, pay, clientKey }) {
  // A second request with the same key waits here for the first, then answers with its order.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`shop-order:${school.school_code}:${clientKey}`]);
  const { rows: [existing] } = await tx.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
  if (existing) return { existing };

  const priced = await priceCart(tx, { school: school.school_code, settings, viewer, items: clean.items });
  if (!priced.quote.canOrder || priced.quote.totalCents !== clean.expectedTotalCents) {
    throw new ShopError(409, MESSAGES.cartChanged, 'CART_CHANGED', { quote: priced.quote });
  }

  const orderId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const taken = [];
  for (const line of [...priced.lines].sort(byVariantId)) {
    const { rows: [after] } = await tx.query(q.takeStock, [line.row.variant_id, line.quote.quantity]);
    if (!after) throw new ShopError(409, MESSAGES.outOfStock, 'OUT_OF_STOCK');
    if (after.stock_qty != null) taken.push({ variantId: line.row.variant_id, quantity: line.quote.quantity, left: after.stock_qty });
  }
  // The number sequence lives on the settings row, made on first use.
  await tx.query(shopQueries.ensureSettings, [school.school_code]);
  const { rows: [number] } = await tx.query(q.takeOrderNumber, [school.school_code]);

  const lines = priced.lines.map((l, i) => ({ ...l, child: clean.items[i].child }));
  const card = clean.method === 'card';
  const livemode = pay.client ? pay.client.livemode : false;
  const { quote } = priced;
  const { rows: [order] } = await tx.query(q.insertOrder, [
    orderId, school.school_code, livemode, number.order_number, token, clientKey, card ? 'awaiting_payment' : 'new', clean.method,
    clean.fulfilment, clean.buyer.name, clean.buyer.email, clean.buyer.phone, parent ? parent.userId : null,
    guestStudent ? guestStudent.name : null, guestStudent ? guestStudent.grade : null, clean.note, settings.tax_mode,
    quote.subtotalCents, quote.taxCents, quote.totalCents, card ? HOLD_MINUTES : null, card ? null : settings.hold_days,
  ]);
  for (const t of taken) {
    await tx.query(q.insertOrderMovement, [school.school_code, t.variantId, -t.quantity, t.left, 'order', orderId, null]);
  }

  // The charge: one child when every line is for the same one; nothing about a child goes to Stripe.
  const childIds = [...new Set(lines.map((l) => l.child?.studentId || null))];
  const { rows: [charge] } = await tx.query(chargeQueries.insertShopCharge, [
    school.school_code, livemode, orderId, childIds.length === 1 ? childIds[0] : null, clean.buyer.email,
    orderTitle(displayNameOf(settings, school.name), order.order_number), 'cad', quote.totalCents, quote.taxCents,
    card ? 'card' : 'offline', pay.account?.payment_account_id || null, token,
  ]);
  await tx.query(q.setOrderCharge, [orderId, charge.charge_id]);

  for (const [i, l] of lines.entries()) {
    const sizeLabel = l.row.has_sizes ? l.row.label : null;
    await tx.query(q.insertOrderLine, [
      orderId, l.row.product_id, l.row.variant_id, l.row.product_name, sizeLabel, l.row.thumb_path, l.unitPriceCents,
      l.quote.quantity, l.quote.amountCents, l.tax.taxCents, l.tax.taxName, l.tax.taxRateMilli, l.tax.taxIncluded,
      l.child?.studentId || null, l.child?.name || null, i,
    ]);
    await tx.query(chargeQueries.insertLine, charges.lineParams(charge.charge_id, {
      itemId: null,
      label: sizeLabel ? `${l.row.product_name} · ${sizeLabel}` : l.row.product_name,
      ...l.tax,
      amountCents: l.quote.amountCents,
      quantity: l.quote.quantity,
      unitAmountCents: l.unitPriceCents,
      imagePath: l.row.thumb_path,
    }, i));
  }
  await tx.query(q.insertOrderEvent, [orderId, 'placed', JSON.stringify({
    method: clean.method, totalCents: quote.totalCents, items: lines.reduce((n, l) => n + l.quote.quantity, 0),
  }), null]);
  if (!card) await orderEmails.queueOrderEmails(tx, order);
  return { order: { ...order, charge_id: charge.charge_id }, charge };
}

/**
 * POST /api/shop/public/:schoolSlug/orders.
 * `school` { school_code, name, slug }; `parent` the signed-in parent's token
 * (or null) and `children` theirs at this school this year.
 * @returns {{ status: 201|200, data: PlacedOrder }}
 */
async function placeOrder({ school, body = {}, parent = null, children = [] }) {
  const clientKey = String(body.clientKey || '');
  if (!isUuid(clientKey)) throw new ShopError(400, MESSAGES.clientKey);
  const ui = body.ui === 'embedded' ? 'embedded' : 'hosted';
  const { rows: [first] } = await db.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
  if (first) return repeatAnswer(first, { ui });

  const settings = await settingsOf(school.school_code);
  if (!settings.is_open) throw new ShopError(403, MESSAGES.closed, 'SHOP_CLOSED');
  const clean = cleanOrder(body, settings);
  const signedIn = Boolean(parent) && children.length > 0;
  clean.items = assignChildren(clean.items, { parent, children });
  const guestStudent = signedIn ? null : cleanStudent(body.student);

  const pay = await charges.availability(school.school_code);
  if ((clean.method === 'card' && !pay.online) || (clean.method === 'office' && !settings.allow_offline)) {
    throw new ShopError(409, MESSAGES.noWayToPay, 'PAYMENTS_UNAVAILABLE');
  }

  const viewer = { signedIn };
  let saved;
  try {
    saved = await inTransaction((tx) => saveOrder(tx, {
      school, settings, viewer, clean, guestStudent, parent: signedIn ? parent : null, pay, clientKey,
    }));
  } catch (error) {
    // The same key placed an order at the same moment: that one is the answer.
    const { rows: [raced] } = await db.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
    if (raced) return repeatAnswer(raced, { ui });
    if (error instanceof ShopError && error.code === 'OUT_OF_STOCK') {
      error.data = { quote: (await priceCart(db, { school: school.school_code, settings, viewer, items: clean.items })).quote };
    }
    throw error;
  }
  if (saved.existing) return repeatAnswer(saved.existing, { ui });

  const { order, charge } = saved;
  logger.info({
    school: school.school_code, orderId: order.order_id, orderNumber: order.order_number, method: order.method, totalCents: order.total_cents,
  }, 'Shop: order placed');
  if (order.method === 'office') {
    emails.kick();
    return { status: 201, data: placed(order, null) };
  }
  return { status: 201, data: placed(order, await openPayment(charge.charge_id, { client: pay.client, ui })) };
}

module.exports = { placeOrder, cleanOrder, MESSAGES };
