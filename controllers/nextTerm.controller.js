// controllers/nextTerm.controller.js
//
// GET /api/terms/next-term/preview and POST /api/terms/next-term/apply. The
// school comes from the token and the year from resolveSchoolYear, which also
// keeps past years read-only.

const logger = require('../logger');
const nextTerm = require('../services/nextTerm');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const MAX_PICKS = 15000; // fits the 2 MB body server.js allows this route
const failed = (res, code, message) => res.status(code).json({ status: 'failed', message });

const preview = async (req, res) => {
  const toTermId = req.query.to || null;
  if (toTermId && !isUuid(toTermId)) return failed(res, 400, 'Invalid term');
  if (!req.schoolYear?.schoolYearId) return failed(res, 400, 'No school year context for this request');
  try {
    const data = await nextTerm.preview({ school: req.user.school, schoolYearId: req.schoolYear.schoolYearId, toTermId });
    if (data.reason === 'not_found') return failed(res, 404, "That term isn't in the school year you have selected.");
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    logger.error('Error previewing the next term:', error);
    return failed(res, 500, "The terms couldn't be compared. Try again.");
  }
};

const ids = (v) => (v === undefined ? [] : v);
const isIdList = (v) => Array.isArray(v) && v.length <= MAX_PICKS && v.every(isUuid);
const isPairList = (v, field) => Array.isArray(v) && v.length <= MAX_PICKS && v.every((x) => isUuid(x?.classId) && isUuid(x?.[field]));

const apply = async (req, res) => {
  const { fromTermId, toTermId, copyAssessments = false } = req.body ?? {};
  const choice = {
    newClassIds: ids(req.body?.newClassIds),
    students: ids(req.body?.students),
    coTeachers: ids(req.body?.coTeachers),
    teacherClassIds: ids(req.body?.teacherClassIds),
    removals: ids(req.body?.removals),
    copyAssessments,
  };
  if (!isUuid(fromTermId) || !isUuid(toTermId)) return failed(res, 400, 'Choose the terms to compare');
  if (!isIdList(choice.newClassIds) || !isIdList(choice.teacherClassIds) || !isPairList(choice.students, 'studentId')
    || !isPairList(choice.removals, 'studentId') || !isPairList(choice.coTeachers, 'teacherId') || typeof copyAssessments !== 'boolean') {
    return failed(res, 400, 'Some of the changes could not be read. Reload the page and try again.');
  }
  if (!req.schoolYear?.schoolYearId) return failed(res, 400, 'No school year context for this request');
  try {
    const data = await nextTerm.apply({
      school: req.user.school, schoolYearId: req.schoolYear.schoolYearId, userId: req.user.userId, fromTermId, toTermId, choice,
    });
    if (!data) return failed(res, 409, 'Your terms changed since this page was opened. Reload it to see what is different now.');
    logger.info({ school: req.user.school, userId: req.user.userId, toTermId, ...data }, 'Next term prepared');
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    logger.error('Error preparing the next term:', error);
    return failed(res, 500, 'Nothing was changed, because something went wrong. Try again.');
  }
};

module.exports = { preview, apply };
