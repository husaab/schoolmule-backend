// services/shop/dailySummary.js
//
// The office's daily summary of new orders, for a school that chose it
// (shop_settings.notify_mode = 'daily'; it then gets no email per order).
// The payments worker's hourly pass calls sendDue.
//
// Rules this module keeps:
//   - It is due once 4 p.m. school time (America/Toronto) has passed and no
//     summary went since then. It lists the orders that reached the office
//     (placed, for pay-at-the-office; paid, for card) from the last summary
//     to 4 p.m. today, in this server's Stripe mode, that aren't cancelled.
//   - A day with no new orders sends nothing and keeps the last summary's
//     time, so the next summary still starts from it.
//   - Once per school a day: the settings row is locked while the summary
//     is queued and last_summary_at moves to 4 p.m. today in the same
//     transaction; the outbox's dedupe key (school, mode, day) backs it up.
//   - A school that first chooses the summary starts from that moment
//     (services/shop/settings.js), since the orders before it were emailed
//     one by one.

const db = require('../../config/database');
const logger = require('../../logger');
const officeQ = require('../../queries/shopOffice.queries');
const outbox = require('../email/outbox');
const orderEmails = require('./orderEmails');
const { inTransaction, torontoDate } = require('./common');

const DAY_MS = 24 * 60 * 60 * 1000;

/** One school's summary, if it is due and has orders. @returns whether one was queued */
function summarize(school, { livemode, now }) {
  return inTransaction(async (tx) => {
    const { rows: [due] } = await tx.query(officeQ.lockDueSummary, [now, school]);
    if (!due) return false;
    const until = new Date(due.until);
    const since = due.last_summary_at ? new Date(due.last_summary_at) : new Date(until.getTime() - DAY_MS);
    const { rows: orders } = await tx.query(officeQ.selectSummaryOrders, [school, livemode, since, until]);
    if (orders.length === 0) return false;
    const queued = await orderEmails.queueSummary(tx, {
      school, livemode, day: torontoDate(until), orderIds: orders.map((o) => o.order_id), since: since.toISOString(), until: until.toISOString(),
    });
    await tx.query(officeQ.setLastSummary, [school, until]);
    logger.info({ school, orders: orders.length, queued }, 'Shop: daily summary queued');
    return queued > 0;
  });
}

/**
 * Every school whose summary is due at `now`. One failing does not stop the rest.
 * @returns how many summaries were queued
 */
async function sendDue({ livemode, now = new Date() }) {
  const { rows } = await db.query(officeQ.selectDueSummaries, [now]);
  let queued = 0;
  for (const { school } of rows) {
    try {
      if (await summarize(school, { livemode, now })) queued += 1;
    } catch (error) {
      logger.warn({ school, err: error.message }, 'Shop: could not queue the daily summary; will try again');
    }
  }
  if (queued > 0) outbox.kick();
  return queued;
}

module.exports = { sendDue, summarize };
