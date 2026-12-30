const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/billing.controller');
const { requireFullAdmin } = require('../middleware/access');

// /api/billing: the signed-in person's own school's plan. Full administrators
// only, and a 404 while BILLING is off (GET / says so instead). It stays open
// to a read-only school (middleware/readOnlySchool.js): this is the way out.
const router = express.Router();

router.use(c.requireBilling);
router.use(requireFullAdmin);

/** Too soon: with the seconds until it may be asked again. */
const tooSoon = (message) => (req, res) => res.status(429).json({
  status: 'failed', code: 'TOO_MANY_TRIES', message, retryAfterSeconds: Math.max(1, Math.ceil((req.rateLimit.resetTime - Date.now()) / 1000)),
});

// Each press asks Stripe several things.
const stripeLimiter = rateLimit({
  windowMs: 10 * 60 * 1000,
  max: 30,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.userId,
  handler: tooSoon('Too many tries. Wait a few minutes and try again.'),
});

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
router.post('/start-over', stripeLimiter, c.beginAgain);
router.post('/portal', stripeLimiter, c.portal);

module.exports = router;
module.exports.stripeLimiter = stripeLimiter;
module.exports.refreshLimiter = refreshLimiter;
