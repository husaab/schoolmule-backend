// controllers/shopOrders.controller.js
//
// HTTP surface for the office's side of the School Shop's orders (slice 3):
// the Orders list, one order and what the office does to it, packing
// slips, totals by item and the two CSVs; counter sales, the pay link and
// the hand-out screen (slice 5). Everything here needs the `shop`
// permission (routes/shop.routes.js), except the hand-out screen's two
// routes (`shop.handout` or `shop`); the school always comes from the
// token, and the Stripe mode from the server (services/shop/officeOrders.js).

const logger = require('../logger');
const { handle, fail } = require('./shop.controller');
const officeOrders = require('../services/shop/officeOrders');
const fulfilment = require('../services/shop/fulfilment');
const orders = require('../services/shop/orders');
const counter = require('../services/shop/counter');
const handout = require('../services/shop/handout');

const withOrder = (c, p) => ({ ...c, orderId: p.orderId });

// ─── Reads ───────────────────────────────────────────────────────────

const listOrders = handle('list orders', (c) => officeOrders.list(c.school, c.query));
const getOrder = handle('load order', (c, p) => officeOrders.detail(c.school, p.orderId));
const swapOptions = handle('swap options', (c, p) => officeOrders.swapOptions(c.school, p.orderId, p.lineId));
const slips = handle('packing slips', (c) => officeOrders.slips(c.school, c.query));
const itemTotals = handle('totals by item', (c) => officeOrders.itemTotals(c.school, c.query));

/** A CSV download: `run` answers { filename, csv }. */
const csv = (action, run) => async (req, res) => {
  try {
    const { filename, csv: text } = await run(req.user.school, req.query || {});
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    return res.status(200).send(text);
  } catch (error) {
    return fail(res, error, action, req);
  }
};

const ordersCsv = csv('orders export', officeOrders.ordersCsv);
const itemTotalsCsv = csv('totals by item export', officeOrders.itemTotalsCsv);

// ─── Changes ─────────────────────────────────────────────────────────

const markReady = handle('order marked ready', (c, p) => fulfilment.ready(withOrder(c, p)), { log: true });
const backToNew = handle('order back to new', (c, p) => fulfilment.backToNew(withOrder(c, p)), { log: true });
const handOver = handle('items handed over', (c, p) => fulfilment.handOver(withOrder(c, p)), { log: true });
const swap = handle('size swapped', (c, p) => fulfilment.swap(withOrder(c, p)), { log: true });
const setNote = handle('office note saved', (c, p) => fulfilment.setNote(withOrder(c, p)));
const recordPayment = handle('order payment recorded', (c, p) => fulfilment.recordPayment(withOrder(c, p)), { log: true });
const cancel = handle('order cancelled', (c, p) => fulfilment.cancel(withOrder(c, p)), { log: true });
const resend = handle('order email sent again', (c, p) => fulfilment.resend(withOrder(c, p)), { log: true });
const bulkReady = handle('orders marked ready', async (c) => {
  const done = await fulfilment.bulkReady(c);
  logger.info({ school: c.school, userId: c.user.userId, ...done }, 'Shop: orders marked ready in bulk');
  return done;
});

// ─── Counter sales (slice 5) ─────────────────────────────────────────

const counterQuote = handle('counter quote', (c) => orders.counterQuote(c));
/** 201 ShopOrderDetail, or 200 with the first order when the clientKey was used already. */
const placeCounterOrder = async (req, res) => {
  try {
    const { status, data } = await orders.placeCounterOrder({ school: req.user.school, body: req.body || {}, user: req.user });
    return res.status(status).json({ status: 'success', data });
  } catch (error) {
    return fail(res, error, 'counter order', req);
  }
};
const payLink = handle('pay link', (c, p) => counter.payLink({ school: c.school, orderId: p.orderId }));
const counterPeople = handle('counter people', (c, p, req) => counter.people({
  school: c.school, schoolYearId: req.schoolYear?.schoolYearId ?? null, q: c.query.q,
}));

// ─── Hand out (slice 5) ──────────────────────────────────────────────

const handoutList = handle('hand-out list', (c) => handout.list(c.school, c.query));
const handoutHandOver = handle('items handed over (hand-out)', (c, p) => handout.handOver(withOrder(c, p)), { log: true });

module.exports = {
  listOrders, getOrder, swapOptions, slips, itemTotals, ordersCsv, itemTotalsCsv,
  markReady, backToNew, handOver, swap, setNote, recordPayment, cancel, resend, bulkReady,
  counterQuote, placeCounterOrder, payLink, counterPeople, handoutList, handoutHandOver,
};
