// Mounted at /api/observe/schools behind verifyUser + requirePlatformOwner (server.js).
const express = require('express');
const c = require('../controllers/observeSchools.controller');
const { singleImage } = require('../utils/imageUpload');

const router = express.Router();
const LOGO_MAX_BYTES = 5 * 1024 * 1024;

router.get('/', c.listSchools);
router.post('/', c.createSchool);
router.get('/signups', c.listSignups);
router.patch('/:code', c.updateSchool);
router.delete('/:code', c.deleteSchool);
router.post('/:code/move', c.moveSchool);
router.post('/:code/suspend', c.suspendSchool);
router.post('/:code/resume', c.resumeSchool);
router.post('/:code/trial', c.extendTrial);
router.post('/:code/billing-exempt', c.setBillingExempt);
router.post('/:code/custom-price', c.setCustomPrice);
router.post('/:code/forget-stripe-customer', c.forgetStripeCustomer);
router.post('/:code/billing/start', c.startBilling);
router.put('/:code/billing/terms', c.editTerms);
router.post('/:code/billing/stop', c.stopBilling);
router.post('/:code/billing/enforced', c.setEnforced);
router.put('/:code/logo', singleImage({ field: 'logo', maxBytes: LOGO_MAX_BYTES }), c.setLogo);
router.delete('/:code/logo', c.removeLogo);
router.patch('/:code/media-library', c.setMediaLibrary);
router.post('/:code/credit-authority', c.addCreditAuthority);
router.patch('/:code/credit-authority/:authorityId', c.changeCreditAuthority);
router.get('/:code/school-years', c.listSchoolYears);
router.get('/:code/admins', c.listAdmins);
router.post('/:code/admins', c.inviteAdmin);
router.post('/:code/admins/:userId/resend', c.resendAdminInvite);
router.delete('/:code/admins/:userId', c.revokeAdminInvite);

module.exports = router;
