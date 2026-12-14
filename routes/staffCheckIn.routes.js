// routes/staffCheckIn.routes.js — /api/staff-check-in (staff only)
//
// Own check-in: every staff account. The board, fixes, settings and export:
// staff_attendance. Belongs to no school year, so it is mounted before
// resolveSchoolYear: a teacher with last year picked can still check in.

const express = require('express');
const rateLimit = require('express-rate-limit');
const c = require('../controllers/staffCheckIn.controller');
const { requireStaffAccess, requirePermission } = require('../middleware/access');

const router = express.Router();
router.use(requireStaffAccess);

// Per person, not per network: a whole staff room shares one address.
const perPerson = (max, message) => rateLimit({
  windowMs: 60 * 1000,
  max,
  standardHeaders: true,
  legacyHeaders: false,
  keyGenerator: (req) => req.user.userId,
  message: { status: 'failed', message },
});
const tapLimiter = perPerson(20, 'Too many taps. Wait a minute and try again.');
const seenLimiter = perPerson(30, 'Too many requests.');

router.get('/today', c.getToday);
router.post('/tap', tapLimiter, c.postTap);
router.post('/absent', tapLimiter, c.postAbsent);
router.post('/seen', seenLimiter, c.postSeen);

const office = requirePermission('staff_attendance');
router.get('/board', office, c.getBoard);
router.get('/people/:userId/day', office, c.getPersonDay);
router.post('/taps', office, c.addTap);
router.patch('/taps/:eventId', office, c.changeTap);
router.post('/taps/:eventId/remove', office, c.removeTap);
router.get('/export', office, c.getExport);

router.get('/setup', office, c.getSetup);
router.put('/setup/settings', office, c.saveSettings);
router.post('/setup/networks', office, c.addNetwork);
router.patch('/setup/networks/:id', office, c.renameNetwork);
router.delete('/setup/networks/:id', office, c.removeNetwork);
router.post('/setup/wifi-free-days', office, c.addFreeDay);
router.patch('/setup/wifi-free-days/:id', office, c.updateFreeDay);
router.delete('/setup/wifi-free-days/:id', office, c.removeFreeDay);
router.put('/setup/expected-times/:userId', office, c.setOverride);
router.delete('/setup/expected-times/:userId', office, c.clearOverride);

module.exports = router;
