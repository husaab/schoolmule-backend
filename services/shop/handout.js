// services/shop/handout.js
//
// The hand-out screen (slice 5, /api/shop/handout, `shop.handout` or
// `shop`): someone at a classroom door ticks items handed over, and sees
// nothing else of the shop.
//
// Rules this module keeps:
//   - The list is the orders that are New or Ready (so not yet fully handed
//     over), of the caller's school and the server's Stripe mode, newest
//     first, up to 200; filtered by grade, pickup or sent home, and a search
//     by student (or buyer) name or order number. `grades` is every grade
//     with an order waiting, whatever the filters.
//   - The shape (HandoutOrder, officeView.toHandout) never carries prices,
//     totals, the buyer's email or phone, or the family's or the office's
//     notes.
//   - Ticking is the office's own hand-over (fulfilment.handOver: line by
//     line, "the rest", taking one back, the same history with the person's
//     name, the order's row locked), except that an order that isn't paid is
//     refused (409 NOT_PAID): the office takes payment.

const db = require('../../config/database');
const officeQ = require('../../queries/shopOffice.queries');
const view = require('./officeView');
const fulfilment = require('./fulfilment');
const { livemodeOf, searchOf, NOT_FOUND } = require('./officeOrders');
const { ShopError, isUuid } = require('./common');

const LIMIT = 200;
const FULFILMENTS = ['pickup', 'send_home'];

/** selectHandoutOrders' parameters, in order. */
const handoutArgs = (school, {
  orderId = null, grade = null, fulfilment: how = null, search = {}, limit = LIMIT, livemode = livemodeOf(),
}) => [school, livemode, orderId, grade, how, search.pattern || null, search.number ?? null, limit];

/** A grade as the filter sends it ('5', 'SK'), or null for none. */
const gradeParam = (value) => {
  const g = String(value ?? '').trim().slice(0, 20);
  return g || null;
};

/** GET /api/shop/handout/orders?grade&fulfilment&q: { orders: HandoutOrder[], grades }. */
async function list(school, query = {}) {
  const livemode = livemodeOf();
  const [{ rows }, { rows: gradeRows }] = await Promise.all([
    db.query(officeQ.selectHandoutOrders, handoutArgs(school, {
      grade: gradeParam(query.grade),
      fulfilment: FULFILMENTS.includes(query.fulfilment) ? query.fulfilment : null,
      search: searchOf(query.q),
      livemode,
    })),
    db.query(officeQ.selectHandoutGrades, [school, livemode]),
  ]);
  return {
    orders: rows.map(view.toHandout),
    grades: view.gradesOf(gradeRows.map((r) => r.grade)),
  };
}

/** One order as the hand-out screen sees it (any status the office sees), or 404. */
async function one(school, orderId) {
  if (!isUuid(orderId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [row] } = await db.query(officeQ.selectHandoutOrders, handoutArgs(school, { orderId, limit: 1 }));
  if (!row) throw new ShopError(404, NOT_FOUND);
  return view.toHandout(row);
}

/** PUT /api/shop/handout/orders/:orderId/handed-over { lines } or { all: true }: HandoutOrder. */
function handOver({ school, orderId, body = {}, user }) {
  return fulfilment.handOver({
    school, orderId, body, user, onlyIfPaid: true, answer: one,
  });
}

module.exports = { list, one, handOver, LIMIT };
