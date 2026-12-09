const express = require('express');
const controller = require('../controllers/shopPublic.controller');
const { honeypotValidation } = require('../middleware/spamProtection');

// The School Shop's public pages (no sign-in; an optional bearer token).
// Mounted ahead of the token guard in server.js. No limit of their own per
// network (slice 5: a school event's families all order on the school's
// Wi-Fi): the server's global limit (middleware/globalRateLimit.js, 1000 a
// minute per signed-in user, else per network) still applies, and so do the
// hidden bot field on orders, each product's most per order, an unpaid card
// order giving its stock back after an hour and an unpaid office order's
// hold running out.
const router = express.Router();

router.get('/:schoolSlug', controller.getShop);
router.post('/:schoolSlug/quote', controller.quote);
// The honeypot field forms use (`website`): a bot that fills it is answered as if it worked.
router.post('/:schoolSlug/orders', honeypotValidation, controller.placeOrder);

module.exports = router;
