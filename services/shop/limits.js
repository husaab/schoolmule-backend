// services/shop/limits.js
//
// "At most N per student" and "at most N per family" (slice 6): what a
// child or a family already has of a product, and the locks that keep two
// orders at once from both passing. Pricing (services/shop/pricing.js)
// turns these into the quote's LIMIT_REACHED; the counter never asks.
//
// Rules this module keeps:
//   - A limit counts the product (any of its combinations) on every order of
//     the school, in the server's Stripe mode, that isn't cancelled, placed
//     "this school year": since the day after the school's latest school year
//     ended (school time). With no year ended yet, every order counts.
//   - A child has what is on lines for them, whoever ordered it. A family has
//     what is on its parent's own orders and on any line for one of its
//     children (another parent of theirs, or the counter, included).
//   - Inside an order's transaction the counts are read after a lock per
//     (product, child): the line's children for a per-student limit, every
//     child of the family for a per-family one. Two orders for the same child
//     or family wait for each other, so the second one counts the first. The
//     keys are taken in one order (sorted), before any row lock the order
//     takes, so two orders can't wait on each other.

const q = require('../../queries/shopOrders.queries');
const charges = require('../payments/charges');

/** The Stripe mode this server works in (the ledger's rule). */
const livemodeOf = () => {
  const client = charges.clientOrNull();
  return client ? client.livemode : false;
};

const key = (school, productId, studentId) => `shop-limit:${school}:${productId}:${studentId}`;

/**
 * What the children and the family already have of the limited products.
 * `limited` is [{ productId, per, childIds }] (per 'student': the children on
 * its lines; 'family': ignored, the whole family counts). `family` is
 * { parentId, children }. With `lock` (inside the order's transaction) the
 * keys are locked first.
 * @returns {{ student: Map<string, number>, family: Map<string, number> }}
 *   student keyed "<productId>:<studentId>", family keyed by product id
 */
async function alreadyHave(conn, {
  school, family, limited, lock = false,
}) {
  const student = new Map();
  const fam = new Map();
  if (!family || limited.length === 0) return { student, family: fam };
  const familyIds = family.children.map((c) => c.studentId);
  if (lock) {
    const keys = new Set();
    for (const l of limited) {
      for (const id of l.per === 'family' ? familyIds : l.childIds) keys.add(key(school, l.productId, id));
    }
    for (const k of [...keys].sort()) await conn.query(q.lockLimitKey, [k]);
  }
  const { rows: [{ since } = {}] } = await conn.query(q.selectLimitSince, [school]);
  const livemode = livemodeOf();
  const perStudent = limited.filter((l) => l.per === 'student');
  const perFamily = limited.filter((l) => l.per === 'family');
  const childIds = [...new Set(perStudent.flatMap((l) => l.childIds))];
  if (perStudent.length && childIds.length) {
    const { rows } = await conn.query(q.selectStudentTotals, [school, livemode, perStudent.map((l) => l.productId), childIds, since || null]);
    for (const r of rows) student.set(`${r.product_id}:${r.student_id}`, r.n);
  }
  if (perFamily.length) {
    const { rows } = await conn.query(q.selectFamilyTotals, [school, livemode, perFamily.map((l) => l.productId), family.parentId, familyIds, since || null]);
    for (const r of rows) fam.set(r.product_id, r.n);
  }
  return { student, family: fam };
}

const one = (n) => (n === 1 ? 'one' : String(n));

/**
 * The LIMIT_REACHED problem's words. `had` is what the child (or family)
 * already has on earlier orders, `room` what this line may still hold.
 */
function reached({
  per, limitQty, had, room, firstName,
}) {
  const problem = { code: 'LIMIT_REACHED' };
  if (room >= 1) problem.availableQuantity = room;
  if (per === 'student') {
    if (had >= limitQty) problem.message = `You can order ${limitQty} per student. ${firstName} already has ${one(had)}.`;
    else if (had > 0) problem.message = `Only ${limitQty - had} more for ${firstName}.`;
    else problem.message = `You can order ${limitQty} per student.`;
  } else if (had >= limitQty) problem.message = `Your family can order ${limitQty} of these. You already have ${one(had)}.`;
  else if (had > 0) problem.message = `Only ${limitQty - had} more for your family.`;
  else problem.message = `Your family can order ${limitQty} of these.`;
  return { code: problem.code, message: problem.message, ...(problem.availableQuantity ? { availableQuantity: problem.availableQuantity } : {}) };
}

module.exports = { alreadyHave, reached, livemodeOf };
