// services/email/staleEmail.js
//
// Email that waited while its school was read-only or suspended
// (services/email/sendingGate.js). When the school comes back, what waited more
// than STALE_EMAIL_DAYS is skipped: parents have no use for a burst of reminders
// and digests from weeks ago. A receipt is still wanted however late it is.
//
// Run in the transaction that brings the school back, before the change, so no
// queue finds a moment in which the school sends and the old email is there.

const { STALE_EMAIL_DAYS } = require('../billing/rules');

/**
 * email_outbox kinds that say what became of somebody's money: a payment, a
 * refund, a paid order. A read-only school's go out all the same (a payment
 * begun before is still taken); a suspended school's wait.
 */
const RECEIPT_KINDS = Object.freeze(['payment_receipt', 'payment_refund', 'shop_order_received']);

const REASON = 'waited too long';
// Due, not made: a reminder put in weeks ahead for yesterday is a day late.
const LATE = "status = 'pending' AND school::text = $1 AND send_after < NOW() - make_interval(days => $2)";
const QUEUES = [
  { sql: `UPDATE email_outbox SET status = 'skipped', skip_reason = $3, finished_at = NOW() WHERE ${LATE} AND kind <> ALL($4::text[])`, more: [RECEIPT_KINDS] },
  ...['message_email_jobs', 'announcement_email_jobs', 'classroom_email_jobs'].map((table) => (
    { sql: `UPDATE ${table} SET status = 'skipped', last_error = $3 WHERE ${LATE}`, more: [] })),
];

/**
 * Skip the email a school's queues have held too long.
 * @param {{ query: Function }} client in the transaction that lets the school send again
 * @param {string} code
 * @returns {Promise<number>} how many were skipped
 */
async function skipStale(client, code) {
  let skipped = 0;
  for (const { sql, more } of QUEUES) skipped += (await client.query(sql, [code, STALE_EMAIL_DAYS, REASON, ...more])).rowCount;
  return skipped;
}

module.exports = { RECEIPT_KINDS, skipStale };
