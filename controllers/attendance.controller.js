const db = require('../config/database');
const attendanceQueries = require('../queries/attendance.queries');
const logger = require('../logger');
const { csvSafe } = require('../services/forms/answers');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_NOTE = 500;

/** A save the server won't take as it is. */
class SaveError extends Error {
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

/** A mark's reason and note. `has…` is false when the save didn't name it (an older app): what is stored then stays. */
const detailsOf = (entry) => {
  const hasReason = entry.reasonId !== undefined;
  const hasNote = entry.note !== undefined;
  if (hasReason && entry.reasonId !== null && !(typeof entry.reasonId === 'string' && UUID_RE.test(entry.reasonId))) throw new SaveError('That reason isn\u2019t on the school\u2019s list.', 'REASON_GONE');
  if (hasNote && entry.note !== null && typeof entry.note !== 'string') throw new SaveError('A note must be text.');
  const note = (hasNote && entry.note && entry.note.trim()) || null;
  if (note && note.length > MAX_NOTE) throw new SaveError(`A note can be up to ${MAX_NOTE} characters.`);
  return { reasonId: entry.reasonId || null, hasReason, note, hasNote };
};

// Splits a save into the marks to record and the students whose mark was
// cleared. A student with a mark in `entries` is never also removed, and a
// student listed twice keeps their last mark (one statement can't write the
// same row twice).
const splitSave = (entries, cleared) => {
  const marks = new Map();
  for (const entry of entries) {
    if (entry && entry.studentId && entry.status) marks.set(entry.studentId, { status: entry.status, ...detailsOf(entry) });
  }
  const studentIds = [...marks.keys()];
  const values = [...marks.values()];
  const clearedIds = Array.isArray(cleared)
    ? [...new Set(cleared.filter((id) => typeof id === 'string' && id && !marks.has(id)))]
    : [];
  const column = (key) => values.map((v) => v[key]);
  return {
    studentIds,
    statuses: column('status'),
    clearedIds,
    reasonIds: [...new Set(column('reasonId').filter(Boolean))],
    details: [column('reasonId'), column('hasReason'), column('note'), column('hasNote')],
  };
};

/** Every reason named must be the caller's school's own. */
const checkReasons = async (school, reasonIds) => {
  if (reasonIds.length === 0) return;
  const { rows: [{ n }] } = await db.query(attendanceQueries.countSchoolReasons, [school, reasonIds]);
  if (n !== reasonIds.length) throw new SaveError('One of those reasons isn\u2019t on the school\u2019s list any more. Reload the page and pick again.', 'REASON_GONE');
};

const FOREIGN_KEY = '23503';
const saveFailed = (res, error) => {
  if (error instanceof SaveError) return res.status(400).json({ status: 'failed', code: error.code, message: error.message });
  // Deleted between the check and the save.
  if (error.code === FOREIGN_KEY && /reason/.test(error.constraint || '')) {
    return res.status(400).json({ status: 'failed', code: 'REASON_GONE', message: 'One of those reasons isn\u2019t on the school\u2019s list any more. Reload the page and pick again.' });
  }
  logger.error(error);
  return res.status(500).json({ status: 'failed', message: 'Database error' });
};

// Where a class mark came from: 'general' when General Attendance put it
// there, 'class' when it is the teacher's own.
const sourceOf = (row) => (row.from_general ? 'general' : 'class');

// POST /attendance/general
// Body: { attendanceDate, entries: [{ studentId, status, reasonId?, note? }], cleared?: [studentId] }.
// A reason and note are kept on Absent and Late only. Left out, what is stored stays while the mark is the same.
// `cleared` lists students whose mark for the day is removed. The school is
// always the caller's (a `school` in the body is ignored). The marks reach
// the students' classes in the same statement (queries/attendance.queries.js).
const submitGeneralAttendance = async (req, res) => {
  const { attendanceDate, entries, cleared } = req.body;
  const { school } = req.user;
  if (!attendanceDate || !Array.isArray(entries)) {
    return res.status(400).json({
      status: 'failed',
      message: 'Missing required fields: attendanceDate, entries[]',
    });
  }

  try {
    const { studentIds, statuses, clearedIds, reasonIds, details } = splitSave(entries, cleared);
    await checkReasons(req.user.school, reasonIds);
    await db.query(attendanceQueries.saveGeneralAttendance, [
      studentIds,
      attendanceDate,
      statuses,
      school,
      clearedIds,
      ...details,
    ]);

    logger.info(`General attendance for ${studentIds.length} students at ${school} (${clearedIds.length} cleared)`);
    return res.json({ status: 'success', message: 'Attendance recorded' });
  } catch (error) {
    return saveFailed(res, error);
  }
};

// POST /attendance/class
// Body: { classId, attendanceDate, entries: [{ studentId, status, reasonId?, note? }], cleared?: [studentId] }.
const submitClassAttendance = async (req, res) => {
  const { classId, attendanceDate, entries, cleared } = req.body;

  if (!classId || !attendanceDate || !Array.isArray(entries)) {
    return res.status(400).json({
      status: 'failed',
      message: 'Missing required fields: classId, attendanceDate, entries[]',
    });
  }

  try {
    const { studentIds, statuses, clearedIds, reasonIds, details } = splitSave(entries, cleared);
    await checkReasons(req.user.school, reasonIds);
    await db.query(attendanceQueries.saveClassAttendance, [
      classId,
      studentIds,
      attendanceDate,
      statuses,
      clearedIds,
      ...details,
    ]);

    logger.info(`Class attendance submitted for ${studentIds.length} students in class ${classId} (${clearedIds.length} cleared)`);
    return res.status(200).json({ status: 'success', message: 'Class attendance recorded' });
  } catch (error) {
    return saveFailed(res, error);
  }
};

// GET /attendance/general?date=  (school from the token; ?school= is ignored)
const getGeneralAttendanceByDate = async (req, res) => {
  const { date } = req.query;
  const { school } = req.user;
  if (!date) {
    return res.status(400).json({
      status: 'failed',
      message: 'Missing required query param: date',
    });
  }

  try {
    const { rows } = await db.query(
      attendanceQueries.selectGeneralAttendanceByDate,
      [date, school]
    );
    res.json({
      status: 'success',
      data: rows.map(r => ({
        studentId: r.student_id,
        status:    r.status,
        reasonId:  r.reason_id ?? null,
        note:      r.note ?? null,
      }))
    });
  } catch (error) {
    logger.error(error);
    res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};


// GET /attendance/class/:classId?date=YYYY-MM-DD -> [{ studentId, status, source }]
const getClassAttendanceByDate = async (req, res) => {
  const { classId } = req.params;
  const { date } = req.query;

  if (!classId || !date) {
    return res.status(400).json({
      status: 'failed',
      message: 'Missing required params: classId and/or date',
    });
  }

  try {
    const { rows } = await db.query(attendanceQueries.selectClassAttendanceByDate, [classId, date]);
    return res.status(200).json({
      status: 'success',
      data: rows.map(row => ({
        studentId: row.student_id,
        status: row.status,
        source: sourceOf(row),
        reasonId: row.reason_id ?? null,
        note: row.note ?? null,
      })),
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;
const MAX_RANGE_DAYS = 92;

/** ?from=&to= as two real days, from first, at most `maxDays` days: { from, to } or { error }. */
function rangeOf(query, maxDays = MAX_RANGE_DAYS) {
  const { from, to } = query || {};
  const real = (d) => typeof d === 'string' && ISO_DAY.test(d) && !Number.isNaN(Date.parse(`${d}T12:00:00Z`));
  if (!real(from) || !real(to)) return { error: 'from and to must be days written YYYY-MM-DD' };
  if (from > to) return { error: 'from must not be after to' };
  const days = (Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86_400_000 + 1;
  if (days > maxDays) return { error: `Ask for ${maxDays} days or fewer at a time` };
  return { from, to };
}

// GET /api/attendance/class/:classId/range?from=&to= -> every mark of the class on those days
const getClassAttendanceRange = async (req, res) => {
  const range = rangeOf(req.query);
  if (range.error) return res.status(400).json({ status: 'failed', message: range.error });
  try {
    const { rows } = await db.query(attendanceQueries.selectClassAttendanceRange, [req.params.classId, range.from, range.to]);
    return res.status(200).json({ status: 'success', data: rows.map((r) => ({ studentId: r.student_id, date: r.day, status: r.status, source: sourceOf(r), reasonId: r.reason_id ?? null, note: r.note ?? null })) });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};

// GET /api/attendance/general/range?from=&to= -> the school's daily marks on those days, with names
const getGeneralAttendanceRange = async (req, res) => {
  const range = rangeOf(req.query);
  if (range.error) return res.status(400).json({ status: 'failed', message: range.error });
  try {
    const { rows } = await db.query(attendanceQueries.selectGeneralAttendanceRange, [req.user.school, range.from, range.to]);
    return res.status(200).json({
      status: 'success',
      data: rows.map((r) => ({ studentId: r.student_id, name: r.name, grade: r.grade, date: r.day, status: r.status, reasonId: r.reason_id ?? null, note: r.note ?? null })),
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};

// ── Absences and lates over a range ─────────────────────────────────────────
const MAX_AWAY_DAYS = 400; // a whole school year
const AWAY_PAGE = 100;

/** ?from=&to=&status=&reasonId=&excused=&grade=&q= as the queries' $1-$8, or { error }. */
function awayFilters(req) {
  const range = rangeOf(req.query, MAX_AWAY_DAYS);
  if (range.error) return range;
  const { status, reasonId, excused, grade, q } = req.query;
  const one = (v) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  if (one(status) && !['ABSENT', 'LATE'].includes(status)) return { error: 'status must be ABSENT or LATE' };
  if (one(excused) && !['excused', 'unexcused', 'none'].includes(excused)) return { error: 'excused must be excused, unexcused or none' };
  const reasons = one(reasonId) ? one(reasonId).split(',') : null;
  if (reasons && !reasons.every((id) => UUID_RE.test(id))) return { error: 'reasonId is not a reason' };
  return { ...range, params: [req.user.school, range.from, range.to, one(status), reasons, one(excused), one(grade), one(q)] };
}

// GET /api/attendance/general/absences?from=&to=&status=&reasonId=&excused=&grade=&q=&page=
const getAbsences = async (req, res) => {
  const filters = awayFilters(req);
  if (filters.error) return res.status(400).json({ status: 'failed', message: filters.error });
  const page = Math.max(1, parseInt(req.query.page, 10) || 1);
  try {
    const [{ rows }, { rows: [c] }] = await Promise.all([
      db.query(attendanceQueries.selectAwayDays, [...filters.params, AWAY_PAGE, (page - 1) * AWAY_PAGE]),
      db.query(attendanceQueries.countAwayDays, filters.params),
    ]);
    return res.status(200).json({
      status: 'success',
      data: rows.map((r) => ({
        studentId: r.student_id, name: r.name, grade: r.grade, date: r.day, status: r.status,
        reasonId: r.reason_id, reason: r.reason, excused: r.excused, note: r.note,
      })),
      summary: { total: c.total, absent: c.absent, late: c.late, excused: c.excused, unexcused: c.unexcused, noReason: c.no_reason },
      pagination: { page, limit: AWAY_PAGE, total: c.total },
    });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};

const STATUS_WORD = { ABSENT: 'Absent', LATE: 'Late' };
const excusedWord = (r) => (r.reason_id === null ? '' : r.excused ? 'Excused' : 'Unexcused');
const csvCell = (value) => `"${csvSafe(String(value ?? '')).replace(/"/g, '""')}"`;

// GET /api/attendance/general/absences.csv: the same list, every row of it.
const exportAbsences = async (req, res) => {
  const filters = awayFilters(req);
  if (filters.error) return res.status(400).json({ status: 'failed', message: filters.error });
  try {
    const { rows } = await db.query(attendanceQueries.selectAwayDays, [...filters.params, null, null]);
    const lines = [
      ['Date', 'Student', 'Grade', 'Mark', 'Reason', 'Excused or unexcused', 'Staff note'],
      ...rows.map((r) => [r.day, r.name, r.grade, STATUS_WORD[r.status], r.reason ?? 'No reason given', excusedWord(r), r.note]),
    ].map((cells) => cells.map(csvCell).join(','));
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="absences_${filters.from}_to_${filters.to}.csv"`);
    // The mark at the start tells Excel the file is UTF-8, so accents in names survive.
    return res.send(`\uFEFF${lines.join('\r\n')}\r\n`);
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Database error' });
  }
};

// ── The school's reasons ────────────────────────────────────────────────────
const MAX_LABEL = 60;
const DUPLICATE = '23505';

const listReasons = async (school) => {
  const { rows } = await db.query(attendanceQueries.selectReasons, [school]);
  return rows.map((r) => ({ reasonId: r.reason_id, label: r.label, excused: r.excused, retired: r.retired, inUse: r.in_use }));
};
const answerReasons = async (req, res, status = 200) => res.status(status).json({ status: 'success', data: await listReasons(req.user.school) });

const reasonFailed = (res, error) => {
  if (error.code === DUPLICATE) return res.status(409).json({ status: 'failed', code: 'REASON_TAKEN', message: 'That reason is already on the list. If it is retired, bring it back instead.' });
  if (error.code === FOREIGN_KEY) return res.status(409).json({ status: 'failed', code: 'REASON_IN_USE', message: 'This reason is on saved attendance, so it can\u2019t be deleted. Retire it instead.' });
  logger.error(error);
  return res.status(500).json({ status: 'failed', message: 'Database error' });
};

/** The fields a create or edit names, checked: { label, excused, retired } (undefined: not named) or { error }. */
const reasonFields = (body) => {
  const { label, excused, retired } = body || {};
  if (label !== undefined && (typeof label !== 'string' || !label.trim() || label.trim().length > MAX_LABEL)) return { error: `Give the reason a name of up to ${MAX_LABEL} characters` };
  if (excused !== undefined && typeof excused !== 'boolean') return { error: 'Say whether the reason is excused' };
  if (retired !== undefined && typeof retired !== 'boolean') return { error: 'retired must be true or false' };
  return { label: label === undefined ? undefined : label.trim(), excused, retired };
};

// GET /api/attendance/reasons: the whole list, retired ones included (old days still show them).
const getReasons = async (req, res) => {
  try {
    return await answerReasons(req, res);
  } catch (error) {
    return reasonFailed(res, error);
  }
};

// POST /api/attendance/reasons { label, excused }
const createReason = async (req, res) => {
  const f = reasonFields(req.body);
  if (f.error || f.label === undefined || f.excused === undefined) return res.status(400).json({ status: 'failed', message: f.error || 'Give the reason a name, and say whether it is excused' });
  try {
    await db.query(attendanceQueries.insertReason, [req.user.school, f.label, f.excused]);
    return await answerReasons(req, res, 201);
  } catch (error) {
    return reasonFailed(res, error);
  }
};

const NOT_FOUND = { status: 'failed', message: 'Reason not found' };

// PATCH /api/attendance/reasons/:id { label?, excused?, retired? }
const updateReason = async (req, res) => {
  const f = reasonFields(req.body);
  if (f.error) return res.status(400).json({ status: 'failed', message: f.error });
  if (!UUID_RE.test(req.params.id)) return res.status(404).json(NOT_FOUND);
  try {
    const { rowCount } = await db.query(attendanceQueries.updateReason, [req.user.school, req.params.id, f.label ?? null, f.excused ?? null, f.retired ?? null]);
    return rowCount ? await answerReasons(req, res) : res.status(404).json(NOT_FOUND);
  } catch (error) {
    return reasonFailed(res, error);
  }
};

// PUT /api/attendance/reasons/order { reasonIds }
const orderReasons = async (req, res) => {
  const ids = req.body && req.body.reasonIds;
  if (!Array.isArray(ids) || !ids.every((id) => UUID_RE.test(id))) return res.status(400).json({ status: 'failed', message: 'reasonIds must list the reasons in order' });
  try {
    await db.query(attendanceQueries.orderReasons, [req.user.school, ids]);
    return await answerReasons(req, res);
  } catch (error) {
    return reasonFailed(res, error);
  }
};

// DELETE /api/attendance/reasons/:id: only one no saved mark uses (the foreign keys refuse the rest).
const deleteReason = async (req, res) => {
  if (!UUID_RE.test(req.params.id)) return res.status(404).json(NOT_FOUND);
  try {
    const { rowCount } = await db.query(attendanceQueries.deleteReason, [req.user.school, req.params.id]);
    return rowCount ? await answerReasons(req, res) : res.status(404).json(NOT_FOUND);
  } catch (error) {
    return reasonFailed(res, error);
  }
};

module.exports = {
  getAbsences,
  exportAbsences,
  getReasons,
  createReason,
  updateReason,
  orderReasons,
  deleteReason,
  submitGeneralAttendance,
  submitClassAttendance,
  getGeneralAttendanceByDate,
  getClassAttendanceByDate,
  getClassAttendanceRange,
  getGeneralAttendanceRange,
};
