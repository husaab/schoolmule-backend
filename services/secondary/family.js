// services/secondary/family.js
//
// What a family sees of high school: a child's courses, credits and progress
// toward the diploma, the comments of report cards already sent, and classes
// missed. Parents and the student get the same.
//
// The school says when a final mark shows (School Settings -> High school):
//   emailed  once that report card has been emailed to the family, or the
//            school year is over
//   locked   as soon as the office has locked it
//   never    families don't see the record at all
// What is only the office's (notes, corrections, courses somebody left and
// nobody has said why) is never in the answer.

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { PERSON_NAME } = require('../../queries/personName');
const { progress } = require('./diploma');
const { ENDS_COURSE } = require('./periods');
const { readRecord } = require('./record');
const { settingsOf } = require('./settings');

const SHOWN = ['enrolled', 'completed', 'failed', 'withdrawn'];
const FINISHED = ['completed', 'failed'];

/** A report card of this term (for Grades 9 to 12, a reporting period's name) has gone to the family. */
const SENT = (student, term) => `EXISTS (SELECT 1 FROM report_cards r WHERE r.student_id = ${student} AND r.term = ${term} AND r.email_sent)`;

/** The finished courses whose final mark the family may see. */
async function releasedAttempts(client, attempts, when) {
  const ids = attempts.filter((a) => a.source === 'class' && FINISHED.includes(a.status)).map((a) => a.attemptId);
  if (when === 'locked' || ids.length === 0) return new Set(ids);
  const { rows } = await client.query(
    `SELECT a.attempt_id FROM course_attempts a JOIN classes c ON c.class_id = a.class_id JOIN school_years y ON y.school_year_id = c.school_year_id
      WHERE a.attempt_id = ANY($1)
        AND ((NOT y.is_active AND y.end_date < CURRENT_DATE)
             OR EXISTS (SELECT 1 FROM reporting_periods p WHERE p.school_year_id = c.school_year_id AND ${ENDS_COURSE('p', 'c')} AND ${SENT('a.student_id', 'p.name')}))`, [ids]);
  return new Set(rows.map((r) => r.attempt_id));
}

/** A course whose mark hasn't been sent looks like one still being taken, and earns nothing yet. */
const held = (a) => ({ ...a, status: 'enrolled', mark: null, creditEarned: 0, completedOn: null, substitution: false, markToCome: true });

/** Null when there is nothing to show: no high school record, or the school keeps it to itself. */
async function familyRecord(school, studentId) {
  const { enabled, familiesSee } = await settingsOf(school);
  if (!enabled || familiesSee === 'never') return null;
  return inTransaction(async (client) => {
    const { rows } = await client.query('SELECT 1 FROM secondary_record_students WHERE student_id = $1', [studentId]);
    if (!rows.length) return null;
    const r = await readRecord(client, school, studentId);
    const open = await releasedAttempts(client, r.attempts, familiesSee);
    const attempts = r.attempts.filter((a) => SHOWN.includes(a.status))
      .map((a) => (a.source === 'class' && FINISHED.includes(a.status) && !open.has(a.attemptId) ? held(a) : { ...a, markToCome: false }));
    return {
      studentId: r.studentId, name: r.name, grade: r.grade, grantsCredits: r.grantsCredits,
      diplomaOn: r.record.diplomaOn, certificateOn: r.record.certificateOn,
      attempts: attempts.map((a) => ({
        attemptId: a.attemptId, source: a.source, code: a.code, title: a.title, grade: a.grade, status: a.status, startedOn: a.startedOn, endedOn: a.endedOn, completedOn: a.completedOn,
        mark: a.mark, creditEarned: a.creditEarned, creditValue: a.creditValue, substitution: a.substitution, otherSchool: a.otherSchool, markToCome: a.markToCome,
      })),
      hours: r.hours,
      progress: progress({
        grade9Year: r.record.grade9Year, attempts, hours: r.hours.reduce((n, h) => n + h.hours, 0), hoursNeeded: r.record.hoursRequired, requirements: r.requirements,
      }),
    };
  });
}

const SKILLS = ['responsibility', 'organization', 'independent_work', 'collaboration', 'initiative', 'self_regulation'];
/** Each course's comment and learning skills, from the report cards sent to the family. */
async function sentComments(studentId, schoolYearId) {
  const { rows } = await db.query(
    `SELECT c.class_id, a.code, a.title, a.grade, p.name AS term, r.comment, ${SKILLS.map((s) => `r.${s}`).join(', ')},
            COALESCE(NULLIF(${PERSON_NAME('t')}, ''), c.teacher_name) AS teacher_name
       FROM course_results r
       JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id
       JOIN reporting_periods p ON p.period_id = m.period_id
       JOIN course_attempts a ON a.attempt_id = r.attempt_id
       JOIN classes c ON c.class_id = a.class_id
       LEFT JOIN users t ON t.user_id = c.teacher_id
      WHERE a.student_id = $1 AND r.locked_at IS NOT NULL AND ($2::uuid IS NULL OR c.school_year_id = $2) AND ${SENT('a.student_id', 'p.name')}
      ORDER BY p.ends_on DESC, a.code, a.title`, [studentId, schoolYearId]);
  return rows.map((r) => ({
    classId: r.class_id, subject: [r.code, r.title].filter(Boolean).join(' '), classGrade: r.grade, teacherName: r.teacher_name, term: r.term,
    workHabits: null, behavior: null, comment: r.comment,
    skills: { responsibility: r.responsibility, organization: r.organization, independentWork: r.independent_work, collaboration: r.collaboration, initiative: r.initiative, selfRegulation: r.self_regulation },
  }));
}

/** Classes missed and lates in each course, from the class rolls. Empty for a child with no high school courses. */
async function attendanceByCourse(studentId, from, to) {
  const { rows } = await db.query(
    `SELECT c.class_id, a.code, a.title,
            COUNT(*) FILTER (WHERE upper(d.status::text) IN ('ABSENT', 'EXCUSED'))::int AS missed,
            COUNT(*) FILTER (WHERE upper(d.status::text) = 'LATE')::int AS late,
            COUNT(d.status)::int AS total
       FROM course_attempts a JOIN classes c ON c.class_id = a.class_id
       LEFT JOIN class_attendance d ON d.class_id = a.class_id AND d.student_id = a.student_id AND d.attendance_date BETWEEN $2 AND $3
      WHERE a.student_id = $1 AND a.source = 'class' AND a.status = ANY($4) AND (d.status IS NOT NULL OR a.status = 'enrolled')
      GROUP BY c.class_id, a.code, a.title ORDER BY a.code, a.title`, [studentId, from, to, SHOWN]);
  return rows.map((r) => ({ classId: r.class_id, code: r.code, title: r.title, missed: r.missed, late: r.late, total: r.total }));
}

module.exports = { familyRecord, sentComments, attendanceByCourse };
