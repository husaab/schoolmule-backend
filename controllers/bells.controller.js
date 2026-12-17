// controllers/bells.controller.js
//
// The School Bells page (/api/bells): staff who hold `bells`. The school
// always comes from the token. Rules live in services/bells.

const multer = require('multer');
const logger = require('../logger');
const bells = require('../services/bells/bells');
const devices = require('../services/bells/devices');
const audit = require('../services/audit/auditLog');

const MAX_SOUND_BYTES = 20 * 1024 * 1024;

const fail = (res, error) => {
  if (error instanceof bells.BellError) {
    return res.status(error.status).json({ status: 'failed', code: error.code, message: error.message, ...error.extra });
  }
  logger.error({ err: error }, 'School bells request failed');
  return res.status(500).json({ status: 'failed', message: 'Something went wrong with the bells. Try again.' });
};

/** A handler from (req, school, userId) => data. */
const route = (fn, status = 200) => async (req, res) => {
  try {
    const data = await fn(req, req.user.school, req.user.userId);
    return res.status(status).json({ status: 'success', data: data ?? null });
  } catch (error) {
    return fail(res, error);
  }
};

const getPage = route(async (_req, school) => {
  const now = new Date();
  const [page, list] = await Promise.all([bells.loadPage(school, now), devices.listDevices(school, now)]);
  return { ...page, devices: list };
});

const createBell = route((req, school, user) => bells.createBell(school, user, req.body), 201);
const updateBell = route((req, school, user) => bells.updateBell(school, user, req.params.bellId, req.body));
const deleteBell = route((req, school, user) => bells.deleteBell(school, user, req.params.bellId));
const updateSettings = route((req, school, user) => bells.setEnabled(school, user, req.body?.enabled));

const getTimetable = route((_req, school) => bells.suggestions(school));
const addFromTimetable = route((req, school, user) => bells.addMany(school, user, req.body), 201);

const saveDay = route((req, school, user) => bells.saveDay(school, user, req.params.date, req.body));
const deleteDay = route((req, school, user) => bells.deleteDay(school, user, req.params.date));

const receive = multer({ storage: multer.memoryStorage(), limits: { fileSize: MAX_SOUND_BYTES, files: 1 } }).single('file');
const receiveSound = (req, res, next) => receive(req, res, (err) => {
  if (!err) return next();
  const big = err.code === 'LIMIT_FILE_SIZE';
  return res.status(400).json({
    status: 'failed', code: big ? 'SOUND_TOO_BIG' : 'BAD_REQUEST',
    message: big ? 'A sound can be up to 20 MB.' : "The sound couldn't be read. Try again.",
  });
});
// Form fields arrive as text; the service reads the numbers.
const addSound = route((req, school, user) => bells.addSound(school, user, {
  buffer: req.file?.buffer, name: req.body?.name,
  startMs: req.body?.startMs, endMs: req.body?.endMs, durationMs: req.body?.durationMs,
}), 201);
const updateSound = route((req, school, user) => bells.updateSound(school, user, req.params.soundId, req.body));
const deleteSound = route((req, school, user) => bells.deleteSound(school, user, req.params.soundId));

const getDevices = route((_req, school) => devices.listDevices(school));
const createDevice = route((req, school, user) => devices.createDevice(school, user, req.body?.name), 201);
const newCode = route((req, school) => devices.newPairingCode(school, req.params.deviceId));
const renameDevice = route((req, school) => devices.renameDevice(school, req.params.deviceId, req.body?.name));
const deleteDevice = route((req, school) => devices.deleteDevice(school, req.params.deviceId));

const command = (kind, summary) => route(async (req, school, user) => {
  const sent = await devices.sendCommand(school, user, kind, req.body || {});
  await audit.record({
    ...audit.actorOf(req), action: `bells.${kind}`, entityType: 'school_bell', summary,
  });
  return sent;
});
const ring = command('ring', 'Rang the school bell');
const stop = command('stop', 'Stopped the school bell');

module.exports = {
  getPage, createBell, updateBell, deleteBell, updateSettings, getTimetable, addFromTimetable, saveDay, deleteDay,
  receiveSound, addSound, updateSound, deleteSound,
  getDevices, createDevice, newCode, renameDevice, deleteDevice, ring, stop, fail,
};
