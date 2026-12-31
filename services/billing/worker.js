// services/billing/worker.js
//
// Once a day, from 8 in the morning in Toronto: asks Stripe about every school
// that has a customer there, makes sure it has the prices agreed with a founder
// school (agreedPlan.js), and sends the emails that are due because time went by
// (a trial about to end, ended, a school now read-only).
//
// Runs only where BILLING=on and BILLING_WORKER=on, which are set on Railway
// alone: a local backend talks to the production database and must never email
// a school. Two servers, or a restart, send nothing twice (notices.js).

const db = require('../../config/database');
const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { torontoNow } = require('../staffCheckIn/clock');
const { billingOn } = require('./rules');
const { clientFromEnv, publishableKey, testKeyRefused } = require('./stripe');
const { checkSchool, settled } = require('./events');
const { sendDueNotices } = require('./notices');
const unknownCustomers = require('./unknownCustomers');

const CHECK_MS = 30 * 60 * 1000;
const FROM_MINUTE = 8 * 60;

let timer = null;
let lastDay = null;
let running = false;

const enabled = () => billingOn() && process.env.BILLING_WORKER === 'on';

// A suspended school hears nothing, but its subscription goes on. One that pays
// nothing is looked at while its row says that Stripe still charges it.
const selectSchools = `
  SELECT school_code::text AS code FROM schools
  WHERE ((origin = 'self_serve' OR billing_started_at IS NOT NULL) AND NOT billing_exempt AND (status = 'active' OR stripe_customer_id IS NOT NULL))
     OR (stripe_subscription_id IS NOT NULL AND subscription_status IS DISTINCT FROM 'canceled')
  ORDER BY 1`;

/**
 * One pass over every school there is a bill for.
 * @returns {Promise<boolean>} false when Stripe was asked and never answered
 */
async function sweep(now = new Date()) {
  const stripe = clientFromEnv();
  if (stripe) await unknownCustomers.recheck(stripe).catch((err) => logger.warn({ err: bareError(err) }, "Billing: the schools' customers could not be checked with Stripe"));
  const { rows } = await db.query(selectSchools);
  const came = { asked: 0, failed: 0, nothing: 0 };
  for (const { code } of rows) {
    if (stripe) came[await checkSchool(code, stripe, { now })] += 1;
    await settled();
    await sendDueNotices(code, now);
  }
  return came.asked > 0 || came.failed === 0;
}

async function tick(now = new Date()) {
  const { date, minute } = torontoNow(now);
  if (!enabled() || running || lastDay === date || minute < FROM_MINUTE) return;
  running = true;
  try {
    // Stripe was away: again at the next look, half an hour on. No email goes twice.
    if (await sweep(now)) lastDay = date;
    else logger.error('Billing worker: Stripe answered nothing about any school; it is asked again in half an hour');
  } catch (err) {
    logger.error({ err: bareError(err) }, 'Billing worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (billingOn() && testKeyRefused()) {
    logger.error('BILLING_STRIPE_SECRET_KEY is a test key: nobody can pay until it is a live one, or BILLING_ALLOW_TEST_KEY=on says a test key is meant');
  }
  if (billingOn() && clientFromEnv() && !publishableKey()) {
    logger.error('BILLING_STRIPE_PUBLISHABLE_KEY is missing, or is for another mode than the secret key: nobody can pay until it is right');
  }
  if (billingOn() && !enabled()) {
    logger.error('BILLING is on and BILLING_WORKER is not: schools get no emails about their trial or plan, and one whose Stripe event is lost stays wrong');
  }
  if (!enabled() || timer) return;
  timer = setInterval(tick, CHECK_MS);
  timer.unref();
  void tick();
  logger.info('Billing worker started');
}

function stopWorker() {
  clearInterval(timer);
  timer = null;
  lastDay = null;
}

module.exports = { sweep, tick, startWorker, stopWorker, enabled };
