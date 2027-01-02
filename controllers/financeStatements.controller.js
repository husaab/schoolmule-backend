// controllers/financeStatements.controller.js
//
// HTTP surface for Finance → Tuition → Statements (services/tuitionStatements.js).
// Admin-only, behind requirePermission('finance') in routes/finance.routes.js.
// The year is the one the page is in (X-School-Year); the period is checked
// against its months; every id is checked against the school.

const db = require('../config/database');
const logger = require('../logger');
const schoolYearQueries = require('../queries/schoolYear.queries');
const { actorOf } = require('../services/audit/auditLog');
const statements = require('../services/tuitionStatements');

const fail = (res, status, message, extra = {}) => res.status(status).json({ status: 'failed', message, ...extra });
const ok = (res, data, status = 200) => res.status(status).json({ status: 'success', data });

async function loadYear(req) {
  if (!req.schoolYear) return null;
  const { rows } = await db.query(schoolYearQueries.selectYearById, [req.schoolYear.schoolYearId]);
  const year = rows[0] || null;
  return year && year.school === req.user.school ? year : null;
}

/** The period and options of a request: the body of a POST, the query of a GET. */
function periodInput(req) {
  const src = req.method === 'GET' ? req.query : (req.body || {});
  const flag = (v) => v === true || v === 'true' || v === '1' || v === 1;
  return {
    from: typeof src.from === 'string' ? src.from : undefined,
    to: typeof src.to === 'string' ? src.to : undefined,
    includeEarlier: flag(src.includeEarlier),
    subject: typeof src.subject === 'string' ? src.subject : undefined,
    body: typeof src.body === 'string' ? src.body : undefined,
  };
}

/** Wraps a handler: no year → 400, StatementError → its status, anything else → 500. */
const handle = (name, fn, { needsYear = true } = {}) => async (req, res) => {
  try {
    let year = null;
    if (needsYear) {
      year = await loadYear(req);
      if (!year) return fail(res, 400, 'Choose a school year first');
    }
    return await fn(req, res, year);
  } catch (err) {
    if (err instanceof statements.StatementError) {
      return fail(res, err.status, err.message, { ...(err.code ? { code: err.code } : {}), ...(err.data ? { data: err.data } : {}) });
    }
    logger.error({ err, school: req.user?.school }, `Tuition statements: ${name} failed`);
    return fail(res, 500, 'Something went wrong with tuition statements. Try again.');
  }
};

const sendFile = (res, { buffer, fileName }, type, download) => {
  res.setHeader('Content-Type', type);
  res.setHeader('Cache-Control', 'no-store');
  const ascii = fileName.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
  res.setHeader('Content-Disposition', `${download ? 'attachment' : 'inline'}; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`);
  res.setHeader('X-File-Name', encodeURIComponent(fileName));
  return res.send(buffer);
};

const school = (req) => req.user.school;

module.exports = {
  getSetup: handle('setup', async (req, res, year) => ok(res, await statements.setup({ school: school(req), year }))),

  preview: handle('preview', async (req, res, year) => ok(res, await statements.review({ school: school(req), year, input: periodInput(req) }))),

  familyPdf: handle('family PDF', async (req, res, year) => {
    const file = await statements.previewFile({ school: school(req), year, input: periodInput(req), familyId: req.params.familyId, format: 'pdf' });
    return sendFile(res, file, 'application/pdf', req.query.download === '1');
  }),

  familyPng: handle('family picture', async (req, res, year) => {
    const file = await statements.previewFile({ school: school(req), year, input: periodInput(req), familyId: req.params.familyId, format: 'png' });
    return sendFile(res, { ...file, fileName: file.fileName.replace(/\.pdf$/, '.png') }, 'image/png', false);
  }),

  familyEmail: handle('email preview', async (req, res, year) => ok(res, await statements.previewEmail({ school: school(req), year, input: periodInput(req), familyId: req.params.familyId }))),

  testSend: handle('test send', async (req, res, year) => ok(res, await statements.sendTest({
    school: school(req), year, input: periodInput(req), familyId: req.params.familyId, user: req.user, actor: actorOf(req),
  }))),

  send: handle('send', async (req, res, year) => {
    const body = req.body || {};
    const input = {
      ...periodInput(req),
      families: body.families,
      scope: body.scope,
      saveAsDefault: body.saveAsDefault === true,
    };
    return ok(res, await statements.send({ school: school(req), year, input, actor: actorOf(req) }), 201);
  }),

  listRuns: handle('history', async (req, res, year) => ok(res, await statements.recentRuns({ school: school(req), year }))),

  getRun: handle('send detail', async (req, res) => ok(res, await statements.runDelivery({ school: school(req), runId: req.params.runId })), { needsYear: false }),

  retryRun: handle('retry', async (req, res) => ok(res, await statements.retryRun({ school: school(req), runId: req.params.runId, actor: actorOf(req) })), { needsYear: false }),

  cancelRun: handle('cancel', async (req, res) => ok(res, await statements.cancelRun({ school: school(req), runId: req.params.runId, actor: actorOf(req) })), { needsYear: false }),

  removeRun: handle('remove', async (req, res) => ok(res, await statements.removeRun({ school: school(req), runId: req.params.runId, actor: actorOf(req) })), { needsYear: false }),

  resendItem: handle('resend', async (req, res) => ok(res, await statements.resendItem({
    school: school(req), runId: req.params.runId, itemId: req.params.itemId, actor: actorOf(req),
  })), { needsYear: false }),

  itemPdf: handle('sent PDF', async (req, res) => {
    const file = await statements.sentFile({ school: school(req), runId: req.params.runId, itemId: req.params.itemId, format: 'pdf' });
    return sendFile(res, file, 'application/pdf', req.query.download === '1');
  }, { needsYear: false }),

  itemPng: handle('sent picture', async (req, res) => {
    const file = await statements.sentFile({ school: school(req), runId: req.params.runId, itemId: req.params.itemId, format: 'png' });
    return sendFile(res, { ...file, fileName: file.fileName.replace(/\.pdf$/, '.png') }, 'image/png', false);
  }, { needsYear: false }),

  getSettings: handle('settings', async (req, res) => ok(res, await statements.getSettings(school(req))), { needsYear: false }),

  saveSettings: handle('save settings', async (req, res) => {
    const body = req.body || {};
    const input = {};
    for (const key of ['contactEmail', 'subject', 'body', 'footerNote']) {
      if (body[key] === undefined) continue;
      if (body[key] !== null && typeof body[key] !== 'string') return fail(res, 400, `${key} must be text`);
      input[key] = body[key];
    }
    return ok(res, await statements.saveSettings({ school: school(req), input, actor: actorOf(req) }));
  }, { needsYear: false }),

  resetSettings: handle('reset settings', async (req, res) => ok(res, await statements.resetSettings({ school: school(req), actor: actorOf(req) })), { needsYear: false }),
};
