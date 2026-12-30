// controllers/billing.controller.js: /api/billing
//
// Admin Panel -> Plan and billing. The school is always the signed-in person's
// own, from their session: no route reads one from the address or the body.
const logger = require('../logger');
const { bareError } = require('../utils/bareError');
const { billingOn } = require('../services/billing/rules');
const { getSchoolBilling, schoolView } = require('../services/billing/billing');
const { startCheckout, startOver, openPortal, BillingError } = require('../services/billing/checkout');
const { clientFromEnv, StripeError } = require('../services/billing/stripe');
const { checkSchool } = require('../services/billing/events');

const refuse = (res, status, code, message) => res.status(status).json({ status: 'failed', code, message });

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
    if (err instanceof BillingError) return refuse(res, err.status, err.code, err.message);
    logger.error({ err: bareError(err), school: req.user.school }, `Billing: could not ${what}`);
    if (err instanceof StripeError) return refuse(res, 502, 'STRIPE_UNAVAILABLE', "We couldn't reach the payment page. Try again in a minute.");
    return refuse(res, 500, 'SERVER_ERROR', `Could not ${what}. Try again.`);
  }
};

const viewOf = async (school) => {
  const row = await getSchoolBilling(school);
  if (!row) throw new BillingError(404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");
  return schoolView(row);
};

// GET /api/billing
const getBilling = answer('load your plan', (req) => viewOf(req.user.school));

// POST /api/billing/refresh: the same, after asking Stripe. For coming back
// from Stripe's pages, whose event may be on its way or lost. When Stripe
// doesn't answer, it is what is known here.
const refresh = answer('load your plan', async (req) => {
  const stripe = clientFromEnv();
  if (stripe) await checkSchool(req.user.school, stripe);
  return viewOf(req.user.school);
});

// POST /api/billing/checkout { plan, interval }
const checkout = answer('open the payment page', (req) => startCheckout({
  school: req.user.school, email: req.user.email, plan: req.body?.plan, interval: req.body?.interval, stripe: clientFromEnv(),
}));

// POST /api/billing/start-over: a plan cancelled before its first charge is ended
// now, and the plans can be chosen again. Answers as GET does.
const beginAgain = answer('clear your cancelled plan', async (req) => {
  await startOver({ school: req.user.school, stripe: clientFromEnv() });
  return viewOf(req.user.school);
});

// POST /api/billing/portal
const portal = answer('open your billing page', (req) => openPortal({ school: req.user.school, stripe: clientFromEnv() }));

module.exports = { requireBilling, getBilling, refresh, checkout, beginAgain, portal };
