const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/billing.controller');
const { requireFullAdmin } = require('../middleware/access');

// /api/billing: the signed-in person's own school's plan. Full administrators
// only, and a 404 while BILLING is off (GET / says so instead). All of it stays
// open to a read-only school (config/readOnlyAllowed.js): this is the way out.
const router = express.Router();

router.use(c.requireBilling);
router.use(requireFullAdmin);

/** Too soon: with the seconds until it may be asked again. */
const tooSoon = (message) => (req, res) => res.status(429).json({
  status: 'failed', code: 'TOO_MANY_TRIES', message, retryAfterSeconds: Math.max(1, Math.ceil((req.rateLimit.resetTime - Date.now()) / 1000)),
});
const inTenMinutes = (max, keyGenerator) => rateLimit({
  windowMs: 10 * 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator,
  handler: tooSoon('Too many tries. Wait a few minutes and try again.'),
});
const perPerson = (max) => inTenMinutes(max, (req) => req.user.userId);
const perSchool = (max) => inTenMinutes(max, (req) => req.user.school);

// Each press asks Stripe several things.
const stripeLimiter = perPerson(30);
// Looking at what each plan would cost, and at the invoices.
const lookLimiter = perPerson(60);
// Each try is a charge the bank sees, and a card being guessed at looks like this.
// More people at one school don't make it more tries.
const payLimiters = [perPerson(10), perSchool(20)];
const changeLimiters = [perPerson(10), perSchool(20)];

// Asking Stripe again, once every ten seconds a school, whoever asks.
const refreshLimiter = rateLimit({
  windowMs: 10 * 1000,
  max: 1,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.school,
  handler: tooSoon('Wait a few seconds and try again.'),
});

router.get('/', c.getBilling);
router.post('/refresh', refreshLimiter, c.refresh);
router.post('/checkout', stripeLimiter, c.checkout);
router.post('/payment-method/session', stripeLimiter, c.cardSession);
router.post('/payment-method/confirm', stripeLimiter, c.confirmCard);
router.post('/pay-now', payLimiters, c.payNow);
router.post('/change-plan/preview', lookLimiter, c.previewChange);
router.post('/change-plan', changeLimiters, c.changePlan);
router.post('/cancel', stripeLimiter, c.cancel);
router.post('/resume', stripeLimiter, c.resume);
router.post('/start-over', stripeLimiter, c.startOver);
router.get('/invoices', lookLimiter, c.listInvoices);
router.put('/details', stripeLimiter, c.saveDetails);

module.exports = router;
module.exports.limiters = [refreshLimiter, stripeLimiter, lookLimiter, ...payLimiters, ...changeLimiters];
