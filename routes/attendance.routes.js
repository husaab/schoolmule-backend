const express = require('express');
const {
  submitGeneralAttendance,
  submitClassAttendance,
  getGeneralAttendanceByDate,
  getClassAttendanceByDate,
  getClassAttendanceRange,
  getGeneralAttendanceRange,
  getAbsences,
  exportAbsences,
  getReasons,
  createReason,
  updateReason,
  orderReasons,
  deleteReason,
} = require('../controllers/attendance.controller');
const { requirePermission, requireStaffAccess } = require('../middleware/access');
const requireClassOwnership = require('../middleware/requireClassOwnership');

const router = express.Router();

// General (daily) attendance is the whole school's: attendance.daily. Class
// attendance is open to whoever teaches the class, holders of
// attendance.classes (every class) and classes.all.
const dailyAttendance = requirePermission('attendance.daily');
const classAttendance = (classIdOf) =>
  requireClassOwnership.with({ keys: ['attendance.classes'], classIdOf });

router.post('/general', dailyAttendance, submitGeneralAttendance);
router.post('/class', classAttendance((req) => req.body && req.body.classId), submitClassAttendance);

router.get('/general', dailyAttendance, getGeneralAttendanceByDate);
router.get('/general/range', dailyAttendance, getGeneralAttendanceRange);
router.get('/class/:classId/range', classAttendance((req) => req.params.classId), getClassAttendanceRange);
router.get('/class/:classId', classAttendance((req) => req.params.classId), getClassAttendanceByDate);

router.get('/general/absences', dailyAttendance, getAbsences);
router.get('/general/absences.csv', dailyAttendance, exportAbsences);

// The school's reasons: every staff member reads them (a roll offers them); school setup changes them.
const schoolSetup = requirePermission('school_setup');
router.get('/reasons', requireStaffAccess, getReasons);
router.post('/reasons', schoolSetup, createReason);
router.put('/reasons/order', schoolSetup, orderReasons);
router.patch('/reasons/:id', schoolSetup, updateReason);
router.delete('/reasons/:id', schoolSetup, deleteReason);

module.exports = router;
