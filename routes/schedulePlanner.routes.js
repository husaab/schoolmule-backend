const express = require('express');
const router = express.Router();
const { requirePermission } = require('../middleware/access');
const requireStaff = require('../middleware/requireStaff');
const controller = require('../controllers/schedulePlanner.controller');
const aiController = require('../controllers/schedulePlannerAi.controller');
const { timetableLimit } = require('../middleware/timetableLimit');
const { readBody, jsonBody } = require('../middleware/timetableBodies');

// Postgres counters (they survive a restart) guard the routes that cost CPU or
// money. In-app, so a limiter outage fails open and never blocks a school.
const limitGenerate = timetableLimit('appGenerate', {
  school: (req) => req.user && req.user.school,
  user: (req) => req.user && req.user.userId,
}, { failOpen: true });
const limitExport = timetableLimit('appExport', {
  school: (req) => req.user && req.user.school,
}, { failOpen: true });
// The timetable reader (read, "Change anything"): per person and per school,
// on top of the AI limits every AI feature has (services/aiUsage.js).
// Checking a hand swap: per person (the grid asks on every swap).
const limitAppCheckSwap = timetableLimit('appCheckSwap', {
  user: (req) => req.user && req.user.userId,
}, { failOpen: true });
const limitAppRead = timetableLimit('appRead', {
  school: (req) => req.user && req.user.school,
  user: (req) => req.user && req.user.userId,
}, { failOpen: true });
// Saving a whole setup (a transaction over the year's planner): per person.
const limitApplySetup = timetableLimit('appApplySetup', {
  user: (req) => req.user && req.user.userId,
}, { failOpen: true });
// A person's own timetable as a PDF: every call is a Puppeteer render.
const limitMySchedulePdf = timetableLimit('appMySchedulePdf', {
  user: (req) => req.user && req.user.userId,
}, { failOpen: true });
// Their bodies (uploads, a whole setup) are read after sign-in and the limit.
const fail = (res, status, message) => res.status(status).json({ status: 'failed', message });
const readerBody = readBody(fail);
const setupBody = jsonBody(fail);

// Any verified user (teacher dashboard widget, /my-schedule page, exports).
// These read only the published snapshot tables, never the planner config.
router.get('/my-schedule', controller.getMySchedule);
router.get('/my-schedule/pdf', limitMySchedulePdf, controller.getMySchedulePdf);
router.get('/my-schedule/ics', controller.getMyScheduleIcs);

// Whole-school published timetable (navbar, dashboard, /school-schedule).
// Any staff member may read it — teachers use it to find a class or a
// colleague — but parents never see other people's timetables.
router.get('/school-schedule', requireStaff, controller.getSchoolSchedule);

// Everything below is the planner itself: scheduling (RBAC).
router.use(requirePermission('scheduling'));

router.get('/config', controller.getConfig);

router.get('/settings', controller.getSettings);
router.patch('/settings', controller.updateSettings);

router.get('/teachers', controller.listTeachers);
router.post('/teachers', controller.createTeacher);
router.patch('/teachers/:teacherId', controller.updateTeacher);
router.delete('/teachers/:teacherId', controller.deleteTeacher);

router.get('/rooms', controller.listRooms);
router.post('/rooms', controller.createRoom);
router.patch('/rooms/:roomId', controller.updateRoom);
router.delete('/rooms/:roomId', controller.deleteRoom);

router.get('/class-groups', controller.listClassGroups);
router.post('/class-groups', controller.createClassGroup);
router.patch('/class-groups/:classGroupId', controller.updateClassGroup);
router.delete('/class-groups/:classGroupId', controller.deleteClassGroup);

router.post('/class-groups/:classGroupId/courses', controller.createCourse);
router.patch('/courses/:courseId', controller.updateCourse);
router.delete('/courses/:courseId', controller.deleteCourse);

router.get('/day-templates', controller.listDayTemplates);
router.put('/day-templates', controller.replaceDayTemplates);

router.get('/fixed-blocks', controller.listFixedBlocks);
router.post('/fixed-blocks', controller.createFixedBlock);
router.patch('/fixed-blocks/:fixedBlockId', controller.updateFixedBlock);
router.delete('/fixed-blocks/:fixedBlockId', controller.deleteFixedBlock);

router.get('/period-rules', controller.listPeriodRules);
router.post('/period-rules', controller.createPeriodRule);
router.patch('/period-rules/:ruleId', controller.updatePeriodRule);
router.delete('/period-rules/:ruleId', controller.deletePeriodRule);

// Must and Prefer rules (kinds window, availability, spread, consecutive,
// load, same_time, order), for the school year.
router.get('/rules', controller.listRules);
router.post('/rules', controller.createRule);
router.patch('/rules/:ruleId', controller.updateRule);
router.delete('/rules/:ruleId', controller.deleteRule);

router.post('/generate', limitGenerate, controller.generateSchedule);
// The planner as a timetable setup: read it, and save one back (one transaction).
router.get('/setup', controller.getSetup);
router.post('/apply-setup', limitApplySetup, setupBody, controller.applySetup);
// A swap of two lessons, checked against the planner's rules (a whole week of lessons, up to 1 MB).
router.post('/check-swap', limitAppCheckSwap, setupBody, controller.checkSwap);

// Read a description (words, PDFs, photos) into a timetable setup, and change
// one in words. Nothing is written to the planner.
router.post('/read', limitAppRead, readerBody, aiController.read);
router.post('/revise', limitAppRead, setupBody, aiController.reviseSetup);

router.get('/schedules', controller.listSchedules);
router.post('/schedules', controller.createSchedule);
router.get('/schedules/:scheduleId', controller.getSchedule);
router.patch('/schedules/:scheduleId', controller.updateSchedule);
router.delete('/schedules/:scheduleId', controller.deleteSchedule);
router.post('/schedules/:scheduleId/publish', controller.publishSchedule);
// Copy with new times (seasonal bell times) and scheduled go-live.
router.get('/schedules/:scheduleId/retime', controller.getRetimeModel);
router.post('/schedules/:scheduleId/retime', controller.retimeSchedule);
router.put('/schedules/:scheduleId/go-live', controller.setScheduleGoLive);
router.get('/schedules/:scheduleId/pdf', limitExport, controller.getSchedulePdf);

module.exports = router;
