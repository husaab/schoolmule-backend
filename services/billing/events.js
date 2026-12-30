// services/billing/events.js
//
// What SchoolMule does with Stripe's events about schools paying it. An event
// is only a reason to ask Stripe about its subscription (subscriptions.js):
// nothing else in it is used or kept.
//
// Each event id is written down before anything is done, and handled once: two
// deliveries at the same moment wait for each other on that row. One that
// failed (Stripe or the database didn't answer) stays unhandled, and Stripe
// sends it again for three days.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const standing = require('../schools/standing');
const { syncSubscription } = require('./subscriptions');
const { hasLiveSubscription, billingStateOf } = require('./state');
const { getSchoolBilling } = require('./billing');
const { sendDueNotices } = require('./notices');
const { noticeProblem, PROBLEMS } = require('./emails');

const idOf = (value) => (typeof value === 'string' ? value : value?.id ?? null);
const itself = (object) => idOf(object);
// Since version 2025-03-31 an invoice says so under parent; before it, directly.
const ofInvoice = (object) => idOf(object.parent?.subscription_details?.subscription ?? object.subscription);

// Which subscription an event is about; null when it is about none.
const SUBSCRIPTION_OF = {
  'checkout.session.completed': (object) => (object.mode === 'subscription' ? idOf(object.subscription) : null),
  'customer.subscription.created': itself,
  'customer.subscription.updated': itself,
  'customer.subscription.deleted': itself,
  'customer.subscription.paused': itself,
  'customer.subscription.resumed': itself,
  'invoice.paid': ofInvoice,
  'invoice.payment_failed': ofInvoice,
};
const handles = (type) => Object.prototype.hasOwnProperty.call(SUBSCRIPTION_OF, type);

const insertEvent = 'INSERT INTO billing_events (event_id, type) VALUES ($1, $2) ON CONFLICT (event_id) DO NOTHING';
const lockEvent = 'SELECT handled_at FROM billing_events WHERE event_id = $1 FOR UPDATE';
const markHandled = 'UPDATE billing_events SET handled_at = NOW(), school = $2, error = $3 WHERE event_id = $1';
const markFailed = 'UPDATE billing_events SET error = $2 WHERE event_id = $1 AND handled_at IS NULL';

async function inTransaction(work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '20s'");
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

// What follows a change is not Stripe's to wait for: emails, and the owner's alert.
const pending = new Set();
function follow(work) {
  const running = work().catch((err) => logger.error({ err }, 'Billing: what follows a change failed')).finally(() => pending.delete(running));
  pending.add(running);
  return running;
}
/** Resolves once everything started so far is done (tests). */
const settled = async () => { while (pending.size) await Promise.all(pending); };

/** After a look at a subscription is committed: it counts at once on this server, and people are told. */
function afterSync({ school, problem }, subscriptionId) {
  if (school) standing.refresh(school);
  if (problem) logger[PROBLEMS[problem] ? 'error' : 'warn']({ problem, subscriptionId, school }, 'Billing: a subscription needs looking at');
  return follow(async () => {
    if (PROBLEMS[problem]) await noticeProblem(problem, { subscriptionId, school });
    if (school) await sendDueNotices(school);
  });
}

/**
 * Handle one verified event.
 * @returns {Promise<'handled'|'repeat'>}; throws when it has to be delivered again
 */
async function handleEvent(event, stripe) {
  await db.query(insertEvent, [event.id, event.type]);
  const subscriptionId = SUBSCRIPTION_OF[event.type](event.data?.object ?? {});
  let result;
  try {
    result = await inTransaction(async (client) => {
      const { rows: [row] } = await client.query(lockEvent, [event.id]);
      if (row.handled_at) return null;
      const outcome = subscriptionId ? await syncSubscription(client, stripe, subscriptionId) : { school: null, problem: null };
      await client.query(markHandled, [event.id, outcome.school, outcome.problem]);
      return outcome;
    });
  } catch (err) {
    await db.query(markFailed, [event.id, String(err.code ?? err.name).slice(0, 100)]).catch(() => {});
    throw err;
  }
  if (!result) return 'repeat';
  if (subscriptionId) afterSync(result, subscriptionId);
  return 'handled';
}

/** Ask Stripe about one subscription, outside of any event. */
async function lookAt(stripe, subscriptionId) {
  const result = await inTransaction((client) => syncSubscription(client, stripe, subscriptionId));
  afterSync(result, subscriptionId);
  return result;
}

const isSettledWith = (row, now) => ['active', 'trialing'].includes(row.subscription_status) && new Date(row.current_period_end ?? 0) > now;

/**
 * Ask Stripe about a school whose bill doesn't look right from here: it was
 * once at checkout, and isn't recorded as paid up. An event that never arrived
 * would otherwise leave a school that paid read-only, or one that stopped
 * paying at work. Never throws.
 */
async function checkSchool(code, stripe, now = new Date()) {
  try {
    const row = await getSchoolBilling(code);
    if (!row?.stripe_customer_id || billingStateOf(row, now) === 'exempt' || isSettledWith(row, now)) return;
    const ids = new Set((await stripe.listSubscriptions(row.stripe_customer_id)).map((s) => s.id));
    // One that has ended is not in that list, and its row may not know.
    if (hasLiveSubscription(row)) ids.add(row.stripe_subscription_id);
    for (const id of ids) await lookAt(stripe, id);
  } catch (err) {
    logger.warn({ err: bareError(err), school: code }, 'Billing: a school could not be checked with Stripe');
  }
}

module.exports = { handles, handleEvent, lookAt, checkSchool, settled };
