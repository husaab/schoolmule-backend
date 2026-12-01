const express = require('express');
const rateLimit = require('express-rate-limit');
const controller = require('../controllers/shopPublic.controller');
const { honeypotValidation } = require('../middleware/spamProtection');

// The School Shop's public pages (no sign-in; an optional bearer token).
// Mounted ahead of the token guard in server.js. Limited per network.
const router = express.Router();

const limit = (windowMs, max, message) => rateLimit({
  windowMs,
  max,
  message: { status: 'failed', code: 'TOO_MANY_REQUESTS', message },
  standardHeaders: true,
  legacyHeaders: false,
});

const readLimiter = limit(60 * 1000, 120, 'Too many requests from this network. Please wait a little and try again.');
const quoteLimiter = limit(60 * 1000, 60, 'Too many requests from this network. Please wait a little and try again.');
const orderLimiter = limit(60 * 60 * 1000, 20, 'Too many orders from this network. Please wait a little and try again.');

router.get('/:schoolSlug', readLimiter, controller.getShop);
router.post('/:schoolSlug/quote', quoteLimiter, controller.quote);
// The honeypot field forms use (`website`): a bot that fills it is answered as if it worked.
router.post('/:schoolSlug/orders', orderLimiter, honeypotValidation, controller.placeOrder);

module.exports = router;
