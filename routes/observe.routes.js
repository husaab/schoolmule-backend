// Mounted at /api/observe behind verifyUser + requirePlatformOwner (server.js).
const express = require('express');
const c = require('../controllers/observe.controller');
const timetable = require('../controllers/observeTimetable.controller');

const router = express.Router();

router.get('/overview', c.getOverview);
router.get('/activity', c.getActivity);
router.get('/users', c.getUsers);
router.get('/users/:id', c.getUser);
router.get('/app-users', c.getAppUsers);
router.get('/features', c.getFeatures);
router.get('/errors', c.getErrors);
router.get('/errors/range', c.getErrorsRange); // before :fingerprint
router.get('/errors/:fingerprint', c.getErrorGroup);
router.get('/logins', c.getLogins);
router.get('/infra', c.getInfra);
router.get('/scanner', c.getScanner);
router.get('/scanner/series', c.getScannerSeries);
// The free timetable generator's workspaces (leads). Never their setups.
router.get('/timetable-workspaces', timetable.listTimetableWorkspaces);
// Bring one into a school's Schedule Planner (backup first, drafts after).
router.post('/timetable-workspaces/:id/import', timetable.importTimetableWorkspace);

module.exports = router;
