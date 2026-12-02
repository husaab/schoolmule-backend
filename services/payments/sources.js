// services/payments/sources.js
//
// What made a charge (charges.source_type), and what the ledger does
// differently for each. Forms and payment requests are built in and change
// nothing; a source that needs more registers its own hooks from its own
// side (the shop: services/shop/ledgerSource.js), so the ledger never
// requires the modules that make charges.
//
// A source says:
//   tag                 the `source` Stripe's metadata carries
//   finishReminder      whether a family who left Stripe's page unpaid gets
//                       the one automatic "finish paying" email
//   onPaid(tx, charge)  once money (or a waiver) is on the charge, inside the
//                       same transaction. Answers { replacesReceipt: true }
//                       when it queued its own email in place of the ledger's
//                       receipt.
//   onExpired({ charge, session, client })
//                       Stripe's page for the charge expired, and it was the
//                       charge's current one (in place of the reminder)
//   beforeCheckout(charge)      may refuse to open a Stripe page (throws)
//   checkoutExpiresAt(charge)   when a new Stripe page should expire (epoch
//                               seconds), or null for the ledger's default
//   onRefunded(tx, charge, { newRefund, amountCents, restock, userId })
//                       a refund is on the charge (made here, or found in the
//                       school's Stripe Dashboard), inside the same
//                       transaction, the charge recomputed. `restock` is the
//                       office's "put the items back" on a refund made here.
//   publicView(row, view, { viewerId })
//                       adds to what the family's link shows; viewerId is
//                       the signed-in parent on the request, if any
//   sweep({ client })           the payments worker's five-minute pass
//   hourly({ client, now })     the payments worker's hourly pass
//   imageUrl(path)              a line's photo as a public URL

const logger = require('../../logger');

const BUILT_IN = Object.freeze({
  form_submission: Object.freeze({ type: 'form_submission', tag: 'schoolmule_form', finishReminder: true }),
  request: Object.freeze({ type: 'request', tag: 'schoolmule_request', finishReminder: false }),
});

const registered = new Map();
const warned = new Set();

/** Adds a source's hooks (calling it again replaces them, so a reload is harmless). */
function register(type, hooks) {
  if (BUILT_IN[type]) throw new Error(`The ledger's built-in source ${type} takes no hooks`);
  registered.set(type, Object.freeze({ type, tag: `schoolmule_${type}`, finishReminder: false, ...hooks }));
}

/** The source of a charge. One that was never registered behaves like a payment request (no extra email). */
function of(type) {
  if (BUILT_IN[type]) return BUILT_IN[type];
  const found = registered.get(type);
  if (found) return found;
  if (!warned.has(type)) {
    warned.add(type);
    logger.warn({ sourceType: type }, 'Payments: a charge of a source with no hooks registered');
  }
  return { type, tag: `schoolmule_${type}`, finishReminder: false };
}

/** Every registered source with a sweep. */
const withSweeps = () => [...registered.values()].filter((s) => typeof s.sweep === 'function');

/** Every registered source with an hourly pass. */
const withHourly = () => [...registered.values()].filter((s) => typeof s.hourly === 'function');

/** A charge line's photo, as a public URL (null without one, or without a source that stores photos). */
function imageUrl(path) {
  if (!path) return null;
  for (const source of registered.values()) {
    if (typeof source.imageUrl === 'function') return source.imageUrl(path);
  }
  return null;
}

module.exports = { register, of, withSweeps, withHourly, imageUrl, BUILT_IN };
