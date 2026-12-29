// Mounted at /api/public/schools ahead of verifyUser (server.js): the public
// /signup directory, which a signed-out visitor loads, and the lookups for a
// school that isn't in it (one that made itself: its own link, or a search).
// Names and logos only.
const express = require('express');
const rateLimit = require('express-rate-limit');
const { listDirectory } = require('../controllers/observeSchools.controller');
const c = require('../controllers/publicSchools.controller');
const { keyOf } = require('../services/staffCheckIn/network');

// A search is asked while a name is typed. An IPv6 network counts whole.
const searchLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  message: { status: 'failed', code: 'TOO_MANY', message: 'Too many searches. Wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => keyOf(req.ip) ?? req.ip,
});

const router = express.Router();

router.get('/', listDirectory);
router.get('/find', searchLimiter, c.find);
router.get('/by-slug/:slug', c.bySlug);

// Anything else ends here, not at verifyUser: its 401 would sign the browser out.
router.use(c.notFound);

module.exports = router;
