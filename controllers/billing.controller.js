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
const { BillingError, refuse: refusal, ofStripe } = require('../services/billing/refusals');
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
    const said = err instanceof StripeError ? ofStripe(err) : err;
    // A refused card is the school's to know, not a fault.
    if (!(err instanceof BillingError) && said.code !== 'CARD_DECLINED') logger.error({ err: bareError(err), school: req.user.school }, `Billing: could not ${what}`);
    if (said instanceof BillingError) return refuse(res, said.status, said.code, said.message, said.data);
    return refuse(res, 500, 'SERVER_ERROR', `Could not ${what}. Try again.`);
  }
};

/** Everything the page shows, and which of its buttons do something now. */
async function viewOf(school) {
  const row = await getSchoolBilling(school);
  if (!row) throw refusal('SCHOOL_NOT_FOUND');
  const stripes = await manage.whatStripeHas(row, clientFromEnv({ timeoutMs: SHOW_TIMEOUT_MS }));
  const view = schoolView(row);
  const nextCharge = view.nextCharge && { ...view.nextCharge, ...stripes.next };
  return { ...view, nextCharge, publishableKey: publishableKey(), taxOn: billingTax(), ...stripes.has, can: manage.can(row, stripes.has), ...manage.cancelling(row, stripes) };
}

/** The same after something was done and logged. It was done: a page that can't be read now mustn't say otherwise. */
async function viewAfter(req) {
  try {
    return await viewOf(req.user.school);
  } catch (err) {
    logger.error({ err: bareError(err), school: req.user.school }, 'Billing: something was changed, and the page could not be read after it');
    throw refusal('DONE_RELOAD');
  }
}

const who = (req) => ({ school: req.user.school, stripe: clientFromEnv() });
const record = (req, action, summary, changes) => audit.record({ ...audit.actorOf(req), action, entityType: 'school', summary, ...(changes ? { changes } : {}) });

const recordStart = (req) => record(req, 'billing.plan_start', 'Card added on Plan and billing, and the agreed plan started');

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

// POST /api/billing/checkout { plan, interval } -> { clientSecret }. Nothing in the body for a plan that was agreed on:
// its form takes the card alone, and payment-method/confirm then starts the plan.
const checkout = answer('open the payment form', (req) => startCheckout({ ...who(req), email: req.user.email, plan: req.body?.plan, interval: req.body?.interval }));

// POST /api/billing/payment-method/session -> { clientSecret }
const cardSession = answer('open the card form', (req) => manage.cardSession(who(req)));

// POST /api/billing/payment-method/confirm
const confirmCard = answer('save the card', async (req) => {
  const did = await manage.useNewCard(who(req));
  if (did === 'started') await recordStart(req);
  if (did === 'changed') await record(req, 'billing.card_change', 'Card changed on Plan and billing');
  return viewAfter(req);
});

// POST /api/billing/pay-now
const payNow = answer('take the payment', async (req) => {
  const { paidCents, failed } = await manage.payNow(who(req));
  if (paidCents) await record(req, 'billing.pay', 'Payment made on Plan and billing', [{ key: 'paidCents', label: 'Paid (cents)', before: null, after: paidCents }]);
  if (failed) throw failed;
  return viewAfter(req);
});

// POST /api/billing/change-plan/preview { plan, interval }
const previewChange = answer('work out the change', (req) => manage.previewChange({ ...who(req), plan: req.body?.plan, interval: req.body?.interval }));

// POST /api/billing/change-plan { plan, interval, prorationDate, dueTodayCents, nextChargeCents }: the last three as the preview gave them
const changePlan = answer('change your plan', async (req) => {
  const { plan, interval, prorationDate, dueTodayCents, nextChargeCents } = req.body ?? {};
  const { before, after } = await manage.changePlan({ ...who(req), plan, interval, prorationDate, dueTodayCents, nextChargeCents });
  await record(req, 'billing.plan_change', 'Plan changed on Plan and billing', [{ key: 'plan', label: 'Plan', before, after }]);
  return viewAfter(req);
});

// POST /api/billing/cancel
const cancel = answer('cancel your plan', async (req) => {
  const ends = await manage.cancel(who(req));
  if (ends) await record(req, 'billing.cancel', ends === 'now' ? 'Plan cancelled at once on Plan and billing' : 'Plan cancelled on Plan and billing, from the end of what is paid for');
  return viewAfter(req);
});

// POST /api/billing/resume
const resume = answer('keep your plan', async (req) => {
  if (await manage.resume(who(req))) await record(req, 'billing.resume', 'Cancelled plan kept after all on Plan and billing');
  return viewAfter(req);
});

// POST /api/billing/start-over: a plan cancelled before its first charge, which
// Stripe still has, is ended now, and the plans can be chosen again.
const startOver = answer('clear your cancelled plan', async (req) => {
  await manage.startOver(who(req));
  await record(req, 'billing.cancel', 'Plan cancelled before its first charge cleared on Plan and billing');
  return viewAfter(req);
});

// GET /api/billing/invoices
const listInvoices = answer('load your invoices', async (req) => ({ invoices: await manage.invoices(who(req)) }));

// PUT /api/billing/details { name, email, address: { line1, line2, city, province, postalCode, country } | null }
const saveDetails = answer('save the billing details', async (req) => {
  const { name, email, address } = req.body ?? {};
  const did = await manage.saveDetails({ ...who(req), name, email, address });
  // Not what they are: a log never carries an address.
  await record(req, 'billing.details', 'Billing details changed on Plan and billing');
  if (did === 'started') await recordStart(req);
  return viewAfter(req);
});

module.exports = {
  requireBilling, getBilling, refresh, checkout, cardSession, confirmCard, payNow, previewChange, changePlan, cancel, resume, startOver, listInvoices, saveDetails,
};
