// services/secondary/reportCards.js
//
// What a Grade 9 to 12 report card is made of. It is for a reporting period,
// and the period's name takes the place of a term: in report_cards, in the
// queue that prints them and in the email. Only locked marks are ever printed.

const db = require('../../config/database');
const { PERSON_NAME } = require('../../queries/personName');
const { isSecondary } = require('../../utils/gradeRank');
const { getPeriod, roleFor } = require('./periods');

const IN_COURSE = ['enrolled', 'completed', 'failed'];
const SKILL_COLUMNS = { responsibility: 'responsibility', organization: 'organization', independentWork: 'independent_work', collaboration: 'collaboration', initiative: 'initiative', selfRegulation: 'self_regulation' };

/** The period with this name in the student's year, or null. */
function periodNamed(periods, name) {
  const wanted = String(name ?? '').trim();
  return periods.find((p) => p.name === wanted) ?? periods.find((p) => p.name.toLowerCase() === wanted.toLowerCase()) ?? null;
}

const ATTEMPTS = `
  SELECT a.attempt_id, a.student_id, a.class_id, a.code, a.title, a.grade, a.is_ministry, a.credit_value::float AS credit_value, a.credit_earned::float AS credit_earned, a.status, a.mark,
         a.ended_on::text, c.term_id, c.course_id, c.course_span, c.subject, COALESCE(NULLIF(${PERSON_NAME('t')}, ''), c.teacher_name, '') AS teacher
    FROM course_attempts a JOIN classes c ON c.class_id = a.class_id LEFT JOIN users t ON t.user_id = c.teacher_id
   WHERE a.source = 'class' AND a.status = ANY($1)`;

/** "First" and "Final" in a semester; "1st", "2nd" and "Final" in a course that runs all year. */
function labelled(periods, cls) {
  const full = cls.course_span === 'full_year';
  const ordinals = full ? ['1st', '2nd', '3rd', '4th'] : ['First', 'Second', 'Third', 'Fourth'];
  let n = 0;
  return periods.map((p) => ({ period: p, role: roleFor(p, cls) })).filter((r) => r.role !== 'none').map((r) => ({ ...r, label: r.role === 'final' ? 'Final' : ordinals[n++] ?? `${n}th` }));
}

/**
 * A student's courses in one period, each with every report it gets that year.
 * `waiting`: the codes of the courses whose marks for this period aren't locked.
 */
async function coursesOf(client, { studentId, period, periods, credits }) {
  const { rows: attempts } = await client.query(`${ATTEMPTS} AND a.student_id = $2 ORDER BY a.grade::int DESC NULLS LAST, a.code, a.title`, [[...IN_COURSE, 'withdrawn'], studentId]);
  const { rows: results } = await client.query(
    `SELECT r.*, m.period_id, m.status AS sheet_status FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id WHERE r.attempt_id = ANY($1)`, [attempts.map((a) => a.attempt_id)]);
  const { rows: locked } = await client.query(
    `SELECT class_id FROM course_mark_sheets WHERE period_id = $1 AND status = 'locked' AND class_id = ANY($2)`, [period.periodId, attempts.map((a) => a.class_id)]);
  const lockedHere = new Set(locked.map((l) => l.class_id));
  const resultIn = (attempt, periodId) => results.find((r) => r.attempt_id === attempt.attempt_id && r.period_id === periodId && r.locked_at);

  const waiting = [];
  const courses = attempts.flatMap((a) => {
    const reports = labelled(periods, a);
    const now = reports.find((r) => r.period.periodId === period.periodId);
    if (!now) return [];
    const mine = resultIn(a, period.periodId);
    // A withdrawal shows from the report after it, and always on the course's last one.
    const gone = ({ period: p, role }) => a.status === 'withdrawn' && !resultIn(a, p.periodId) && (role === 'final' || !a.ended_on || a.ended_on <= p.endsOn);
    if (a.status !== 'withdrawn' && !lockedHere.has(a.class_id)) { waiting.push(a.code ?? a.title); return []; }
    // Locked without them: they joined the class after that report.
    if (!mine && !gone(now)) return [];
    return [{
      id: a.attempt_id, code: a.code ?? '', title: a.title, teacher: a.teacher, grade: a.grade ?? '', esl: Boolean(mine?.esl), iep: Boolean(mine?.iep),
      withdrawn: gone(now), comment: mine?.comment ?? '',
      reports: reports.map((report) => {
        const { period: p, role, label } = report;
        const past = p.endsOn <= period.endsOn;
        const r = past ? resultIn(a, p.periodId) : null;
        const left = past && gone(report);
        return {
          id: p.periodId, label, period: p.name, current: p.periodId === period.periodId, final: role === 'final', reported: Boolean(r) || left,
          mark: left ? a.mark : r ? r.mark ?? r.mark_code : null, median: r?.median ?? null,
          credit: left ? 'W' : r && role === 'final' && credits && a.is_ministry ? a.credit_earned : null,
          skills: Object.fromEntries(Object.entries(SKILL_COLUMNS).filter(([, c]) => r?.[c]).map(([k, c]) => [k, r[c]])),
          missed: r?.classes_missed ?? null, total: r?.classes_total ?? null, late: r?.times_late ?? null,
        };
      }),
    }];
  });
  return { courses, waiting };
}

/**
 * For the Report Cards page: each student in Grades 9 to 12, how many of their
 * courses a period reports, and which still wait for their marks to be locked.
 */
async function marksStatus(school, periodId) {
  const period = await getPeriod(school, periodId);
  const { rows } = await db.query(
    `${ATTEMPTS} AND a.school = $2 AND c.school_year_id = $3 ORDER BY a.code, a.title`, [IN_COURSE, school, period.schoolYearId]);
  const { rows: sheets } = await db.query(
    `SELECT m.class_id, COALESCE(array_agg(r.attempt_id) FILTER (WHERE r.attempt_id IS NOT NULL), '{}') AS attempts
       FROM course_mark_sheets m LEFT JOIN course_results r ON r.sheet_id = m.sheet_id WHERE m.period_id = $1 AND m.status = 'locked' GROUP BY m.class_id`, [periodId]);
  const locked = new Map(sheets.map((s) => [s.class_id, new Set(s.attempts)]));
  const byStudent = new Map();
  for (const a of rows) {
    if (roleFor(period, a) === 'none') continue;
    const marks = locked.get(a.class_id);
    if (marks && !marks.has(a.attempt_id)) continue;
    const entry = byStudent.get(a.student_id) ?? { studentId: a.student_id, total: 0, complete: 0, missing: [] };
    byStudent.set(a.student_id, entry);
    entry.total += 1;
    if (marks) entry.complete += 1;
    else entry.missing.push({ classId: a.class_id, subject: [a.code, a.title].filter(Boolean).join(' '), teacherName: a.teacher || null });
  }
  return [...byStudent.values()];
}

/** The period a preview shows when none is named: the student's last one with locked marks, else the year's first. */
async function periodToPreview(client, student) {
  if (!isSecondary(student.grade)) return null;
  const { rows: [last] } = await client.query(
    `SELECT p.name FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id JOIN reporting_periods p ON p.period_id = m.period_id JOIN course_attempts a ON a.attempt_id = r.attempt_id
      WHERE a.student_id = $1 AND r.locked_at IS NOT NULL ORDER BY p.ends_on DESC LIMIT 1`, [student.student_id]);
  if (last) return last.name;
  const { rows: [first] } = await client.query('SELECT p.name FROM reporting_periods p WHERE p.school = $1 AND p.school_year_id = $2 ORDER BY p.ends_on LIMIT 1', [student.school, student.school_year_id]);
  return first?.name ?? null;
}

module.exports = { periodNamed, coursesOf, marksStatus, periodToPreview };
