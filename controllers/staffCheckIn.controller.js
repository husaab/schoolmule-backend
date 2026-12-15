// controllers/staffCheckIn.controller.js — /api/staff-check-in
//
// A person's own check-in is every staff member's; everyone else's (the
// board, fixes, settings, the export) needs staff_attendance, checked by
// the router. The network is read from req.ip (the real address, see
// middleware/realClientIp.js), never from anything the client sends.

const logger = require('../logger');
const service = require('../services/staffCheckIn/service');
const setup = require('../services/staffCheckIn/setup');
const { buildExport } = require('../services/staffCheckIn/exportFile');
const { CheckInError } = require('../services/staffCheckIn/context');
const { torontoNow } = require('../services/staffCheckIn/clock');

const ok = (res, data, status = 200) => res.status(status).json({ status: 'success', data });

/** Wraps a handler: a CheckInError is its status and message, anything else a 500. */
const handle = (label, fn) => async (req, res) => {
  try {
    return await fn(req, res);
  } catch (error) {
    if (error instanceof CheckInError) {
      return res.status(error.status).json({
        status: 'failed', code: error.code, message: error.message, ...(error.data ? { data: error.data } : {}),
      });
    }
    logger.error({ err: error }, `Staff check-in: ${label} failed`);
    return res.status(500).json({ status: 'failed', message: `Could not ${label}.` });
  }
};

// The client says whether it is the app; anything else is the website.
const sourceOf = (req) => (req.body?.source === 'app' ? 'app' : 'web');

// ─── Own ───────────────────────────────────────────────────────────────

const getToday = handle('load your check-in', async (req, res) => ok(res, await service.today(req.user, req.ip)));

const postTap = handle('check in', async (req, res) =>
  ok(res, await service.tap(req.user, { action: req.body?.action, source: sourceOf(req) }, req.ip)));

const postAbsent = handle('mark you absent', async (req, res) =>
  ok(res, await service.tap(req.user, { action: 'absent', source: sourceOf(req), note: req.body?.note }, req.ip)));

// The same answer whatever the network: it is not a way to probe for one.
const postSeen = async (req, res) => {
  await service.seen(req.user, req.ip);
  return res.status(200).json({ status: 'success' });
};

// ─── Office ────────────────────────────────────────────────────────────

const getBoard = handle('load the board', async (req, res) => {
  const date = req.query.date || torontoNow().date;
  return ok(res, await service.board(req.user.school, date));
});

const getPersonDay = handle('load the day', async (req, res) => {
  const date = req.query.date || torontoNow().date;
  return ok(res, await service.personDay(req.user.school, req.params.userId, date));
});

const addTap = handle('add the tap', async (req, res) => ok(res, await service.officeFix(req.user, 'add', req.body), 201));
const changeTap = handle('change the tap', async (req, res) =>
  ok(res, await service.officeFix(req.user, 'change', { ...req.body, eventId: req.params.eventId })));
const removeTap = handle('remove the tap', async (req, res) =>
  ok(res, await service.officeFix(req.user, 'remove', { ...req.body, eventId: req.params.eventId })));

const getExport = handle('build the export', async (req, res) => {
  const file = await buildExport(req.user.school, {
    from: req.query.from, to: req.query.to, format: req.query.format || 'xlsx', sheet: req.query.sheet || 'days',
  });
  res.setHeader('Content-Type', file.contentType);
  res.setHeader('Content-Disposition', `attachment; filename="${file.filename}"`);
  res.setHeader('Cache-Control', 'no-store');
  return res.send(file.body);
});

// ─── Settings: every change answers with the whole settings page ───────

const settingsAfter = (label, change, status = 200) => handle(label, async (req, res) => {
  await change(req);
  return ok(res, await setup.load(req.user.school, req.ip), status);
});

const getSetup = handle('load the settings', async (req, res) => ok(res, await setup.load(req.user.school, req.ip)));
const addNetwork = settingsAfter('save the network', (req) => setup.addNetwork(req.user, req.ip, req.body), 201);
const renameNetwork = settingsAfter('rename the network', (req) => setup.renameNetwork(req.user, req.params.id, req.body));
const removeNetwork = settingsAfter('remove the network', (req) => setup.removeNetwork(req.user, req.params.id));
const addFreeDay = settingsAfter('save the day', (req) => setup.addFreeDay(req.user, req.body), 201);
const updateFreeDay = settingsAfter('save the day', (req) => setup.updateFreeDay(req.user, req.params.id, req.body));
const removeFreeDay = settingsAfter('remove the day', (req) => setup.removeFreeDay(req.user, req.params.id));
const saveSettings = settingsAfter('save the settings', (req) => setup.saveSettings(req.user, req.body));
const setOverride = settingsAfter('save their time', (req) => setup.setOverride(req.user, req.params.userId, req.body));
const clearOverride = settingsAfter('reset their time', (req) => setup.clearOverride(req.user, req.params.userId));

module.exports = {
  getToday,
  postTap,
  postAbsent,
  postSeen,
  getBoard,
  getPersonDay,
  addTap,
  changeTap,
  removeTap,
  getExport,
  getSetup,
  addNetwork,
  renameNetwork,
  removeNetwork,
  addFreeDay,
  updateFreeDay,
  removeFreeDay,
  saveSettings,
  setOverride,
  clearOverride,
};
