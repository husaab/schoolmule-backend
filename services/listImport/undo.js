// services/listImport/undo.js
//
// Takes an import back: what it made, where nobody has built on it since, and
// the blanks it filled, where the value is still the one it wrote. Anything a
// person has touched stays and is reported with the reason. Once, within 30
// days, all in one transaction. When there is nothing to take back the import
// stays as it is, and can be undone later.
//
// Classes go first, then students, then staff: an account leads the classes and
// homerooms the import gave it until those are gone. A class that stays keeps
// its students. A student is deleted the way the product deletes one
// (restorable, never erased); a class and an unused account are deleted outright.

const { inTransaction } = require('../../utils/transaction');
const classQueries = require('../../queries/class.queries');
const studentQueries = require('../../queries/student.queries');
const { fieldByTarget } = require('../import/studentImportTarget');
const { invalidateUser } = require('../access/accessStore');
const { gradeLabel } = require('../staffDirectory');
const { ImportError } = require('./readFiles');
const { UNDO_DAYS } = require('./rules');
const { batchRow, lockImports } = require('./batches');
const { studentsMoved, classesMoved } = require('./enrolment');
const { tablesPointingAt } = require('./references');

const DAY_MS = 24 * 60 * 60 * 1000;

/** The reason a person can act on, of all the tables that point at a record. */
function reasonFor(tables) {
  const some = (pattern) => [...tables].some((t) => pattern.test(t));
  if (some(/assess|mark|report|progress|^jk_|^sk_|quiz|submission|classwork/)) return 'HAS_MARKS';
  if (some(/attendance|check_in/)) return 'HAS_ATTENDANCE';
  return 'CHANGED';
}

// The same moment for a row nobody has saved since: both are the transaction's
// NOW(). A row that doesn't say when counts as touched, and is kept.
const TOUCHED = "COALESCE(last_modified_at > created_at + INTERVAL '1 second', TRUE)";
const lockRows = {
  class: `SELECT class_id AS id, subject, grade::text AS grade, ${TOUCHED} AS touched FROM classes WHERE class_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY class_id FOR UPDATE`,
  student: `SELECT student_id AS id, name, deleted_at IS NOT NULL AS gone, ${TOUCHED} AS touched FROM students_all WHERE student_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY student_id FOR UPDATE`,
  user: `SELECT user_id AS id, TRIM(CONCAT_WS(' ', first_name, last_name)) AS name, is_archived, ${TOUCHED} AS touched,
                (password <> '!' OR last_login_at IS NOT NULL OR last_seen_at IS NOT NULL OR google_sub IS NOT NULL OR apple_sub IS NOT NULL) AS used
           FROM users WHERE user_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY user_id FOR UPDATE`,
};
/** Splits records into those to remove and those to keep, with why. */
const judge = (rows, reason) => {
  const [go, stay] = [[], []];
  for (const row of rows) { const why = reason(row); if (why) stay.push({ ...row, why }); else go.push(row); }
  return { go, stay };
};
const idsOf = (rows) => rows.map((row) => row.id);

async function judgeClasses(client, batch, before) {
  const { rows } = await client.query(lockRows.class, [[...before.keys()], batch.school]);
  const built = await tablesPointingAt(client, 'class', idsOf(rows), ['class_students']);
  const { moved, now } = await classesMoved(client, batch, new Map(rows.map((c) => [c.id, before.get(c.id)])));
  const verdict = judge(rows, (c) => {
    if (built.has(c.id)) return reasonFor(built.get(c.id));
    if (moved.has(c.id)) return 'ENROLMENT_CHANGED';
    return c.touched ? 'CHANGED' : null;
  });
  return { ...verdict, studentsKept: new Set(verdict.stay.flatMap((c) => now.get(c.id))) };
}

async function judgeStudents(client, batch, before, inKeptClass) {
  const { rows } = await client.query(lockRows.student, [[...before.keys()], batch.school]);
  const here = rows.filter((s) => !s.gone); // one somebody deleted already is theirs
  const built = await tablesPointingAt(client, 'student', idsOf(here), ['class_students']);
  const moved = await studentsMoved(client, batch, new Map(here.map((s) => [s.id, before.get(s.id)])));
  return judge(here, (s) => {
    if (built.has(s.id)) return reasonFor(built.get(s.id));
    if (inKeptClass.has(s.id)) return 'IN_KEPT_CLASS';
    if (moved.has(s.id)) return 'ENROLMENT_CHANGED';
    return s.touched ? 'CHANGED' : null;
  });
}

// After the students have gone: a deleted student's homeroom teacher doesn't count.
const selectHomerooms = 'SELECT DISTINCT homeroom_teacher_id AS id FROM students WHERE homeroom_teacher_id = ANY($1::uuid[])';

async function judgeStaff(client, batch, ids, invited) {
  const { rows } = await client.query(lockRows.user, [ids, batch.school]);
  const built = await tablesPointingAt(client, 'user', idsOf(rows), ['students_all.homeroom_teacher_id']);
  const withHomeroom = new Set((await client.query(selectHomerooms, [idsOf(rows)])).rows.map((r) => r.id));
  return judge(rows, (u) => {
    if (u.used) return 'HAS_SIGNED_IN';
    const tables = built.get(u.id);
    if (withHomeroom.has(u.id) || (tables && [...tables].some((t) => ['classes', 'class_teachers'].includes(t)))) return 'HAS_STUDENTS';
    return tables || invited.has(u.id) || u.is_archived || u.touched ? 'CHANGED' : null;
  });
}

/** Puts the blanks back that still hold what the import wrote. -> how many */
async function clearFilled(client, records, school) {
  let cleared = 0;
  for (const { entity_id: id, before } of records) {
    const fields = Object.entries(before || {}).filter(([field]) => fieldByTarget.has(field));
    for (const [field, { was, now }] of fields) {
      const { column } = fieldByTarget.get(field); // one of ours, never the file's
      const { rowCount } = await client.query(
        `UPDATE students SET ${column} = $3, last_modified_at = NOW() WHERE student_id = $1 AND school::text = $4 AND ${column}::text = $2`, [id, now, was, school]);
      cleared += rowCount;
    }
  }
  return cleared;
}

const refusal = (code, message) => new ImportError(409, code, message);

/**
 * POST /batches/:id/undo
 * @returns {Promise<{ removed: { students, staff, classes }, kept: Array<{ entity, name, reason }>, status: 'undone'|'applied' }>}
 *   the batch's status now. 'applied': nothing could be taken back, and undo can be pressed again. Otherwise the result is kept on the batch.
 */
async function undoBatch({ school, batchId, userId }) {
  let accounts = [];
  const result = await inTransaction(async (client) => {
    await lockImports(client, school);
    const batch = await batchRow(client, school, batchId, { lock: true });
    if (batch.status === 'undone') throw refusal('ALREADY_UNDONE', 'This import was undone already.');
    if (batch.status !== 'applied') throw refusal('NOT_APPLIED', 'This import has not been brought in.');
    if (Date.now() - new Date(batch.appliedAt).getTime() > UNDO_DAYS * DAY_MS) throw refusal('TOO_LATE', `An import can be undone for ${UNDO_DAYS} days.`);

    // Locked, so an invitation on its way out is finished first or doesn't start.
    const { rows: records } = await client.query('SELECT entity, entity_id, action, before, invited_at FROM import_records WHERE batch_id = $1 ORDER BY entity, entity_id FOR UPDATE', [batchId]);
    const made = (entity, side) => new Map(records.filter((r) => r.entity === entity && r.action === 'created').map((r) => [r.entity_id, r.before?.[side] || []]));

    // Judged before anything goes: taking a class away changes who is in what.
    const classes = await judgeClasses(client, batch, made('class', 'students'));
    const students = await judgeStudents(client, batch, made('student', 'classes'), classes.studentsKept);
    for (const id of idsOf(classes.go)) await client.query(classQueries.deleteClassById, [id]);
    if (students.go.length) await client.query(studentQueries.softDeleteStudents, [idsOf(students.go), school, userId]);
    const cleared = await clearFilled(client, records.filter((r) => r.action === 'filled'), school);

    const staff = await judgeStaff(client, batch, [...made('user').keys()], new Set(records.filter((r) => r.invited_at).map((r) => r.entity_id)));
    accounts = idsOf(staff.go);
    if (accounts.length) {
      // Only deleted students are left with them; one who is restored has no homeroom teacher any more.
      await client.query('UPDATE students_all SET homeroom_teacher_id = NULL WHERE homeroom_teacher_id = ANY($1::uuid[])', [accounts]);
      await client.query('DELETE FROM users WHERE user_id = ANY($1::uuid[]) AND school::text = $2', [accounts, school]);
    }

    const kept = (entity, rows, name) => rows.map((row) => ({ entity, name: name(row), reason: row.why }));
    const outcome = {
      removed: { students: students.go.length, staff: staff.go.length, classes: classes.go.length },
      kept: [...kept('student', students.stay, (s) => s.name), ...kept('user', staff.stay, (u) => u.name), ...kept('class', classes.stay, (c) => `${gradeLabel(c.grade)} ${c.subject}`)],
    };
    const undone = cleared > 0 || Object.values(outcome.removed).some((n) => n > 0);
    if (undone) await client.query("UPDATE import_batches SET status = 'undone', undone_at = NOW(), summary = summary || $2 WHERE batch_id = $1", [batchId, JSON.stringify({ undone: outcome })]);
    return { ...outcome, status: undone ? 'undone' : 'applied' };
  });
  accounts.forEach(invalidateUser);
  return result;
}

module.exports = { undoBatch };
