// services/secondary/markSheets.js
//
// A class's marks for one reporting period. The teacher fills the sheet and
// submits it; the office returns it with a note, or locks it. Locking a final
// writes the student's permanent course record: the mark, and the credit when
// the school could grant one that day. After that a mark changes only through
// correct(), with a reason the database keeps.

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { computeClassGrade, computeAssessmentForStudent, buildScoreLookup } = require('../gradeEngine');
const { SecondaryError } = require('./settings');
const authority = require('./creditAuthority');
const { getPeriod, roleFor } = require('./periods');

const PASS = 50;
const SKILLS = Object.freeze({
  responsibility: 'Responsibility', organization: 'Organization', independentWork: 'Independent work',
  collaboration: 'Collaboration', initiative: 'Initiative', selfRegulation: 'Self-regulation',
});
const SKILL_COLUMNS = { responsibility: 'responsibility', organization: 'organization', independentWork: 'independent_work', collaboration: 'collaboration', initiative: 'initiative', selfRegulation: 'self_regulation' };
const LEVELS = ['E', 'G', 'S', 'N'];
const MAX_COMMENT = 1500;

const medianOf = (marks) => {
  if (!marks.length) return null;
  const sorted = [...marks].sort((a, b) => a - b);
  const half = sorted.length >> 1;
  return Math.round(sorted.length % 2 ? sorted[half] : (sorted[half - 1] + sorted[half]) / 2);
};

async function classOf(client, school, classId) {
  const { rows: [cls] } = await client.query(
    `SELECT c.class_id, c.subject, c.grade::text AS grade, c.teacher_name, c.term_id, c.course_id, c.course_span, c.school_year_id, k.code, k.title, k.is_ministry, k.credit_value::float AS credit_value,
            t.start_date::date::text AS term_start, y.start_date::date::text AS year_start
       FROM classes c JOIN courses k ON k.course_id = c.course_id
       LEFT JOIN terms t ON t.term_id = c.term_id LEFT JOIN school_years y ON y.school_year_id = c.school_year_id
      WHERE c.class_id = $1 AND c.school = $2`, [classId, school]);
  if (!cls) throw new SecondaryError(404, 'NO_COURSE', "This class isn't linked to a high school course.");
  return cls;
}

/** The sheet's own row, locked for this transaction; made the first time it is needed. */
async function sheetRow(client, school, cls, period) {
  const role = roleFor(period, cls);
  if (role === 'none' || period.schoolYearId !== cls.school_year_id) throw new SecondaryError(409, 'NOT_REPORTED', `${cls.code} isn't reported in ${period.name}.`);
  await client.query('INSERT INTO course_mark_sheets (school, class_id, period_id, role) VALUES ($1, $2, $3, $4) ON CONFLICT (class_id, period_id) DO NOTHING', [school, cls.class_id, period.periodId, role]);
  const { rows: [sheet] } = await client.query('SELECT * FROM course_mark_sheets WHERE class_id = $1 AND period_id = $2 FOR UPDATE', [cls.class_id, period.periodId]);
  if (sheet.status === 'open' && sheet.role !== role) {
    await client.query('UPDATE course_mark_sheets SET role = $2 WHERE sheet_id = $1', [sheet.sheet_id, role]);
    sheet.role = role;
  }
  return sheet;
}

/** Each student's calculated mark and attendance so far, by attempt. Someone who left is only on a sheet that was locked with them on it. */
async function worked(client, cls, period, sheetId) {
  const from = cls.course_span === 'full_year' ? cls.year_start : cls.term_start;
  const [{ rows: students }, { rows: assessments }, { rows: scores }, { rows: days }] = [
    await client.query(
      `SELECT a.attempt_id, a.student_id, a.status AS attempt_status, s.name, s.grade::text AS grade
         FROM course_attempts a JOIN students_all s ON s.student_id = a.student_id
        WHERE a.class_id = $1 AND (a.status IN ('enrolled', 'completed', 'failed') OR EXISTS (SELECT 1 FROM course_results r WHERE r.attempt_id = a.attempt_id AND r.sheet_id = $2 AND r.locked_at IS NOT NULL))
        ORDER BY s.name, a.attempt_id`, [cls.class_id, sheetId]),
    await client.query('SELECT assessment_id, parent_assessment_id, is_parent, weight_points, max_score, name, course_part FROM assessments WHERE class_id = $1', [cls.class_id]),
    await client.query('SELECT sa.student_id, sa.assessment_id, sa.score, sa.status FROM student_assessments sa JOIN assessments a ON a.assessment_id = sa.assessment_id WHERE a.class_id = $1', [cls.class_id]),
    await client.query(
      `SELECT student_id, COUNT(*) FILTER (WHERE upper(status::text) IN ('ABSENT', 'EXCUSED'))::int AS missed, COUNT(*) FILTER (WHERE upper(status::text) = 'LATE')::int AS late,
              (SELECT COUNT(DISTINCT attendance_date)::int FROM class_attendance WHERE class_id = $1 AND attendance_date BETWEEN COALESCE($2::date, $3::date) AND $3::date) AS total
         FROM class_attendance WHERE class_id = $1 AND attendance_date BETWEEN COALESCE($2::date, $3::date) AND $3::date GROUP BY student_id`, [cls.class_id, from, period.endsOn]),
  ];
  const byStudent = new Map();
  for (const s of scores) byStudent.set(s.student_id, [...(byStudent.get(s.student_id) ?? []), s]);
  const attendance = new Map(days.map((d) => [d.student_id, d]));
  const parts = assessments.filter((a) => a.course_part && Number(a.weight_points) > 0);
  return students.map((s) => {
    const rows = byStudent.get(s.student_id) ?? [];
    const lookup = buildScoreLookup(rows);
    const here = attendance.get(s.student_id);
    return {
      attemptId: s.attempt_id, studentId: s.student_id, name: s.name, grade: s.grade,
      calculated: computeClassGrade(assessments, rows).pct,
      // The parts of the final mark with nothing in them: no mark, no zero, no exemption.
      waitingFor: parts.filter((p) => computeAssessmentForStudent(p, assessments, lookup).state === 'blank').map((p) => p.name),
      attendance: { missed: here?.missed ?? 0, total: days[0]?.total ?? 0, late: here?.late ?? 0 },
    };
  });
}

const resultsOf = async (client, sheetId) => new Map((await client.query('SELECT * FROM course_results WHERE sheet_id = $1', [sheetId])).rows.map((r) => [r.attempt_id, r]));

const wholeMark = (calculated) => (calculated === null ? null : Math.min(100, Math.round(calculated)));

/** `w` is the gradebook and the rolls now, `r` what is stored. They are followed while the sheet is open, and kept as submitted after. */
function toRow(w, r, status) {
  // Joined after the sheet was locked: the office can still add their marks (addLate).
  const late = status === 'locked' && !r?.locked_at;
  const kept = r && status !== 'open' && !late;
  return {
    late,
    attemptId: w.attemptId, studentId: w.studentId, name: w.name, grade: w.grade, resultId: r?.result_id ?? null,
    calculated: kept ? (r.calculated_mark === null ? null : Number(r.calculated_mark)) : w.calculated === null ? null : Math.round(w.calculated * 10) / 10,
    mark: kept || r?.mark_typed ? r.mark : wholeMark(w.calculated), markCode: r?.mark_code ?? null, typed: r?.mark_typed ?? false,
    skills: Object.fromEntries(Object.entries(SKILL_COLUMNS).map(([k, column]) => [k, r?.[column] ?? null])),
    comment: r?.comment ?? '', esl: r?.esl ?? false, iep: r?.iep ?? false, waitingFor: w.waitingFor,
    attendance: kept ? { missed: r.classes_missed, total: r.classes_total, late: r.times_late } : w.attendance,
  };
}

const upsert = (client, sheetId, attemptId, change) => {
  const columns = Object.keys(change);
  return client.query(
    `INSERT INTO course_results (sheet_id, attempt_id, ${columns.join(', ')}) VALUES ($1, $2, ${columns.map((_, i) => `$${i + 3}`).join(', ')})
     ON CONFLICT (sheet_id, attempt_id) DO UPDATE SET ${columns.map((c) => `${c} = EXCLUDED.${c}`).join(', ')}, updated_at = NOW()`,
    [sheetId, attemptId, ...Object.values(change)]);
};

/** What stops a sheet being submitted or locked, student by student. */
function problemsOf(rows, role, cls) {
  const senior = cls.grade === '11' || cls.grade === '12';
  return rows.flatMap((r) => {
    const say = (message) => ({ attemptId: r.attemptId, name: r.name, message });
    const found = [];
    if (r.mark === null && !r.markCode) found.push(say('has no mark yet'));
    if (role === 'final' && senior && r.markCode === 'I') found.push(say('needs a mark: “I” can’t be a final in Grade 11 or 12'));
    if (role === 'final' && !r.markCode && r.waitingFor.length) found.push(say(`has nothing for ${r.waitingFor.join(' or ')}. Enter a mark, or excuse them in the gradebook`));
    const blank = Object.entries(SKILLS).filter(([k]) => !r.skills[k]).map(([, label]) => label);
    if (blank.length) found.push(say(blank.length === 6 ? 'has no learning skills yet' : `is missing ${blank.join(', ')}`));
    return found;
  });
}

async function view(client, school, classId, periodId) {
  const cls = await classOf(client, school, classId);
  const period = await getPeriod(school, periodId, client);
  const sheet = await sheetRow(client, school, cls, period);
  const saved = await resultsOf(client, sheet.sheet_id);
  const rows = (await worked(client, cls, period, sheet.sheet_id)).map((w) => toRow(w, saved.get(w.attemptId), sheet.status));
  return {
    cls, period, sheet, rows,
    data: {
      class: { classId, subject: cls.subject, grade: cls.grade, teacherName: cls.teacher_name, code: cls.code, title: cls.title, isMinistry: cls.is_ministry, creditValue: cls.credit_value, span: cls.course_span },
      period: { periodId, name: period.name, startsOn: period.startsOn, endsOn: period.endsOn, issuedOn: period.issuedOn, role: sheet.role },
      status: sheet.status, submittedAt: sheet.submitted_at, returnedAt: sheet.returned_at, returnedNote: sheet.status === 'open' ? sheet.returned_note : null, lockedAt: sheet.locked_at,
      median: sheet.status === 'locked' ? sheet.median : medianOf(rows.filter((r) => r.mark !== null).map((r) => r.mark)),
      students: rows, problems: sheet.status === 'locked' ? [] : problemsOf(rows, sheet.role, cls),
    },
  };
}

const getSheet = (school, classId, periodId) => inTransaction(async (client) => (await view(client, school, classId, periodId)).data);

/** One student's entry from a request, checked. Only what it names changes. */
function readEntry(e) {
  const bad = (message) => new SecondaryError(400, 'BAD_ENTRY', message);
  const out = {};
  if ('mark' in e) {
    if (e.mark !== null && !(Number.isInteger(e.mark) && e.mark >= 0 && e.mark <= 100)) throw bad('A mark is a whole number from 0 to 100.');
    // null gives the mark back to the gradebook.
    Object.assign(out, { mark: e.mark, mark_code: null, mark_typed: e.mark !== null });
  }
  if (e.markCode) {
    if (e.markCode !== 'I') throw bad('The only letter in place of a mark is I.');
    Object.assign(out, { mark: null, mark_code: 'I', mark_typed: true });
  }
  for (const [k, value] of Object.entries(e.skills ?? {})) {
    if (!Object.hasOwn(SKILL_COLUMNS, k) || (value !== null && !LEVELS.includes(value))) throw bad('A learning skill is E, G, S or N.');
    out[SKILL_COLUMNS[k]] = value;
  }
  if ('comment' in e) {
    const comment = String(e.comment ?? '').trim();
    if (comment.length > MAX_COMMENT) throw bad(`A comment has at most ${MAX_COMMENT} characters.`);
    out.comment = comment || null;
  }
  for (const k of ['esl', 'iep']) if (k in e) out[k] = e[k] === true;
  return out;
}

/** Saves some students' entries. A teacher while it is open; the office also once it is submitted. */
const saveEntries = (school, classId, periodId, entries, { userId, office }) => inTransaction(async (client) => {
  if (!Array.isArray(entries) || entries.length > 200) throw new SecondaryError(400, 'BAD_ENTRY', 'Send the students to save.');
  const { sheet, rows } = await view(client, school, classId, periodId);
  if (sheet.status === 'locked') throw new SecondaryError(409, 'MARKS_LOCKED', 'These marks are locked. The office can correct one, with a reason.');
  if (sheet.status === 'submitted' && !office) throw new SecondaryError(409, 'SUBMITTED', "You've submitted these marks. Take them back to change them.");
  const byAttempt = new Map(rows.map((r) => [r.attemptId, r]));
  for (const raw of entries) {
    const row = byAttempt.get(raw?.attemptId);
    if (!row) throw new SecondaryError(409, 'NOT_IN_CLASS', "Someone in this list isn't in the class any more. Reload the page.");
    const change = readEntry(raw);
    if (sheet.status === 'submitted' && change.mark_typed === false) change.mark = wholeMark(row.calculated);
    await upsert(client, sheet.sheet_id, raw.attemptId, { ...change, updated_by: userId });
  }
  return (await view(client, school, classId, periodId)).data;
});

const incomplete = (problems) => Object.assign(new SecondaryError(409, 'INCOMPLETE', `${problems.length} ${problems.length === 1 ? 'thing is' : 'things are'} missing.`), { data: { problems } });

/** Keeps what the gradebook and the rolls say now beside what the teacher entered. */
const keepRow = (client, sheetId, r, userId) => upsert(client, sheetId, r.attemptId, {
  mark: r.mark, mark_code: r.markCode, calculated_mark: r.calculated, updated_by: userId,
  classes_missed: r.attendance.missed, classes_total: r.attendance.total, times_late: r.attendance.late,
});

/** Hands the sheet in, and keeps what the gradebook and the rolls said that day. */
const submit = (school, classId, periodId, userId) => inTransaction(async (client) => {
  const { sheet, rows, data } = await view(client, school, classId, periodId);
  if (sheet.status !== 'open') throw new SecondaryError(409, 'ALREADY_SUBMITTED', 'These marks are already submitted.');
  if (!data.students.length) throw new SecondaryError(409, 'NO_STUDENTS', 'This class has no students.');
  if (data.problems.length) throw incomplete(data.problems);
  for (const r of rows) await keepRow(client, sheet.sheet_id, r, userId);
  await client.query("UPDATE course_mark_sheets SET status = 'submitted', submitted_by = $2, submitted_at = NOW(), returned_note = NULL, updated_at = NOW() WHERE sheet_id = $1", [sheet.sheet_id, userId]);
  return (await view(client, school, classId, periodId)).data;
});

/** Back to the teacher: taken back by them, or returned by the office with a note. */
const reopen = (school, classId, periodId, { userId, note = null }) => inTransaction(async (client) => {
  const { sheet } = await view(client, school, classId, periodId);
  if (sheet.status !== 'submitted') throw new SecondaryError(409, 'NOT_SUBMITTED', sheet.status === 'locked' ? 'These marks are locked.' : "These marks aren't submitted.");
  await client.query("UPDATE course_mark_sheets SET status = 'open', returned_by = $2, returned_at = NOW(), returned_note = $3, updated_at = NOW() WHERE sheet_id = $1",
    [sheet.sheet_id, userId, note ? String(note).trim().slice(0, 500) || null : null]);
  return (await view(client, school, classId, periodId)).data;
});

const outcome = (mark, cls, canGrant) => ({ status: mark >= PASS ? 'completed' : 'failed', credit: mark >= PASS && cls.is_ministry && canGrant ? cls.credit_value : 0 });

/** Nobody joins or leaves the class until this transaction is over. */
const holdClassList = (client, classId) => client.query('SELECT 1 FROM course_attempts WHERE class_id = $1 ORDER BY attempt_id FOR UPDATE', [classId]);

/** Whether a mark of this period earns a credit. Refused outright when it should and the school couldn't grant one that day. */
async function mayGrant(client, school, cls, period, role) {
  const canGrant = authority.covers(await authority.periodsOf(school, client), period.endsOn);
  if (role === 'final' && cls.is_ministry && !canGrant) throw new SecondaryError(409, 'NO_CREDIT_AUTHORITY', `${cls.code} earns an Ontario credit, and the school had no confirmed right to grant one on ${period.endsOn}. Ask for it in School Settings first.`);
  return canGrant;
}

/** Locks these students' results, and with a final writes each one's permanent course record. */
async function lockRows(client, { cls, period, sheet }, rows, { median, canGrant }) {
  await client.query('UPDATE course_results SET median = $2, locked_at = NOW(), updated_at = NOW() WHERE sheet_id = $1 AND attempt_id = ANY($3)', [sheet.sheet_id, median, rows.map((r) => r.attemptId)]);
  if (sheet.role !== 'final') return;
  for (const r of rows) {
    // An “I” in Grade 9 or 10 is a course not finished: no credit, and no mark to show.
    const { status, credit } = r.mark === null ? { status: 'failed', credit: 0 } : outcome(r.mark, cls, canGrant);
    await client.query(
      `UPDATE course_attempts a SET status = $2, mark = $3, credit_earned = $4, completed_on = $5, ended_on = $5, locked_at = NOW(), updated_at = NOW(),
              code = k.code, title = k.title, grade = k.grade, course_type = k.course_type, subject_area = k.subject_area, is_ministry = k.is_ministry, credit_value = k.credit_value, online = k.online
         FROM courses k WHERE k.course_id = a.course_id AND a.attempt_id = $1`, [r.attemptId, status, r.mark, credit, period.endsOn]);
  }
}

const lock = (school, classId, periodId, userId) => inTransaction(async (client) => {
  await holdClassList(client, classId);
  const { cls, period, sheet, rows, data } = await view(client, school, classId, periodId);
  if (sheet.status === 'locked') throw new SecondaryError(409, 'MARKS_LOCKED', 'These marks are already locked.');
  if (sheet.status !== 'submitted') throw new SecondaryError(409, 'NOT_SUBMITTED', "The teacher hasn't submitted these marks yet.");
  if (data.problems.length) throw incomplete(data.problems);
  if (sheet.role !== roleFor(period, cls)) throw new SecondaryError(409, 'PERIOD_CHANGED', `What ${period.name} is for has changed since these marks were submitted. Return them to the teacher, who can check and submit them again.`);
  const canGrant = await mayGrant(client, school, cls, period, sheet.role);

  const median = medianOf(rows.filter((r) => r.mark !== null).map((r) => r.mark));
  await lockRows(client, { cls, period, sheet }, rows, { median, canGrant });
  await client.query("UPDATE course_mark_sheets SET status = 'locked', locked_by = $2, locked_at = NOW(), median = $3, updated_at = NOW() WHERE sheet_id = $1", [sheet.sheet_id, userId, median]);
  return (await view(client, school, classId, periodId)).data;
});

/**
 * The office adds one student to a sheet that is already locked: someone who
 * joined the class late, or was left off its list. Theirs is locked at once;
 * nobody else's marks, and not the median their reports show, change.
 */
const addLate = (school, classId, periodId, body, userId) => inTransaction(async (client) => {
  await holdClassList(client, classId);
  const here = async () => {
    const sheet = await view(client, school, classId, periodId);
    return { ...sheet, row: sheet.rows.find((r) => r.attemptId === body?.attemptId) };
  };
  const { cls, period, sheet, row } = await here();
  if (sheet.status !== 'locked') throw new SecondaryError(409, 'NOT_LOCKED', "These marks aren't locked yet, so the teacher can still add this student's.");
  if (!row) throw new SecondaryError(409, 'NOT_IN_CLASS', "This student isn't in the class any more. Reload the page.");
  if (!row.late) throw new SecondaryError(409, 'MARKS_LOCKED', "This student's marks are already locked. Correct them instead.");
  const canGrant = await mayGrant(client, school, cls, period, sheet.role);
  await upsert(client, sheet.sheet_id, row.attemptId, { ...readEntry(body), updated_by: userId });
  const { row: entered } = await here();
  const problems = problemsOf([entered], sheet.role, cls);
  if (problems.length) throw new SecondaryError(409, 'INCOMPLETE', `${entered.name.split(' ')[0]} ${problems.map((p) => p.message).join(', and ')}.`);
  await keepRow(client, sheet.sheet_id, entered, userId);
  await lockRows(client, { cls, period, sheet }, [entered], { median: sheet.median, canGrant });
  return (await view(client, school, classId, periodId)).data;
});

/** Corrects one student's locked entry. The database keeps what it was, the reason and who. */
const correct = (school, resultId, body, userId) => inTransaction(async (client) => {
  const reason = String(body?.reason ?? '').replace(/\s+/g, ' ').trim().slice(0, 500);
  if (reason.length < 5) throw new SecondaryError(400, 'NEED_REASON', 'Say why the mark is changing. The reason is kept with it.');
  const { rows: [r] } = /^[0-9a-f-]{36}$/i.test(String(resultId)) ? await client.query(
    `SELECT r.attempt_id, r.locked_at, m.class_id, m.period_id, m.role FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id
      WHERE r.result_id = $1 AND m.school = $2 FOR UPDATE OF r`, [resultId, school]) : { rows: [] };
  if (!r) throw new SecondaryError(404, 'NOT_FOUND', "That mark isn't there any more.");
  if (!r.locked_at) throw new SecondaryError(409, 'NOT_LOCKED', "These marks aren't locked. Change them on the class's marks page.");
  const { mark_typed: _, ...change } = readEntry(body);
  if (r.role === 'final' && change.mark === null) throw new SecondaryError(400, 'BAD_ENTRY', 'A final mark is corrected to another mark.');
  if (!Object.keys(change).length) throw new SecondaryError(400, 'BAD_ENTRY', 'Nothing to correct.');

  await client.query("SELECT set_config('schoolmule.change_reason', $1, TRUE), set_config('schoolmule.change_by', $2, TRUE)", [reason, userId]);
  const columns = Object.keys(change);
  await client.query(`UPDATE course_results SET ${columns.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_by = $${columns.length + 2}, updated_at = NOW() WHERE result_id = $1`, [resultId, ...Object.values(change), userId]);
  if (r.role === 'final' && 'mark' in change) {
    const { rows: [a] } = await client.query('SELECT locked_at, is_ministry, credit_value::float AS credit_value, completed_on::text AS completed_on FROM course_attempts WHERE attempt_id = $1 FOR UPDATE', [r.attempt_id]);
    if (!a.locked_at) throw new SecondaryError(409, 'NOT_LOCKED', "This student's course isn't finished, so there is no final mark to correct.");
    const canGrant = authority.covers(await authority.periodsOf(school, client), a.completed_on);
    const { status, credit } = outcome(change.mark, a, canGrant);
    await client.query('UPDATE course_attempts SET mark = $2, status = $3, credit_earned = $4, updated_at = NOW() WHERE attempt_id = $1', [r.attempt_id, change.mark, status, credit]);
  }
  return { classId: r.class_id, periodId: r.period_id, attemptId: r.attempt_id };
});

/**
 * Every class a period reports on, and how far its sheet is, and the Grade 9 to
 * 12 classes of its term with no course, which report nothing. `teacherId`:
 * only the classes they teach.
 */
async function classesIn(school, periodId, { teacherId = null } = {}) {
  const period = await getPeriod(school, periodId);
  const TAUGHT = '($3::uuid IS NULL OR c.teacher_id = $3::uuid OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = $3::uuid))';
  const { rows } = await db.query(
    `SELECT c.class_id, c.subject, c.grade::text AS grade, c.teacher_id, c.teacher_name, c.term_id, c.course_id, c.course_span, k.code, k.title, m.status, m.submitted_at, m.locked_at, m.returned_note,
            (SELECT COUNT(*)::int FROM course_attempts a WHERE a.class_id = c.class_id AND a.status IN ('enrolled', 'completed', 'failed')) AS students
       FROM classes c JOIN courses k ON k.course_id = c.course_id LEFT JOIN course_mark_sheets m ON m.class_id = c.class_id AND m.period_id = $4
      WHERE c.school = $1 AND c.school_year_id = $2 AND c.archived_at IS NULL AND ${TAUGHT}
      ORDER BY k.grade::int, k.code, c.teacher_name`, [school, period.schoolYearId, teacherId, periodId]);
  const { rows: withoutCourse } = await db.query(
    `SELECT c.class_id AS "classId", c.subject, c.grade::text AS grade, c.teacher_name AS "teacherName"
       FROM classes c
      WHERE c.school = $1 AND c.school_year_id = $2 AND c.archived_at IS NULL AND ${TAUGHT}
        AND c.term_id = $4 AND c.course_id IS NULL AND c.grade::text IN ('9', '10', '11', '12')
      ORDER BY c.grade::text::int, c.subject, c.teacher_name`, [school, period.schoolYearId, teacherId, period.termId]);
  return {
    period,
    classes: rows.map((c) => ({ ...c, role: roleFor(period, c) })).filter((c) => c.role !== 'none').map((c) => ({
      classId: c.class_id, code: c.code, title: c.title, subject: c.subject, grade: c.grade, teacherName: c.teacher_name, span: c.course_span, role: c.role,
      students: c.students, status: c.status ?? 'open', submittedAt: c.submitted_at, lockedAt: c.locked_at, returnedNote: (c.status ?? 'open') === 'open' ? c.returned_note : null,
    })),
    withoutCourse,
  };
}

module.exports = { SKILLS, LEVELS, medianOf, getSheet, saveEntries, submit, reopen, lock, addLate, correct, classesIn };
