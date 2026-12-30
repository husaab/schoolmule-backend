// services/billing/events.js
//
// What SchoolMule does with Stripe's events about schools paying it. An event
// is only a reason to ask Stripe about its subscription (subscriptions.js):
// nothing else in it is used or kept.
//
// Each event id is written down before anything is done, and handled once.
// Stripe is asked first, with no database connection held; what it said is then
// written in one short transaction. One that failed because Stripe or the
// database didn't answer stays unhandled, and Stripe sends it again for three
// days. One that would fail every time is put aside, and the owner told.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const standing = require('../schools/standing');
const { syncSubscription, CHANGED } = require('./subscriptions');
const { StripeError, StripeIdError } = require('./stripe');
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

const insertEvent = 'INSERT INTO billing_events (event_id, type) VALUES ($1, $2) ON CONFLICT (event_id) DO UPDATE SET event_id = EXCLUDED.event_id RETURNING handled_at';
const lockEvent = 'SELECT handled_at FROM billing_events WHERE event_id = $1 FOR UPDATE';
const markHandled = 'UPDATE billing_events SET handled_at = NOW(), school = $2, error = $3 WHERE event_id = $1';
const markFailed = 'UPDATE billing_events SET error = $2 WHERE event_id = $1 AND handled_at IS NULL';

/** Short: Stripe is never asked in one. */
async function inTransaction(work) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL lock_timeout = '5s'");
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

/**
 * Would the same event fail in the same way every time? An id that is no id, a
 * request Stripe finds wrong, a value the database won't take, or a mistake of
 * ours: there is no point in Stripe sending it again for three days. Everything
 * else (nobody answered, a key without the right, a lock) may be put right.
 */
function failsEveryTime(err) {
  if (err instanceof StripeError) return [400, 402, 404].includes(err.status);
  const refusedValue = /^2[23]/.test(err?.code ?? ''); // Postgres: data exception, constraint violation
  return err instanceof StripeIdError || err instanceof TypeError || err instanceof RangeError || refusedValue;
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

const nameOf = (err) => String(err.code ?? err.name).slice(0, 100);

/**
 * Handle one verified event.
 * @returns {Promise<'handled'|'repeat'>}; throws when it has to be delivered again
 */
async function handleEvent(event, stripe) {
  const { rows: [{ handled_at: before }] } = await db.query(insertEvent, [event.id, event.type]);
  if (before) return 'repeat';
  const subscriptionId = SUBSCRIPTION_OF[event.type](event.data?.object ?? {});

  // The event's own row is held while its outcome is written, and handled once:
  // of two deliveries at the same moment the second finds it done.
  const once = (work) => inTransaction(async (client) => {
    const { rows: [row] } = await client.query(lockEvent, [event.id]);
    if (row.handled_at) return null;
    const outcome = await work(client);
    if (outcome !== CHANGED) await client.query(markHandled, [event.id, outcome.school, outcome.problem]);
    return outcome;
  });

  let result;
  try {
    result = subscriptionId
      ? await syncSubscription(stripe, subscriptionId, once)
      : await once(async () => ({ school: null, problem: null }));
  } catch (err) {
    if (!failsEveryTime(err)) {
      await db.query(markFailed, [event.id, nameOf(err)]).catch(() => {});
      throw err;
    }
    logger.error({ err: bareError(err), eventId: event.id, type: event.type }, 'Billing: an event can never be handled; it is put aside');
    await db.query(markHandled, [event.id, null, nameOf(err)]);
    follow(() => noticeProblem('event_failed', { eventId: event.id }));
    return 'handled';
  }
  if (!result) return 'repeat';
  if (subscriptionId) afterSync(result, subscriptionId);
  return 'handled';
}

/** Ask Stripe about one subscription, outside of any event. */
async function lookAt(stripe, subscriptionId) {
  const result = await syncSubscription(stripe, subscriptionId, inTransaction);
  afterSync(result, subscriptionId);
  return result;
}

/** Chosen and not due yet, or paid for: active alone may still wait for its first payment. */
const isSettledWith = (row, now) => new Date(row.current_period_end ?? 0) > now
  && (row.subscription_status === 'trialing' || (row.subscription_status === 'active' && Boolean(row.subscription_first_paid_at)));

/**
 * Ask Stripe about a school whose bill doesn't look right from here: it was
 * once at checkout, and isn't recorded as paid up. An event that never arrived
 * would otherwise leave a school that paid read-only, or one that stopped
 * paying at work. Never throws.
 * @param {string} code
 * @param {object} stripe
 * @param {{ now?: Date, always?: boolean }} [options] `always`: also when it looks right (the school asked)
 */
async function checkSchool(code, stripe, { now = new Date(), always = false } = {}) {
  let customer = null;
  try {
    const row = await getSchoolBilling(code);
    customer = row?.stripe_customer_id;
    if (!customer || billingStateOf(row, now) === 'exempt' || (!always && isSettledWith(row, now))) return;
    const ids = new Set((await stripe.listSubscriptions(customer)).map((s) => s.id));
    // One that has ended is not in that list, and its row may not know.
    if (hasLiveSubscription(row)) ids.add(row.stripe_subscription_id);
    for (const id of ids) await lookAt(stripe, id);
  } catch (err) {
    logger.warn({ err: bareError(err), school: code }, 'Billing: a school could not be checked with Stripe');
    // Not written down as an ended subscription: a key for the wrong mode, or
    // another account's, knows none of our customers, and would lock every
    // school out.
    if (err instanceof StripeError && err.code === 'resource_missing' && err.param === 'customer') {
      follow(() => noticeProblem('customer_gone', { customerId: customer, school: code }));
    }
  }
}

module.exports = { handles, handleEvent, lookAt, checkSchool, settled, failsEveryTime };
