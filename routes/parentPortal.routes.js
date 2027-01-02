// routes/parentPortal.routes.js

const express = require('express');
const requireParent = require('../middleware/requireParent');
const verifyParentOwnsStudent = require('../middleware/verifyParentOwnsStudent');
const {
  getSummary,
  getStudentGrades,
  getStudentAttendance,
  getStudentFeedback,
  getHighSchoolRecord,
  getSentReportCards,
  getCalendar,
  getRecentPublications,
  markPublicationsSeen,
  getWeeklySummary,
} = require('../controllers/parentPortal.controller');
const classroom = require('../controllers/parentClassroom.controller');
const meetings = require('../controllers/meetings.controller');
const parentPayments = require('../controllers/parentPayments.controller');
const parentShop = require('../controllers/parentShop.controller');

const parentAlbums = require('../controllers/parentAlbums.controller');

const router = express.Router();

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

router.use(requireParent);

// A malformed class id is "not in this class", never a 500.
router.param('classId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) {
    return res.status(404).json({ status: 'failed', code: 'NOT_ENROLLED', message: "This student isn't in this class" });
  }
  next();
});
router.param('itemId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'Item not found' });
  next();
});
router.param('fileId', (req, res, next, id) => {
  if (!UUID_RE.test(id)) return res.status(404).json({ status: 'failed', message: 'File not found' });
  next();
});

router.get('/summary', getSummary);
router.get('/calendar', getCalendar);
router.get('/recent-publications', getRecentPublications);
router.post('/recent-publications/seen', markPublicationsSeen);

// Parent–teacher meetings: the children's teachers' open times; book, move, cancel.
// Each child is checked against the parent's links inside the booking itself.
router.param('eventId', meetings.uuidParam('event'));
router.param('bookingId', meetings.uuidParam('booking'));
router.get('/meetings', meetings.parentMeetings);
router.post('/meetings/:eventId/bookings', meetings.parentBook);
router.patch('/meetings/:eventId/bookings/:bookingId', meetings.parentMove);
router.delete('/meetings/:eventId/bookings/:bookingId', meetings.parentCancel);

router.get('/students/:studentId/grades', verifyParentOwnsStudent, getStudentGrades);
router.get('/students/:studentId/attendance', verifyParentOwnsStudent, getStudentAttendance);
router.get('/students/:studentId/feedback', verifyParentOwnsStudent, getStudentFeedback);
router.get('/students/:studentId/high-school', verifyParentOwnsStudent, getHighSchoolRecord);
router.get('/students/:studentId/report-cards', verifyParentOwnsStudent, getSentReportCards);
router.get('/students/:studentId/weekly-summary', verifyParentOwnsStudent, getWeeklySummary);

// Classes: "Needs you" + a card per child, and the read-only lens into one
// child's classes (the student portal's read model, with the parent reading).
const lensChild = [verifyParentOwnsStudent, classroom.requireLensChild];
router.get('/classroom/summary', classroom.getClassroomSummary);
router.get('/students/:studentId/classroom/classes', ...lensChild, classroom.listLensClasses);
router.get('/students/:studentId/classroom/classes/:classId', ...lensChild, classroom.requireLensClass, classroom.getLensClass);
router.get('/students/:studentId/classroom/classes/:classId/stream', ...lensChild, classroom.requireLensClass, classroom.getLensStream);
router.get('/students/:studentId/classroom/classes/:classId/classwork', ...lensChild, classroom.requireLensClass, classroom.getLensClasswork);
router.get('/students/:studentId/classroom/items/:itemId', ...lensChild, classroom.getLensItem);
router.get('/students/:studentId/classroom/files/:fileId/url', ...lensChild, classroom.getLensFileUrl);
router.get('/students/:studentId/classroom/grades', ...lensChild, classroom.getLensGrades);

// What the family owes and has paid. Off unless PARENT_PAYMENTS_ENABLED=true.
router.get('/payments', parentPayments.listPayments);

// The School Shop: the shop's facts for the parent's school and the orders
// they placed signed in (My orders). Always on; the sidebar asks on each page.
router.get('/shop', parentShop.getShop);

// Photo albums the school shared with their children.
router.get('/albums', parentAlbums.listAlbums);
router.get('/albums/:albumId', parentAlbums.openAlbum);
router.get('/albums/:albumId/items/:albumItemId/link', parentAlbums.openAlbumItem);

// Email preferences: the weekly (or daily) summary and missing-work alerts.
router.get('/notification-prefs', classroom.getNotificationPrefs);
router.put('/notification-prefs', classroom.updateNotificationPrefs);

module.exports = router;
