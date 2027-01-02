// controllers/schoolSetup.controller.js: /api/school-setup
//
// The Get started page, School Settings -> School logo and Admin Panel ->
// Sign-up page. The school is always the signed-in person's own, from their
// session: no route reads one from the address or the body.
const logger = require('../logger');
const audit = require('../services/audit/auditLog');
const setup = require('../services/schoolSetup/setup');
const logos = require('../services/schools/logo');

const refuse = (res, status, code, message) => res.status(status).json({ status: 'failed', code, message });

/** Answers with what `fn(school, req)` resolves to; null means the school has no record. */
const answer = (what, fn) => async (req, res) => {
  try {
    const data = await fn(req.user.school, req);
    if (!data) return refuse(res, 404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");
    return res.json({ status: 'success', data });
  } catch (err) {
    logger.error({ err, school: req.user.school }, `School setup: could not ${what}`);
    return refuse(res, 500, 'SERVER_ERROR', `Could not ${what}. Try again.`);
  }
};

const record = (req, action, summary) => audit.record({ ...audit.actorOf(req), action, entityType: 'school', summary });

// GET /api/school-setup
const getSetup = answer('load the setup checklist', (school, req) => setup.getSetup(school, req.user.userId));

// POST /api/school-setup/shared
const markShared = answer('save that', (school) => setup.markShared(school));

// POST /api/school-setup/dismiss and /reopen
const dismiss = answer('hide the setup checklist', (school) => setup.setDismissed(school, true));
const reopen = answer('show the setup checklist', (school) => setup.setDismissed(school, false));

// PUT /api/school-setup/logo (multipart "logo": JPEG, PNG or WebP)
const setLogo = answer('save the logo', async (school, req) => {
  const out = await logos.setSchoolLogo(school, req.image.buffer);
  if (out) await record(req, 'school.logo_set', 'School logo uploaded');
  return out;
});

// DELETE /api/school-setup/logo
const removeLogo = answer('remove the logo', async (school, req) => {
  if (!(await logos.removeSchoolLogo(school))) return null;
  await record(req, 'school.logo_remove', 'Uploaded school logo removed');
  return { logoUrl: null };
});

// GET /api/school-setup/signup-qr
const signupQr = answer('draw the QR code', (school) => setup.signupQr(school));

module.exports = { getSetup, markShared, dismiss, reopen, setLogo, removeLogo, signupQr };
