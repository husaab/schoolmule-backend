// The free timetable generator (no sign-in), mounted at /api/timetable ahead
// of verifyUser. Each route that costs CPU or money has a Postgres-backed
// limit (config/timetableLimits.js), checked before the body is read, so a
// refused caller never makes the server buffer an upload. Later routes
// (workspaces, generate, export) are added below the same way.

const express = require('express');
const router = express.Router();
const controller = require('../controllers/timetablePublic.controller');
const { timetableLimit } = require('../middleware/timetableLimit');
const { readBody, jsonBody } = require('../middleware/timetableBodies');

const fail = (res, status, message) => res.status(status).json({ ok: false, message });

// Per address an hour and a day, and for everyone a day (the model costs money).
const limitRead = timetableLimit('read');
// Revise asks the model too; check is code only but parses a whole setup.
const limitRevise = timetableLimit('revise');
const limitCheck = timetableLimit('check');
const reads = readBody(fail);
const json = jsonBody(fail);

router.get('/templates', controller.templates);
router.post('/read', limitRead, reads, controller.read);
router.post('/revise', limitRevise, json, controller.reviseSetup);
router.post('/check', limitCheck, json, controller.check);

module.exports = router;
