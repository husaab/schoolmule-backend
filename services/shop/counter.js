// services/shop/counter.js
//
// The counter's helpers (slice 5, `shop` permission): finding the student
// an order is for, with their guardians to fill in the buyer, and the link
// and QR code a family pays an order with on their own phone. Placing a
// counter order is services/shop/orders.js (placeCounterOrder), the same
// transaction as an online order.
//
// Rules this module keeps:
//   - The people search is the office's student search (charges.searchStudents:
//     this school, the request's school year), 2 letters or more, up to 10,
//     each with their guardians (name and email, best first, once each).
//   - The pay link is for an order the family can pay by card now: the
//     office sees it, it isn't cancelled, at least $0.50 is owed on its
//     charge, and the school takes card payments in this Stripe mode.

const QRCode = require('qrcode');
const db = require('../../config/database');
const officeQ = require('../../queries/shopOffice.queries');
const charges = require('../payments/charges');
const { balanceCents, canPayOnline } = require('../payments/chargeStatus');
const { EMAIL_RE } = require('../payments/guardians');
const { siteUrl } = require('./settings');
const { livemodeOf, NOT_FOUND } = require('./officeOrders');
const { ShopError, isUuid } = require('./common');

const MAX_PEOPLE = 10;
const MESSAGES = Object.freeze({
  nothingOwed: 'There is nothing left to pay on this order.',
  tooLittle: 'Less than $0.50 is left to pay, too little for a card. Take it at the office.',
  noCards: "Your school isn't taking card payments right now.",
  cancelled: 'This order was cancelled.',
});

/** Each student's guardians: [{ name, email }], an email once each (the best name for it), names without an email too. */
async function guardiansOf(studentIds) {
  const byStudent = new Map(studentIds.map((id) => [id, []]));
  if (studentIds.length === 0) return byStudent;
  const { rows } = await db.query(officeQ.selectGuardians, [studentIds]);
  for (const row of rows) {
    const list = byStudent.get(row.student_id);
    if (!list) continue;
    const email = row.email && EMAIL_RE.test(row.email) ? row.email : null;
    const name = row.name || null;
    if (!email && !name) continue;
    const known = email
      ? list.find((g) => g.email === email)
      : list.find((g) => !g.email && g.name && g.name.toLowerCase() === name.toLowerCase());
    if (known) {
      if (!known.name && name) known.name = name;
      continue;
    }
    // A name already known without an email gains this one.
    const nameOnly = email && name ? list.find((g) => !g.email && g.name && g.name.toLowerCase() === name.toLowerCase()) : null;
    if (nameOnly) {
      nameOnly.email = email;
      continue;
    }
    list.push({ name, email });
  }
  return byStudent;
}

/** GET /api/shop/counter/people?q: { students: [{ studentId, name, grade, guardians: [{ name, email }] }] }. */
async function people({ school, schoolYearId = null, q }) {
  const found = (await charges.searchStudents({ school, schoolYearId, search: q })).slice(0, MAX_PEOPLE);
  const guardians = await guardiansOf(found.map((s) => s.studentId));
  return {
    students: found.map((s) => ({
      studentId: s.studentId, name: s.name, grade: s.grade || null, guardians: guardians.get(s.studentId) || [],
    })),
  };
}

/** GET /api/shop/orders/:orderId/pay-link: { url, svg } for an order the family can pay by card now. */
async function payLink({ school, orderId }) {
  if (!isUuid(orderId)) throw new ShopError(404, NOT_FOUND);
  const { rows: [row] } = await db.query(officeQ.selectOrder, [orderId, school, livemodeOf()]);
  if (!row) throw new ShopError(404, NOT_FOUND);
  if (row.status === 'cancelled') throw new ShopError(409, MESSAGES.cancelled, 'CANCELLED');
  const facts = { amountCents: row.charge_amount_cents, amountPaidCents: row.charge_paid_cents, status: row.charge_status };
  const owing = ['unpaid', 'partially_paid'].includes(row.charge_status) && balanceCents(facts) > 0;
  if (!owing) throw new ShopError(409, MESSAGES.nothingOwed, 'NOTHING_OWED');
  if (!canPayOnline(facts)) throw new ShopError(409, MESSAGES.tooLittle, 'TOO_LITTLE');
  const { online } = await charges.availability(school);
  if (!online) throw new ShopError(409, MESSAGES.noCards, 'PAYMENTS_UNAVAILABLE');
  const url = `${siteUrl()}/pay/${row.public_token}`;
  const svg = await QRCode.toString(url, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  return { url, svg };
}

module.exports = { people, payLink, guardiansOf, MESSAGES, MAX_PEOPLE };
