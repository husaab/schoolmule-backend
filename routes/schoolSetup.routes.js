// Setting up a school from the inside: the Get started checklist, the school's
// own logo and its sign-up page's QR code. Mounted at /api/school-setup before
// resolveSchoolYear: none of it belongs to a school year, and that middleware
// refuses writes while a past year is selected.
const express = require('express');
const c = require('../controllers/schoolSetup.controller');
const { requirePermission } = require('../middleware/access');
const { singleImage } = require('../utils/imageUpload');

const router = express.Router();
const LOGO_MAX_BYTES = 5 * 1024 * 1024;
const schoolSetup = requirePermission('school_setup');

router.get('/', schoolSetup, c.getSetup);
router.post('/shared', schoolSetup, c.markShared);
router.post('/dismiss', schoolSetup, c.dismiss);
router.post('/reopen', schoolSetup, c.reopen);
router.put('/logo', schoolSetup, singleImage({ field: 'logo', maxBytes: LOGO_MAX_BYTES }), c.setLogo);
router.delete('/logo', schoolSetup, c.removeLogo);
// Whoever approves sign-ups hands out the sign-up page too (Admin Panel -> Sign-up page).
router.get('/signup-qr', requirePermission('users', 'school_setup'), c.signupQr);

module.exports = router;
