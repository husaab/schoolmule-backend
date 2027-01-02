// Mounted at /api/high-school after resolveSchoolYear (routes/highSchool.routes.js
// has the settings, which belong to no year). Every staff member reads the
// courses, for the class form; changing them takes school setup or classes.
const express = require('express');
const courses = require('../controllers/secondary/courses.controller');
const marks = require('../controllers/secondary/marks.controller');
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

// A class's marks: its teachers and the office. Only the office locks or corrects.
const marksOf = requireClassOwnership.or(marks.OFFICE);
const office = requirePermission(marks.OFFICE);
router.get('/classes/:classId/marks/:periodId', marksOf, marks.getSheet);
router.put('/classes/:classId/marks/:periodId', marksOf, marks.saveEntries);
router.post('/classes/:classId/marks/:periodId/submit', marksOf, marks.submit);
router.post('/classes/:classId/marks/:periodId/reopen', marksOf, marks.reopen);
router.post('/classes/:classId/marks/:periodId/lock', office, marks.lock);
router.patch('/results/:resultId', office, marks.correct);

module.exports = router;
