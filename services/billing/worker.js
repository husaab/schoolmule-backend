// services/billing/worker.js
//
// Once a day, from 8 in the morning in Toronto: asks Stripe about every school
// that has a customer there, and sends the emails that are due because time went
// by (a trial about to end, ended, a school now read-only).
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

// A suspended school hears nothing, but its subscription goes on.
const selectSchools = `
  SELECT school_code::text AS code FROM schools
  WHERE origin = 'self_serve' AND NOT billing_exempt AND (status = 'active' OR stripe_customer_id IS NOT NULL) ORDER BY 1`;

/** One pass over every school there is a bill for. */
async function sweep(now = new Date()) {
  const stripe = clientFromEnv();
  if (stripe) await unknownCustomers.recheck(stripe).catch((err) => logger.warn({ err: bareError(err) }, "Billing: the schools' customers could not be checked with Stripe"));
  const { rows } = await db.query(selectSchools);
  for (const { code } of rows) {
    if (stripe) await checkSchool(code, stripe, { now });
    await settled();
    await sendDueNotices(code, now);
  }
}

async function tick(now = new Date()) {
  const { date, minute } = torontoNow(now);
  if (!enabled() || running || lastDay === date || minute < FROM_MINUTE) return;
  running = true;
  try {
    await sweep(now);
    lastDay = date;
  } catch (err) {
    logger.error({ err: bareError(err) }, 'Billing worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (billingOn() && testKeyRefused()) {
    logger.error('BILLING_STRIPE_SECRET_KEY is a test key and this is the production server: nobody can pay until it is a live one, or BILLING_ALLOW_TEST_KEY=on says a test key is meant');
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
