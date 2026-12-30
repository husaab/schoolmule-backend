const express = require('express');
const rateLimit = require('express-rate-limit');
const { requirePermission } = require('../middleware/access');
const controller = require('../controllers/finance.controller');
const families = require('../controllers/financeFamilies.controller');
const statements = require('../controllers/financeStatements.controller');

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Everything under /api/finance is admin-only. The public OAuth callback lives
// in financePublic.routes.js, mounted before verifyUser.
router.use(requirePermission('finance'));

router.param('familyId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Family not found' });
  next();
});
router.param('contactId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Contact not found' });
  next();
});
router.param('studentId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Student not found' });
  next();
});
router.param('qboId', (req, res, next, id) => {
  if (!/^\d+$/.test(id)) return res.status(404).json({ status: 'failed', message: 'Invoice not found' });
  next();
});
router.param('runId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Send not found' });
  next();
});
router.param('itemId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Statement not found' });
  next();
});

const perUser = (max, message) =>
  rateLimit({
    windowMs: 60 * 1000,
    max,
    standardHeaders: true,
    legacyHeaders: false,
    keyGenerator: (req) => `user:${req.user.userId}`,
    message: { status: 'failed', message },
  });
// A statement PDF or picture launches Chromium; paging through 150 families is fine.
const printLimiter = perUser(60, 'Too many statement previews. Wait a minute and try again.');
// A test goes to the person asking, now.
const testLimiter = perUser(10, 'Too many test emails. Wait a minute and try again.');

// QuickBooks connection
router.get('/qbo/connection', controller.getConnection);
router.get('/qbo/connect-url', controller.getConnectUrl);
router.delete('/qbo/connection', controller.disconnect);

// Sync
router.post('/sync', controller.syncNow);
router.get('/sync/status', controller.getSyncStatus);
router.get('/sync/runs', controller.listRuns);

// Ledger
router.get('/tuition/grid', controller.getGrid);
router.get('/tuition/grid.csv', controller.exportGridCsv);
router.get('/tuition/anomalies', controller.getAnomalies);

// QuickBooks customer picker + invoice kind override
router.get('/qbo/customers', families.searchCustomers);
router.patch('/invoices/:qboId/kind', families.setInvoiceKind);

// Families (fixed paths before /:familyId)
router.get('/families', families.listFamilies);
router.post('/families', families.createFamily);
router.get('/families/suggestions', families.getSuggestions);
router.post('/families/import', families.importFamilies);
router.get('/families/:familyId', controller.getFamily);
router.patch('/families/:familyId', families.updateFamily);
router.delete('/families/:familyId', families.deleteFamily);
router.put('/families/:familyId/customer', families.linkCustomer);
router.delete('/families/:familyId/customer', families.unlinkCustomer);
router.post('/families/:familyId/students', families.addStudent);
router.delete('/families/:familyId/students/:studentId', families.removeStudent);
router.post('/families/:familyId/contacts', families.addContact);
router.patch('/families/:familyId/contacts/:contactId', families.updateContact);
router.delete('/families/:familyId/contacts/:contactId', families.removeContact);
router.put('/families/:familyId/manual-credits/:month', families.setManualCredit);
router.delete('/families/:familyId/manual-credits/:month', families.removeManualCredit);

// Tuition statements (fixed paths before /:familyId and /:runId)
router.get('/statements/setup', statements.getSetup);
router.post('/statements/preview', statements.preview);
router.get('/statements/settings', statements.getSettings);
router.put('/statements/settings', statements.saveSettings);
router.post('/statements/settings/reset', statements.resetSettings);
router.get('/statements/families/:familyId/pdf', printLimiter, statements.familyPdf);
router.get('/statements/families/:familyId/png', printLimiter, statements.familyPng);
router.post('/statements/families/:familyId/email', statements.familyEmail);
router.post('/statements/families/:familyId/test', testLimiter, statements.testSend);
router.post('/statements/send', statements.send);
router.get('/statements/runs', statements.listRuns);
router.get('/statements/runs/:runId', statements.getRun);
router.get('/statements/runs/:runId/delivery', statements.getRun);
router.post('/statements/runs/:runId/retry', statements.retryRun);
router.post('/statements/runs/:runId/cancel', statements.cancelRun);
router.delete('/statements/runs/:runId', statements.removeRun);
router.post('/statements/runs/:runId/items/:itemId/resend', statements.resendItem);
router.get('/statements/runs/:runId/items/:itemId/pdf', printLimiter, statements.itemPdf);
router.get('/statements/runs/:runId/items/:itemId/png', printLimiter, statements.itemPng);

module.exports = router;
