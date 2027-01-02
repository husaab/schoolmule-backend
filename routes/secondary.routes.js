// Mounted at /api/high-school after resolveSchoolYear (routes/highSchool.routes.js
// has the settings, which belong to no year). Every staff member reads the
// courses, for the class form; changing them takes school setup or classes.
const express = require('express');
const courses = require('../controllers/secondary/courses.controller');
const marks = require('../controllers/secondary/marks.controller');
const records = require('../controllers/secondary/records.controller');
const terms = require('../controllers/secondary/terms.controller');
const requireClassOwnership = require('../middleware/requireClassOwnership');
const { requirePermission, requireStaffAccess } = require('../middleware/access');

const router = express.Router();
const managesCourses = requirePermission('school_setup', 'classes.manage');

router.get('/courses', requireStaffAccess, courses.list);
router.get('/courses/catalogue', managesCourses, courses.catalogue);
router.post('/courses', managesCourses, courses.create);
router.patch('/courses/:courseId', managesCourses, courses.update);
router.put('/courses/:courseId/archived', managesCourses, courses.archive);
router.delete('/courses/:courseId', managesCourses, courses.remove);

// Reporting periods: every staff member reads them, for their own marks.
const setsPeriods = requirePermission('school_setup', marks.OFFICE);
router.get('/reporting-periods', requireStaffAccess, marks.listPeriods);
router.post('/reporting-periods', setsPeriods, marks.createPeriod);
router.post('/reporting-periods/from-terms', setsPeriods, marks.makePeriods);
router.patch('/reporting-periods/:periodId', setsPeriods, marks.updatePeriod);
router.delete('/reporting-periods/:periodId', setsPeriods, marks.deletePeriod);
router.get('/reporting-periods/:periodId/classes', requireStaffAccess, marks.classes);

// Who is ready for a report card: the same people as the Report Cards page.
router.get('/reporting-periods/:periodId/report-cards', requirePermission('report_cards'), marks.reportCards);

// Terms of its own: what the school's other terms still hold, and moving it over.
router.get('/terms/left-behind', requirePermission('school_setup'), terms.leftBehind);
router.post('/terms/move-over', requirePermission('school_setup'), terms.moveOver);

// A class's marks: its teachers and the office. Only the office locks or corrects.
const marksOf = requireClassOwnership.or(marks.OFFICE);
const office = requirePermission(marks.OFFICE);
router.get('/classes/:classId/marks/:periodId', marksOf, marks.getSheet);
router.put('/classes/:classId/marks/:periodId', marksOf, marks.saveEntries);
router.post('/classes/:classId/marks/:periodId/submit', marksOf, marks.submit);
router.post('/classes/:classId/marks/:periodId/reopen', marksOf, marks.reopen);
router.post('/classes/:classId/marks/:periodId/lock', office, marks.lock);
router.post('/classes/:classId/marks/:periodId/late', office, marks.addLate);
router.patch('/results/:resultId', office, marks.correct);

// A student's credits and diploma progress: the office.
router.get('/students/:studentId/record', office, records.get);
router.patch('/students/:studentId/record', office, records.update);
router.put('/students/:studentId/record/courses/:attemptId/leaving', office, records.leaving);
router.put('/students/:studentId/record/courses/:attemptId/counts-as', office, records.countsAs);
router.post('/students/:studentId/record/prior', office, records.addPrior);
router.patch('/students/:studentId/record/prior/:attemptId', office, records.updatePrior);
router.delete('/students/:studentId/record/prior/:attemptId', office, records.deletePrior);
router.post('/students/:studentId/record/hours', office, records.addHours);
router.patch('/students/:studentId/record/hours/:entryId', office, records.updateHours);
router.delete('/students/:studentId/record/hours/:entryId', office, records.deleteHours);
router.put('/students/:studentId/record/requirements/:requirement', office, records.requirement);
router.put('/students/:studentId/record/courses/:attemptId/transcript-notes', office, records.transcriptNotes);
router.get('/corrections/:attemptId', office, records.corrections);

// Transcripts: the same people. Refused for a school without credit authority.
router.get('/students/:studentId/transcript', office, records.transcript);
router.get('/students/:studentId/transcript.pdf', office, records.unofficialTranscript);
router.post('/students/:studentId/transcripts', office, records.issueTranscript);
router.get('/transcripts/:issueId/transcript.pdf', office, records.issuedTranscript);
router.post('/students/:studentId/record/same-as/:recordId', office, records.joinRecord);
router.post('/students/:studentId/record/not-same-as/:recordId', office, records.otherStudent);

module.exports = router;
