// Mounted at /api/high-school before resolveSchoolYear: these settings belong
// to the school, not to one of its years.
const express = require('express');
const c = require('../controllers/highSchool.controller');
const { requirePermission } = require('../middleware/access');

const router = express.Router();
const schoolSetup = requirePermission('school_setup');

router.get('/settings', schoolSetup, c.getSettings);
router.put('/settings', schoolSetup, c.putSettings);
router.post('/credit-request', schoolSetup, c.requestCredits);

module.exports = router;
