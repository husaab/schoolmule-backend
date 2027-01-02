// Mounted at /api/high-school after resolveSchoolYear (routes/highSchool.routes.js
// has the settings, which belong to no year). Every staff member reads the
// courses, for the class form; changing them takes school setup or classes.
const express = require('express');
const courses = require('../controllers/secondary/courses.controller');
const { requirePermission, requireStaffAccess } = require('../middleware/access');

const router = express.Router();
const managesCourses = requirePermission('school_setup', 'classes.manage');

router.get('/courses', requireStaffAccess, courses.list);
router.get('/courses/catalogue', managesCourses, courses.catalogue);
router.post('/courses', managesCourses, courses.create);
router.patch('/courses/:courseId', managesCourses, courses.update);
router.put('/courses/:courseId/archived', managesCourses, courses.archive);
router.delete('/courses/:courseId', managesCourses, courses.remove);

module.exports = router;
