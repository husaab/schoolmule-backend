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
// days, and so does one that finds a key of another account: nothing Stripe says
// with that is believed. One that would fail every time is put aside, and the
// owner told.

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const audit = require('../audit/auditLog');
const standing = require('../schools/standing');
const { syncSubscription, CHANGED } = require('./subscriptions');
const { isMissing, StripeError, StripeIdError, WrongAccountError } = require('./stripe');
const { hasLiveSubscription, billingStateOf, isAgreed } = require('./state');
const { getSchoolBilling } = require('./billing');
const { sendDueNotices, claimNotice, releaseNotice } = require('./notices');
const { torontoDay } = require('../schools/defaults');
const { noticeProblem, PROBLEMS } = require('./emails');
const unknownCustomers = require('./unknownCustomers');
const cards = require('./cards');
const { settle } = require('./agreedPlan');
const { withSchoolLock } = require('./locks');
const shown = require('./shown');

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
  // It can't be charged at all: with tax on, the school's address isn't one Stripe can place.
  'invoice.finalization_failed': ofInvoice,
};
const isNewCard = (event) => event.type === 'checkout.session.completed' && event.data?.object?.mode === 'setup';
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
  const running = work().catch((err) => logger.error({ err: bareError(err) }, 'Billing: what follows a change failed')).finally(() => pending.delete(running));
  pending.add(running);
  return running;
}
/** Resolves once everything started so far is done (tests). */
const settled = async () => { while (pending.size) await Promise.all(pending); };

/** A key that isn't for a school's account: written nowhere at the school, and the owner hears of it. */
const reportWrongAccount = (stripe, school) => follow(() => unknownCustomers.report(stripe, school));

// Said once, though every daily look finds it: it stays so until the owner does
// something about it. A plan changed by hand is put back, so the next time is another one.
const ONCE = {
  plan_by_hand: ({ subscriptionId }) => subscriptionId,
  discount_by_hand: ({ subscriptionId }) => subscriptionId,
  plan_changed_by_hand: ({ subscriptionId }) => `${subscriptionId}:${torontoDay(new Date())}`,
  customer_deleted: ({ customer }) => customer,
  not_needed: ({ subscriptionId }) => `${subscriptionId}:${torontoDay(new Date()).slice(0, 7)}`, // and again next month: it is being charged
};
/** @param {{ school: string, subscriptionId?: string|null, customer?: string|null }} about */
async function tellProblem(problem, about) {
  if (!ONCE[problem] || !about.school) return noticeProblem(problem, about);
  const kind = `owner:${problem}:${ONCE[problem](about)}`;
  if (!(await claimNotice(about.school, kind))) return false;
  const sent = await noticeProblem(problem, about);
  if (!sent) await releaseNotice(about.school, kind);
  return sent;
}
const reportProblem = (problem, about) => { follow(() => tellProblem(problem, about)); };

/** Send a school's due emails, without anybody waiting for them. */
const tellSoon = (school) => { follow(() => sendDueNotices(school)); };

/** After a look at a subscription is committed: it counts at once on this server, and people are told. */
function afterSync({ school, problem }, subscriptionId) {
  if (school) { standing.refresh(school); shown.forget(school); }
  if (problem) logger[PROBLEMS[problem] ? 'error' : 'warn']({ problem, subscriptionId, school }, 'Billing: a subscription needs looking at');
  return follow(async () => {
    if (PROBLEMS[problem]) await tellProblem(problem, { subscriptionId, school });
    if (school) await sendDueNotices(school);
  });
}

/** Somebody at the school is at it: whoever asked does so again. */
const busy = () => Object.assign(new Error('Somebody is doing something about the bill of this school'), { code: 'school_busy' });
const WAIT_MS = 5_000;

/**
 * Make Stripe what was agreed with a founder school (agreedPlan.js), when nobody
 * at the school asked for it: start the plan its card was added for, or put back
 * a price that somebody changed there. Written to the school's log.
 * @returns {Promise<string|null>} its subscription's id
 */
async function settleAgreed(stripe, code) {
  const { id, did, problem, customer } = await withSchoolLock(code, busy, async (stillMine) => {
    const row = await getSchoolBilling(code);
    return isAgreed(row) ? { ...await settle(stripe, row, stillMine), customer: row.stripe_customer_id } : { id: null, did: null };
  }, { waitMs: WAIT_MS });
  if (problem) reportProblem(problem, { school: code, subscriptionId: id, customer });
  if (did === 'started') await audit.record({ school: code, action: 'billing.plan_start', entityType: 'school', summary: 'Card added, and the agreed plan started', source: 'system' });
  if (did === 'changed') logger.warn({ school: code }, "Billing: the prices Stripe had for a school's agreed plan were not the agreed ones, and were put right");
  return id;
}

const schoolOfCustomer = 'SELECT school_code::text AS code FROM schools WHERE stripe_customer_id = $1';

/**
 * A school's administrator typed in a new card and may have closed the page
 * before it said so. The event only says whose: which card, Stripe is asked.
 */
async function takeNewCard(stripe, customer) {
  const { rows: [school] } = customer ? await db.query(schoolOfCustomer, [customer]) : { rows: [] };
  const row = school && await getSchoolBilling(school.code);
  if (row && isAgreed(row) && !hasLiveSubscription(row)) {
    const id = await settleAgreed(stripe, row.code);
    if (id) await lookAt(stripe, id);
    return { school: row.code, problem: null };
  }
  if (!row?.stripe_subscription_id) return { school: row?.code ?? null, problem: null };
  // Under the school's lock: the page says the same at about the same moment, and it is to be done, and logged, once.
  await withSchoolLock(row.code, busy, () => changeCard(stripe, row), { waitMs: WAIT_MS });
  shown.forget(row.code);
  return { school: row.code, problem: null };
}

async function changeCard(stripe, row) {
  let sub;
  try {
    sub = await stripe.retrieveSubscription(row.stripe_subscription_id);
  } catch (err) {
    if (!isMissing(err)) throw err;
    if (!(await stripe.findCustomer(row.stripe_customer_id))) throw new WrongAccountError(row.code);
    return;
  }
  // 'new' once: when the page has said it already, or Stripe sends this again, it is the same card by then.
  if (sub.status !== 'canceled' && sub.customer?.id === row.stripe_customer_id && await cards.useNewestCard(stripe, row, sub) === 'new') {
    await audit.record({ school: row.code, action: 'billing.card_change', entityType: 'school', summary: 'Card changed on Plan and billing', source: 'system' });
  }
}

const nameOf = (err) => String(err.code ?? err.name).slice(0, 100);

/**
 * Handle one verified event.
 * @returns {Promise<'handled'|'repeat'>}; throws when it has to be delivered again
 */
async function handleEvent(event, stripe) {
  const { rows: [{ handled_at: before }] } = await db.query(insertEvent, [event.id, event.type]);
  if (before) return 'repeat';
  const object = event.data?.object ?? {};
  const subscriptionId = SUBSCRIPTION_OF[event.type](object);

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
    const card = isNewCard(event) ? await takeNewCard(stripe, idOf(object.customer)) : null;
    result = subscriptionId
      ? await syncSubscription(stripe, subscriptionId, once, idOf(object.customer))
      : await once(async () => card ?? { school: null, problem: null });
  } catch (err) {
    if (!failsEveryTime(err)) {
      await db.query(markFailed, [event.id, nameOf(err)]).catch(() => {});
      if (err instanceof WrongAccountError) reportWrongAccount(stripe, err.school);
      throw err;
    }
    logger.error({ err: bareError(err), eventId: event.id, type: event.type }, 'Billing: an event can never be handled; it is put aside');
    await db.query(markHandled, [event.id, null, nameOf(err)]);
    follow(() => noticeProblem('event_failed', { eventId: event.id }));
    return 'handled';
  }
  if (!result) return 'repeat';
  if (subscriptionId) afterSync(result, subscriptionId);
  if (event.type === 'invoice.finalization_failed' && result.school) follow(() => noticeProblem('invoice_stuck', { subscriptionId, school: result.school }));
  return 'handled';
}

/** Ask Stripe about one subscription, outside of any event. */
async function lookAt(stripe, subscriptionId) {
  const result = await syncSubscription(stripe, subscriptionId, inTransaction);
  afterSync(result, subscriptionId);
  return result;
}

/** A customer's subscriptions that have not ended; none when the customer was deleted. */
async function subscriptionsOf(stripe, code, customer) {
  try {
    return await stripe.listSubscriptions(customer);
  } catch (err) {
    if (!isMissing(err)) throw err;
    if (!(await stripe.findCustomer(customer))) throw new WrongAccountError(code);
    return [];
  }
}

/**
 * Ask Stripe about a school that was ever at checkout, however right its bill
 * looks from here. An event that never arrived would otherwise leave a school
 * that paid read-only, or one that cancelled its year at work for the rest of it.
 * Never throws.
 * @param {string} code
 * @param {object} stripe
 * @param {{ now?: Date }} [options]
 * @returns {Promise<'nothing'|'asked'|'failed'>} `nothing`: there was nothing to ask
 */
async function checkSchool(code, stripe, { now = new Date() } = {}) {
  try {
    const row = await getSchoolBilling(code);
    const customer = row?.stripe_customer_id;
    const live = Boolean(row) && hasLiveSubscription(row);
    if (!customer || billingStateOf(row, now) === 'exempt') {
      // It pays nothing, and its row says that Stripe charges it: a stop that couldn't be written down, or a mistake.
      if (!live) return 'nothing';
      await lookAt(stripe, row.stripe_subscription_id);
      return 'asked';
    }
    const ids = new Set((await subscriptionsOf(stripe, code, customer)).map((s) => s.id));
    // One that has ended is not in that list, and its row may not know.
    if (live) ids.add(row.stripe_subscription_id);
    if (isAgreed(row)) ids.add(await settleAgreed(stripe, code));
    ids.delete(null);
    for (const id of ids) await lookAt(stripe, id);
    return 'asked';
  } catch (err) {
    logger.warn({ err: bareError(err), school: code }, 'Billing: a school could not be checked with Stripe');
    if (err instanceof WrongAccountError) reportWrongAccount(stripe, code);
    return 'failed';
  }
}

module.exports = { handles, handleEvent, lookAt, checkSchool, reportWrongAccount, reportProblem, tellSoon, settled, failsEveryTime };
