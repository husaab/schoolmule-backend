// controllers/billing.controller.js: /api/billing
//
// Admin Panel -> Plan and billing. The school is always the signed-in person's
// own, from their session: no route reads one, or an id of anything in Stripe,
// from the address or the body. Everything that changes something answers with
// the page as it is then, as GET does, and is written to the school's log.
const logger = require('../logger');
const { bareError } = require('../utils/bareError');
const audit = require('../services/audit/auditLog');
const { billingOn, billingTax } = require('../services/billing/rules');
const { getSchoolBilling, schoolView } = require('../services/billing/billing');
const { startCheckout } = require('../services/billing/checkout');
const manage = require('../services/billing/manage');
const { BillingError, refuse: refusal } = require('../services/billing/refusals');
const { clientFromEnv, publishableKey, StripeError } = require('../services/billing/stripe');
const { checkSchool } = require('../services/billing/events');

// The page waits for this one, and can do without it.
const SHOW_TIMEOUT_MS = 6_000;

const refuse = (res, status, code, message, data) => res.status(status).json({ status: 'failed', code, message, ...data });

/** While BILLING is off there is nothing here, and asking says so. */
const requireBilling = (req, res, next) => {
  if (billingOn()) return next();
  if (req.method === 'GET' && req.path === '/') return res.json({ enabled: false });
  return refuse(res, 404, 'NOT_FOUND', 'Not found');
};

const answer = (what, fn) => async (req, res) => {
  try {
    return res.json(await fn(req));
  } catch (err) {
    if (err instanceof BillingError) return refuse(res, err.status, err.code, err.message, err.data);
    logger.error({ err: bareError(err), school: req.user.school }, `Billing: could not ${what}`);
    if (err instanceof StripeError) return refuse(res, 502, 'STRIPE_UNAVAILABLE', "We couldn't reach the payment service, and nothing was changed. Try again in a minute.");
    return refuse(res, 500, 'SERVER_ERROR', `Could not ${what}. Try again.`);
  }
};

/** Everything the page shows, and which of its buttons do something now. */
async function viewOf(school) {
  const row = await getSchoolBilling(school);
  if (!row) throw refusal('SCHOOL_NOT_FOUND');
  const has = await manage.whatStripeHas(row, clientFromEnv({ timeoutMs: SHOW_TIMEOUT_MS }));
  return { ...schoolView(row), publishableKey: publishableKey(), taxOn: billingTax(), ...has, can: manage.can(row, has), cancelEnds: manage.cancelEnds(row, has) };
}

const who = (req) => ({ school: req.user.school, stripe: clientFromEnv() });
const record = (req, action, summary, changes) => audit.record({ ...audit.actorOf(req), action, entityType: 'school', summary, ...(changes ? { changes } : {}) });

// GET /api/billing
const getBilling = answer('load your plan', (req) => viewOf(req.user.school));

// POST /api/billing/refresh: the same, after asking Stripe. For when the payment
// form is done, whose event may be on its way or lost. When Stripe doesn't
// answer, it is what is known here.
const refresh = answer('load your plan', async (req) => {
  const stripe = clientFromEnv();
  if (stripe) await checkSchool(req.user.school, stripe);
  return viewOf(req.user.school);
});

// POST /api/billing/checkout { plan, interval } -> { clientSecret }
const checkout = answer('open the payment form', (req) => startCheckout({ ...who(req), email: req.user.email, plan: req.body?.plan, interval: req.body?.interval }));

// POST /api/billing/payment-method/session -> { clientSecret }
const cardSession = answer('open the card form', (req) => {
  if (!publishableKey()) throw refusal('BILLING_NOT_READY');
  return manage.cardSession(who(req));
});

// POST /api/billing/payment-method/confirm
const confirmCard = answer('save the card', async (req) => {
  if (await manage.useNewCard(who(req))) await record(req, 'billing.card_change', 'Card changed on Plan and billing');
  return viewOf(req.user.school);
});

// POST /api/billing/pay-now
const payNow = answer('take the payment', async (req) => {
  const cents = await manage.payNow(who(req));
  if (cents) await record(req, 'billing.pay', 'Payment made on Plan and billing', [{ key: 'paidCents', label: 'Paid (cents)', before: null, after: cents }]);
  return viewOf(req.user.school);
});

// POST /api/billing/change-plan/preview { plan, interval }
const previewChange = answer('work out the change', (req) => manage.previewChange({ ...who(req), plan: req.body?.plan, interval: req.body?.interval }));

// POST /api/billing/change-plan { plan, interval, prorationDate, dueTodayCents, nextChargeCents }: the last three as the preview gave them
const changePlan = answer('change your plan', async (req) => {
  const { plan, interval, prorationDate, dueTodayCents, nextChargeCents } = req.body ?? {};
  const { before, after } = await manage.changePlan({ ...who(req), plan, interval, prorationDate, dueTodayCents, nextChargeCents });
  await record(req, 'billing.plan_change', 'Plan changed on Plan and billing', [{ key: 'plan', label: 'Plan', before, after }]);
  return viewOf(req.user.school);
});

// POST /api/billing/cancel
const cancel = answer('cancel your plan', async (req) => {
  const ends = await manage.cancel(who(req));
  if (ends) await record(req, 'billing.cancel', ends === 'now' ? 'Plan cancelled at once on Plan and billing' : 'Plan cancelled on Plan and billing, from the end of what is paid for');
  return viewOf(req.user.school);
});

// POST /api/billing/resume
const resume = answer('keep your plan', async (req) => {
  if (await manage.resume(who(req))) await record(req, 'billing.resume', 'Cancelled plan kept after all on Plan and billing');
  return viewOf(req.user.school);
});

// POST /api/billing/start-over: a plan cancelled before its first charge, which
// Stripe still has, is ended now, and the plans can be chosen again.
const startOver = answer('clear your cancelled plan', async (req) => {
  await manage.startOver(who(req));
  await record(req, 'billing.cancel', 'Plan cancelled before its first charge cleared on Plan and billing');
  return viewOf(req.user.school);
});

// GET /api/billing/invoices
const listInvoices = answer('load your invoices', async (req) => ({ invoices: await manage.invoices(who(req)) }));

// PUT /api/billing/details { name, email, address: { line1, line2, city, province, postalCode, country } | null }
const saveDetails = answer('save the billing details', async (req) => {
  const { name, email, address } = req.body ?? {};
  await manage.saveDetails({ ...who(req), name, email, address });
  // Not what they are: a log never carries an address.
  await record(req, 'billing.details', 'Billing details changed on Plan and billing');
  return viewOf(req.user.school);
});

module.exports = {
  requireBilling, getBilling, refresh, checkout, cardSession, confirmCard, payNow, previewChange, changePlan, cancel, resume, startOver, listInvoices, saveDetails,
};
