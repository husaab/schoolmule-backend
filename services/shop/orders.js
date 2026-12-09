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
//   - Stock is taken with one "subtract if enough" update per size (its total
//     over the order's lines: one line per size and child since slice 6),
//     sizes by id, so two orders can't wait on each other; the one that loses
//     is told before paying (OUT_OF_STOCK). Each counted size writes a stock
//     movement (reason `order`, the order's id).
//   - A product limited per student or per family (slice 6) is counted again
//     inside the transaction, after the limits' locks (services/shop/limits.js,
//     taken before any stock row): of two orders at once for the same child
//     or family, the second counts the first and is refused (CART_CHANGED,
//     its quote saying LIMIT_REACHED).
//   - A repeated request with the same clientKey answers with the first
//     order (200) instead of making a second.
//   - Card orders wait for their payment (awaiting_payment, pay_by an hour
//     from now) and open Stripe's page at once; pay-at-the-office orders are
//     `new` at once, held for the shop's hold days, and emailed at once.
//   - An order that takes a counted size from above the school's low mark
//     to at or below it queues the office's low-stock email for those sizes,
//     in the same transaction (once per crossing: the next order starts at or
//     below the mark, so it crosses nothing until the stock goes back above).
//     A card order keeps them in its `placed` history (detail.lowStock), and
//     the email goes when it is paid (lifecycle.onPaid): the office hears
//     nothing of a card order before that.
//   - A bundle (slice 7) is one `bundle` line carrying the price and its tax
//     (the bundle's rate), and under it one `part` line per item (no price,
//     no tax, the item's count times the bundles) naming the chosen
//     combination. Stock is taken from those combinations, with every other
//     size, in the same one update per size in id order; low stock and sold
//     counts follow them. The charge has one line per item or bundle line
//     (its sort_order the order line's), none for the parts.
//   - Discounts (slice 8): every line is priced with its reductions
//     (pricing.js); its `amount_cents`, and its charge line's, is what is paid,
//     with its tax worked out on that, and `unit_price_cents` the ordinary
//     price. The order keeps the code (its id, and its text as it was), what
//     came off (all lines), and, in its `placed` history, what came off per
//     reason (`discounts`). A code the order names is checked again inside the
//     transaction under its lock (pricing.js, discountCodes.js): if it can't be
//     used now, nothing is saved and the fresh quote comes back
//     (CART_CHANGED), so two orders can't both take a code's last use.
//   - A staff member ordering as themselves (slice 8; signed in with a staff
//     account of the school, not in the parent view) needs no student: the
//     order is theirs (staff_user_id) and the office reads it as "Staff".
//
// Counter sales (slice 5, POST /api/shop/orders) go through the same
// saveOrder: the office sells to someone in front of them. The counter's
// pricing (pricing.js `counter`: open or closed, no families-only, no
// order-by date, no most per order, no grades or limits per student or
// family; stock still counts; slice 8: a code, "Staff price" ticked, and the
// sibling percent only when the order names more than one of a found
// family's children), always a
// pay-at-the-office order (channel 'counter', placed_by the staff member),
// and in the same transaction: cash, a cheque or other through the ledger
// (charges.recordOfflineIn), and "taking it now" handing every line over.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/shopOrders.queries');
const chargeQueries = require('../../queries/charges.queries');
const shopQueries = require('../../queries/shop.queries');
const charges = require('../payments/charges');
const emails = require('../payments/emails');
const { EMAIL_RE } = require('../payments/guardians');
const { formatCents } = require('../payments/paymentField');
const officeQ = require('../../queries/shopOffice.queries');
const { displayNameOf, lowMarkOf } = require('./settings');
const { settingsOf } = require('./storefront');
const {
  priceCart, cleanItems, resolveChildren, mergeByChild,
} = require('./pricing');
const orderEmails = require('./orderEmails');
const { HOLD_MINUTES } = require('./lifecycle');
const { orderTitle } = require('./orderView');
const officeOrders = require('./officeOrders');
const fulfilment = require('./fulfilment');
const discountCodes = require('./discountCodes');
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
  // At the counter
  forWhom: "Add who it's for.",
  counterEmpty: 'Add something to the order.',
  handover: 'Choose how they get it: now, picked up later, or sent home.',
  payment: "Choose how they're paying.",
  amount: 'Enter an amount of $0.01 or more.',
  badEmail: 'Check the email address, or leave it empty.',
  noCards: "Your school isn't taking card payments right now.",
  studentNotFound: "That student wasn't found.",
  tooMuch: (total) => `That's more than the total. It comes to ${formatCents(total)}.`,
  staffPrice: 'Say whether it is at the staff price.',
});

/** How the counter is paid: cash, a cheque or other now; a card on their phone; or later at the office. */
const OFFLINE_NOW = new Set(['cash', 'cheque', 'other']);
const COUNTER_PAYMENTS = new Set([...OFFLINE_NOW, 'card_link', 'later']);
const HANDOVERS = new Set(['now', 'pickup', 'send_home']);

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
    // Slice 8: the code as typed (checked when the cart is priced).
    code: body.code ?? null,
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
 * The child each line is for (pricing.resolveChildren, strict: 401 without a
 * parent, 403 for a child that isn't theirs), then one line per size and child.
 */
const assignChildren = (items, { parent, children }) => mergeByChild(resolveChildren(items, { parent, children, strict: true }));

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

/**
 * Each size the lines take, once, with its total: [{ row, quantity }] by
 * size id. A bundle takes nothing of its own: its items' combinations, each
 * its count times the bundles.
 */
function sizeTotals(lines) {
  const totals = new Map();
  const add = (row, quantity) => {
    const t = totals.get(row.variant_id) || { row, quantity: 0 };
    t.quantity += quantity;
    totals.set(row.variant_id, t);
  };
  for (const l of lines) {
    if (l.parts) for (const p of l.parts) add(p.row, p.perBundle * l.quote.quantity);
    else add(l.row, l.quote.quantity);
  }
  return [...totals.values()].sort((a, b) => (a.row.variant_id < b.row.variant_id ? -1 : a.row.variant_id > b.row.variant_id ? 1 : 0));
}

/** How many things the lines are (a bundle counts its items), for the history. */
const thingsOn = (lines) => lines.reduce((n, l) => n + (l.parts ? l.parts.reduce((m, p) => m + p.perBundle * l.quote.quantity, 0) : l.quote.quantity), 0);

/**
 * The sizes this order took from above the school's low mark to at or below
 * it (`taken`: the counted sizes, with what is left after), for the
 * low-stock email.
 */
function crossedLowMark(taken, mark) {
  return taken
    .filter((t) => t.left <= mark && t.left + t.quantity > mark)
    .map(({ variantId, productId, name, sizeLabel, left }) => ({
      variantId, productId, name, sizeLabel, left,
    }));
}

/** A counter payment of cash, a cheque or other can be the total or less (the rest is owed at the office). */
function checkCounterAmount(payment, totalCents) {
  if (!OFFLINE_NOW.has(payment.method)) return;
  if (payment.amountCents != null && payment.amountCents > totalCents) {
    throw new ShopError(409, MESSAGES.tooMuch(totalCents), 'TOO_MUCH', { owedCents: totalCents });
  }
}

/**
 * What a counter order does in its own transaction once it is saved: the
 * payment taken now (through the ledger; its receipt to the buyer's email,
 * none without one), then, for "they're taking it now", every line handed
 * over.
 */
async function finishAtCounter(tx, { order, charge, counter, livemode }) {
  const { user, payment } = counter;
  if (OFFLINE_NOW.has(payment.method)) {
    const amount = payment.amountCents ?? order.total_cents;
    await charges.recordOfflineIn(tx, {
      school: order.school, livemode, chargeId: charge.charge_id, kind: payment.method, amountCents: amount, note: payment.note,
      user, sendReceipt: Boolean(order.buyer_email),
    });
    await tx.query(q.insertOrderEvent, [order.order_id, 'payment_recorded', JSON.stringify({ kind: payment.method, amountCents: amount }), user.userId]);
  }
  if (counter.handover === 'now') await fulfilment.handOverAllIn(tx, order, user);
}

/**
 * Everything the order saves, inside its transaction. `counter` (a counter
 * sale) is { user, handover, payment, officeNote }; `family` the signed-in
 * parent's { parentId, children } (limits per student or family). Slice 8:
 * `discount` is { codeFamily, siblings } (pricing.priceCart's), and
 * `staffUserId` the staff member whose own order it is.
 */
async function saveOrder(tx, {
  school, settings, viewer, clean, guestStudent, parent, pay, clientKey, counter = null, family = null, discount = {}, staffUserId = null,
}) {
  // A second request with the same key waits here for the first, then answers with its order.
  await tx.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`shop-order:${school.school_code}:${clientKey}`]);
  const { rows: [existing] } = await tx.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
  if (existing) return { existing };

  const priced = await priceCart(tx, {
    school: school.school_code,
    settings,
    viewer,
    items: clean.items,
    counter: Boolean(counter),
    family,
    lockLimits: !counter,
    code: clean.code,
    codeFamily: discount.codeFamily || null,
    siblings: discount.siblings || [],
    lockCode: true,
  });
  // A code the order names must still apply (its last use may have just gone), like any change to the total.
  const codeRefused = Boolean(priced.quote.code && !priced.quote.code.applied);
  if (!priced.quote.canOrder || codeRefused || priced.quote.totalCents !== clean.expectedTotalCents) {
    throw new ShopError(409, MESSAGES.cartChanged, 'CART_CHANGED', { quote: priced.quote });
  }
  if (counter) checkCounterAmount(counter.payment, priced.quote.totalCents);
  const staffId = counter ? counter.user.userId : null;

  const orderId = crypto.randomUUID();
  const token = crypto.randomUUID();
  const taken = [];
  for (const { row, quantity } of sizeTotals(priced.lines)) {
    const { rows: [after] } = await tx.query(q.takeStock, [row.variant_id, quantity]);
    if (!after) throw new ShopError(409, MESSAGES.outOfStock, 'OUT_OF_STOCK');
    if (after.stock_qty != null) {
      taken.push({
        variantId: row.variant_id,
        quantity,
        left: after.stock_qty,
        productId: row.product_id,
        name: row.product_name,
        sizeLabel: row.has_sizes ? row.label : null,
      });
    }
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
    counter ? 'counter' : 'online', staffId, counter ? counter.officeNote : null,
    priced.codeRow ? priced.codeRow.code_id : null, priced.codeRow ? priced.codeRow.code : null, quote.discountCents, staffUserId,
  ]);
  for (const t of taken) {
    await tx.query(q.insertOrderMovement, [school.school_code, t.variantId, -t.quantity, t.left, 'order', orderId, staffId]);
  }

  // The charge: one child when every line is for the same one; nothing about a child goes to Stripe.
  const childIds = [...new Set(lines.map((l) => l.child?.studentId || null))];
  const { rows: [charge] } = await tx.query(chargeQueries.insertShopCharge, [
    school.school_code, livemode, orderId, childIds.length === 1 ? childIds[0] : null, clean.buyer.email,
    orderTitle(displayNameOf(settings, school.name), order.order_number), 'cad', quote.totalCents, quote.taxCents,
    card ? 'card' : 'offline', pay.account?.payment_account_id || null, token,
  ]);
  await tx.query(q.setOrderCharge, [orderId, charge.charge_id]);

  let sortOrder = 0;
  for (const l of lines) {
    const sizeLabel = l.parts || !l.row.has_sizes ? null : l.row.label;
    const lineId = crypto.randomUUID();
    const at = sortOrder;
    sortOrder += 1;
    await tx.query(q.insertOrderLine, [
      orderId, l.row.product_id, l.row.variant_id, l.row.product_name, sizeLabel, l.row.thumb_path, l.unitPriceCents,
      l.quote.quantity, l.quote.amountCents, l.tax.taxCents, l.tax.taxName, l.tax.taxRateMilli, l.tax.taxIncluded,
      l.child?.studentId || null, l.child?.name || null, at, lineId, l.parts ? 'bundle' : 'item', null,
      l.quote.listAmountCents, l.quote.discountCents, l.quote.discountLabel,
    ]);
    // The charge's line shares the order line's place (a swap finds it by it).
    await tx.query(chargeQueries.insertLine, charges.lineParams(charge.charge_id, {
      itemId: null,
      label: sizeLabel ? `${l.row.product_name} · ${sizeLabel}` : l.row.product_name,
      ...l.tax,
      amountCents: l.quote.amountCents,
      quantity: l.quote.quantity,
      unitAmountCents: l.unitPriceCents,
      imagePath: l.row.thumb_path,
    }, at));
    for (const p of l.parts || []) {
      await tx.query(q.insertOrderLine, [
        orderId, p.row.product_id, p.row.variant_id, p.row.product_name, p.row.has_sizes ? p.row.label : null, p.row.thumb_path, 0,
        p.perBundle * l.quote.quantity, 0, 0, null, null, false,
        l.child?.studentId || null, l.child?.name || null, sortOrder, crypto.randomUUID(), 'part', lineId,
        null, 0, null,
      ]);
      sortOrder += 1;
    }
  }
  const low = crossedLowMark(taken, lowMarkOf(settings));
  await tx.query(q.insertOrderEvent, [orderId, 'placed', JSON.stringify({
    method: clean.method, totalCents: quote.totalCents, items: thingsOn(lines),
    ...(counter ? { channel: 'counter' } : {}),
    ...(card && low.length ? { lowStock: low } : {}),
    // What came off, per reason (the order and its lines keep the totals).
    ...(quote.discounts.length ? { discounts: quote.discounts } : {}),
    ...(priced.codeRow ? { code: priced.codeRow.code } : {}),
  }), staffId]);
  if (!card) {
    await orderEmails.queueOrderEmails(tx, order);
    await orderEmails.queueLowStock(tx, order, low);
  }
  const saved = { ...order, charge_id: charge.charge_id };
  if (counter) await finishAtCounter(tx, { order: saved, charge, counter, livemode });
  return { order: saved, charge };
}

/**
 * POST /api/shop/public/:schoolSlug/orders.
 * `school` { school_code, name, slug }; `parent` the signed-in parent's token
 * (or null) and `children` theirs at this school this year; `staff` the
 * staff member signed in (slice 8, shopPublic.controller staffOf), or null.
 * @returns {{ status: 201|200, data: PlacedOrder }}
 */
async function placeOrder({
  school, body = {}, parent = null, children = [], staff = null,
}) {
  const clientKey = String(body.clientKey || '');
  if (!isUuid(clientKey)) throw new ShopError(400, MESSAGES.clientKey);
  const ui = body.ui === 'embedded' ? 'embedded' : 'hosted';
  const { rows: [first] } = await db.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
  if (first) return repeatAnswer(first, { ui });

  const settings = await settingsOf(school.school_code);
  if (!settings.is_open) throw new ShopError(403, MESSAGES.closed, 'SHOP_CLOSED');
  const clean = cleanOrder(body, settings);
  const signedIn = Boolean(parent) && children.length > 0;
  // A staff member ordering as themselves: no student, the order is theirs.
  const ownStaff = !signedIn && Boolean(staff);
  clean.items = assignChildren(clean.items, { parent, children });
  const guestStudent = signedIn || ownStaff ? null : cleanStudent(body.student);

  const pay = await charges.availability(school.school_code);
  if ((clean.method === 'card' && !pay.online) || (clean.method === 'office' && !settings.allow_offline)) {
    throw new ShopError(409, MESSAGES.noWayToPay, 'PAYMENTS_UNAVAILABLE');
  }

  const viewer = { signedIn, staff: Boolean(staff), canSwitchToParent: ownStaff && staff.children.length > 0 };
  const family = signedIn ? { parentId: parent.userId, children } : null;
  const childIds = children.map((c) => c.studentId);
  let discount = { siblings: [], codeFamily: null };
  if (signedIn) discount = { siblings: childIds, codeFamily: { parentIds: [parent.userId], studentIds: childIds } };
  else if (ownStaff) discount = { siblings: [], codeFamily: { parentIds: [staff.userId], studentIds: staff.children.map((c) => c.studentId) } };
  let saved;
  try {
    saved = await inTransaction((tx) => saveOrder(tx, {
      school, settings, viewer, clean, guestStudent, parent: signedIn ? parent : null, pay, clientKey, family, discount,
      staffUserId: ownStaff ? staff.userId : null,
    }));
  } catch (error) {
    // The same key placed an order at the same moment: that one is the answer.
    const { rows: [raced] } = await db.query(q.selectOrderByClientKey, [school.school_code, clientKey]);
    if (raced) return repeatAnswer(raced, { ui });
    if (error instanceof ShopError && error.code === 'OUT_OF_STOCK') {
      error.data = {
        quote: (await priceCart(db, {
          school: school.school_code, settings, viewer, items: clean.items, family, code: clean.code, ...discount,
        })).quote,
      };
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

// ─── At the counter (slice 5) ────────────────────────────────────────

const asObject = (value) => (value && typeof value === 'object' && !Array.isArray(value) ? value : {});

/** A counter order as the office sent it, checked (who it's for is worked out by whoItIsFor). */
function cleanCounterOrder(body) {
  const buyer = asObject(body.buyer);
  const name = optional(buyer.name, 120, 'Keep the name to 120 characters.');
  const email = plain(buyer.email).toLowerCase();
  if (email && (email.length > 254 || !EMAIL_RE.test(email))) throw new ShopError(400, MESSAGES.badEmail);
  const phone = optional(buyer.phone, 30, 'Keep the phone number to 30 characters.');
  const officeNote = optional(body.note, 1000, 'Keep the office note to 1,000 characters.');
  if (!HANDOVERS.has(body.handover)) throw new ShopError(400, MESSAGES.handover);
  const pay = asObject(body.payment);
  if (!COUNTER_PAYMENTS.has(pay.method)) throw new ShopError(400, MESSAGES.payment);
  const payment = { method: pay.method, amountCents: null, note: null };
  if (OFFLINE_NOW.has(pay.method)) {
    if (pay.amountCents != null && (!Number.isInteger(pay.amountCents) || pay.amountCents < 1)) throw new ShopError(400, MESSAGES.amount);
    payment.amountCents = pay.amountCents ?? null;
    payment.note = optional(pay.note, 500, 'Keep the payment note to 500 characters.');
  }
  if (!Array.isArray(body.items) || body.items.length === 0) throw new ShopError(400, MESSAGES.counterEmpty);
  if (body.staffPrice != null && typeof body.staffPrice !== 'boolean') throw new ShopError(400, MESSAGES.staffPrice);
  const typed = asObject(body.student);
  const student = plain(typed.name)
    ? {
      name: required(typed.name, 120, { empty: MESSAGES.studentName, tooLong: "Keep the student's name to 120 characters." }),
      grade: optional(typed.grade, 20, 'Keep the grade to 20 characters.'),
    }
    : null;
  return {
    buyer: { name, email: email || null, phone },
    student,
    officeNote,
    handover: body.handover,
    payment,
    items: cleanItems(body.items, { withStudents: true, counter: true }),
    expectedTotalCents: body.expectedTotalCents,
    // Slice 8: a code, and "Staff price" for a staff member standing there.
    code: body.code ?? null,
    staffPrice: body.staffPrice === true,
  };
}

/**
 * The students a counter order's lines name, as the school has them: the
 * items with their `child` (a line without one is the only student's, when
 * one is named), merged by size and child. `strict` (placing it) refuses a
 * student who isn't the school's (404); otherwise (the quote) such a line
 * keeps the id with no child. Answers { items, ids, byId }.
 */
async function counterChildren(school, items, { strict = true } = {}) {
  const named = items.map((i) => i.studentId).filter(Boolean);
  if (strict && named.some((id) => !isUuid(id))) throw new ShopError(404, MESSAGES.studentNotFound);
  const ids = [...new Set(named.filter(isUuid).map((id) => id.toLowerCase()))];
  const { rows } = ids.length ? await db.query(officeQ.selectStudentsByIds, [school, ids]) : { rows: [] };
  const byId = new Map(rows.map((r) => [r.student_id, { studentId: r.student_id, name: r.name, grade: r.grade }]));
  if (strict && ids.some((id) => !byId.has(id))) throw new ShopError(404, MESSAGES.studentNotFound);
  const only = ids.length === 1 ? byId.get(ids[0]) || null : null;
  const withChild = items.map((item) => ({
    ...item, child: item.studentId ? byId.get(String(item.studentId).toLowerCase()) || null : only,
  }));
  return { items: mergeByChild(withChild, { counter: true }), ids, byId };
}

/**
 * What a counter order's discounts count against (slice 8): the sibling
 * percent's family (only when the order names more than one child of one
 * found family) and "once per family" (the students named, and their linked
 * parents).
 */
async function counterDiscount(byId) {
  const { siblings, family } = await discountCodes.counterFamily([...byId.values()]);
  return { siblings, codeFamily: family };
}

/**
 * Who a counter order is for: the school's students named on its lines (a
 * line without one is the only student's, when one is named), else the
 * typed student, else the buyer. Answers the order as saveOrder takes it
 * and the typed student (or null).
 */
async function whoItIsFor(school, counter) {
  const { items, ids, byId } = await counterChildren(school, counter.items);
  const student = ids.length ? null : counter.student;
  const buyerName = counter.buyer.name || (ids.length ? byId.get(ids[0]).name : null) || student?.name || null;
  if (!buyerName) throw new ShopError(400, MESSAGES.forWhom);
  return {
    clean: {
      buyer: { ...counter.buyer, name: buyerName },
      note: null,
      fulfilment: counter.handover === 'send_home' ? 'send_home' : 'pickup',
      method: 'office',
      items,
      expectedTotalCents: counter.expectedTotalCents,
      code: counter.code,
    },
    student,
    discount: await counterDiscount(byId),
  };
}

/**
 * POST /api/shop/orders/quote { items, code?, staffPrice? }: ShopQuote by the
 * counter's rules (open or closed). Items may name a student (`studentId`),
 * as the counter order's do: the same size for two students is two lines.
 */
async function counterQuote({ school, body = {} }) {
  if (body.staffPrice != null && typeof body.staffPrice !== 'boolean') throw new ShopError(400, MESSAGES.staffPrice);
  const { items, byId } = await counterChildren(school, cleanItems(body.items ?? [], { withStudents: true, counter: true }), { strict: false });
  const [settings, discount] = await Promise.all([settingsOf(school), counterDiscount(byId)]);
  return (await priceCart(db, {
    school, settings, viewer: { signedIn: true, staff: body.staffPrice === true }, items, counter: true, code: body.code ?? null, ...discount,
  })).quote;
}

/**
 * POST /api/shop/orders: a counter order (CounterOrder), made by `user`.
 * @returns {{ status: 201|200, data: ShopOrderDetail }} 200 with the first order when the clientKey was used already
 */
async function placeCounterOrder({ school, body = {}, user }) {
  const clientKey = String(body.clientKey || '');
  if (!isUuid(clientKey)) throw new ShopError(400, MESSAGES.clientKey);
  const repeat = async (order) => ({ status: 200, data: await officeOrders.detail(school, order.order_id) });
  const { rows: [first] } = await db.query(q.selectOrderByClientKey, [school, clientKey]);
  if (first) return repeat(first);

  const counter = cleanCounterOrder(body);
  const [settings, { rows: [schoolRow] }, who, pay] = await Promise.all([
    settingsOf(school),
    db.query(shopQueries.selectSchoolName, [school]),
    whoItIsFor(school, counter),
    charges.availability(school),
  ]);
  if (counter.payment.method === 'card_link' && !pay.online) throw new ShopError(409, MESSAGES.noCards, 'PAYMENTS_UNAVAILABLE');

  const shop = { school_code: school, name: schoolRow?.name || null };
  const viewer = { signedIn: true, staff: counter.staffPrice };
  let saved;
  try {
    saved = await inTransaction((tx) => saveOrder(tx, {
      school: shop,
      settings,
      viewer,
      clean: who.clean,
      guestStudent: who.student,
      parent: null,
      pay,
      clientKey,
      counter: {
        user, handover: counter.handover, payment: counter.payment, officeNote: counter.officeNote,
      },
      discount: who.discount,
    }));
  } catch (error) {
    const { rows: [raced] } = await db.query(q.selectOrderByClientKey, [school, clientKey]);
    if (raced) return repeat(raced);
    if (error instanceof ShopError && error.code === 'OUT_OF_STOCK') {
      error.data = {
        quote: (await priceCart(db, {
          school, settings, viewer, items: who.clean.items, counter: true, code: who.clean.code, ...who.discount,
        })).quote,
      };
    }
    throw error;
  }
  if (saved.existing) return repeat(saved.existing);
  emails.kick();
  const { order } = saved;
  logger.info({
    school, orderId: order.order_id, orderNumber: order.order_number, userId: user?.userId, payment: counter.payment.method,
    handover: counter.handover, totalCents: order.total_cents,
  }, 'Shop: counter order placed');
  return { status: 201, data: await officeOrders.detail(school, order.order_id) };
}

module.exports = {
  placeOrder, placeCounterOrder, counterQuote, cleanOrder, cleanCounterOrder, crossedLowMark, MESSAGES,
};
