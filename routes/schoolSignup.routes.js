// Mounted at /api/public/school-signup ahead of verifyUser (server.js): a
// principal starts their own school on /start. No sign-in, and a token the
// browser still carries is ignored. Every body is parsed here, not in
// server.js: they are small, and an unreadable one must not reach the shared
// error log with a code in it.
//
// These limiters only take the edge off a flood. They are in memory and
// restart with the server: the limits that count are in Postgres
// (services/schoolSignup).
const express = require('express');
const rateLimit = require('express-rate-limit');
const { keyOf } = require('../services/staffCheckIn/network');
const c = require('../controllers/schoolSignup.controller');

const limiter = (max) => rateLimit({
  windowMs: 15 * 60 * 1000,
  max,
  message: { status: 'failed', code: 'TOO_MANY', message: 'Too many tries. Wait a few minutes and try again.' },
  standardHeaders: true,
  legacyHeaders: false,
  // An IPv6 network counts whole, as in services/schoolSignup.
  keyGenerator: (req) => keyOf(req.ip) ?? req.ip,
});

const router = express.Router();
router.use((_req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
router.use(express.json({ limit: '10kb' }));

router.get('/status', c.status);
router.post('/code', limiter(30), c.requestCode);
router.post('/verify', limiter(60), c.verifyCode);
router.post('/google', limiter(30), c.continueWithGoogle);
// Asked while a name is typed.
router.post('/check', limiter(300), c.checkName);
router.post('/school', limiter(20), c.createSchool);

// Anything else ends here, not at verifyUser: its 401 would sign the browser out.
router.use(c.notFound);
router.use(c.badRequest);

module.exports = router;
