// A bell device (the tablet or computer by the speakers). Mounted before
// verifyUser: it has no user, only its own token (requireBellDevice).
const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/bellsDevice.controller');
const requireBellDevice = require('../middleware/requireBellDevice');
const { hash } = require('../services/bells/devices');

const tooMany = { status: 'failed', code: 'TOO_MANY_TRIES', message: 'Too many tries. Wait a few minutes and try again.' };

// 10 codes per network every 15 minutes: 31^8 codes, each good for 10 minutes.
const pairLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 10, message: tooMany, standardHeaders: true, legacyHeaders: false });
// A device polls 12 times a minute; keyed by its token, so a school's devices don't share.
const syncLimiter = rateLimit({
  windowMs: 60 * 1000, max: 60, message: tooMany, standardHeaders: true, legacyHeaders: false,
  keyGenerator: (req) => (req.headers.authorization ? `bell:${hash(req.headers.authorization)}` : req.ip),
});

const router = express.Router();
router.post('/pair', pairLimiter, c.pair);
router.post('/sync', syncLimiter, requireBellDevice, c.sync);
router.post('/unpair', syncLimiter, requireBellDevice, c.unpair);

module.exports = router;
