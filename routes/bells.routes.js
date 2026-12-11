// School bells, for staff who hold `bells` (the School Bells page).
// Mounted before resolveSchoolYear: bells belong to no school year, and that
// middleware refuses writes while a past year is selected.
const express = require('express');
const c = require('../controllers/bells.controller');
const { requirePermission } = require('../middleware/access');

const router = express.Router();
router.use(requirePermission('bells'));

router.get('/', c.getPage);
router.post('/', c.createBell);
router.patch('/settings', c.updateSettings);

router.get('/timetable', c.getTimetable);
router.post('/timetable', c.addFromTimetable);

router.put('/days/:date', c.saveDay);
router.delete('/days/:date', c.deleteDay);

router.post('/sounds', c.receiveSound, c.addSound);
router.patch('/sounds/:soundId', c.renameSound);
router.delete('/sounds/:soundId', c.deleteSound);

router.get('/devices', c.getDevices);
router.post('/devices', c.createDevice);
router.post('/devices/:deviceId/code', c.newCode);
router.patch('/devices/:deviceId', c.renameDevice);
router.delete('/devices/:deviceId', c.deleteDevice);

router.post('/ring', c.ring);
router.post('/stop', c.stop);

// After the fixed paths above.
router.patch('/:bellId', c.updateBell);
router.delete('/:bellId', c.deleteBell);

module.exports = router;
