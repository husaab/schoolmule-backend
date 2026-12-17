const express = require('express');
const rateLimit = require('express-rate-limit');
const requireStaff = require('../middleware/requireStaff');
const { requirePermission } = require('../middleware/access');
const controller = require('../controllers/certificateTemplates.controller');

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// RBAC: designing certificates is school setup, like Report Templates.
// Whoever prints certificates from a Student View (`students`) may list the
// templates and preview one, to pick it. Staff only; everything is the
// caller's school.
router.use(requireStaff);
const designer = requirePermission('school_setup');
const reader = requirePermission('school_setup', 'students');

const perUser = (max, message) =>
  rateLimit({
    windowMs: 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `user:${req.user.userId}`,
    message: { status: 'failed', message },
  });
// The builder redraws as you type.
const previewLimiter = perUser(240, 'Too many previews. Wait a minute and try again.');
// A PDF or picture launches Chromium: a light per-user limit.
const printLimiter = perUser(30, 'Too many previews. Wait a minute and try again.');
const suggestLimiter = perUser(10, 'Too many requests. Wait a minute and try again.');
const uploadLimiter = perUser(20, 'Too many uploads. Wait a minute and try again.');
// Reads the school's images to pick colours from the logo.
const setupLimiter = perUser(60, 'Too many requests. Wait a minute and try again.');

router.param('id', (req, res, next, id) => (
  UUID_RE.test(id) ? next() : res.status(404).json({ status: 'failed', message: 'Template not found' })
));

router.get('/', reader, controller.listTemplates);
router.get('/setup', reader, setupLimiter, controller.getSetup);
router.post('/preview', reader, previewLimiter, controller.preview);
router.post('/preview.pdf', reader, printLimiter, controller.previewPdf);
router.post('/preview.png', reader, printLimiter, controller.previewPng);
router.post('/suggest', designer, suggestLimiter, controller.suggest);
router.post('/free-layout', designer, controller.freeLayout);
router.post('/uploads', designer, uploadLimiter, controller.upload);

router.post('/', designer, controller.createTemplate);
router.get('/:id', reader, controller.getTemplate);
router.patch('/:id', designer, controller.updateTemplate);
router.delete('/:id', designer, controller.deleteTemplate);

module.exports = router;
