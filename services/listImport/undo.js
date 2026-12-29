// services/listImport/undo.js
//
// Takes an import back: what it made, where nobody has built on it since, and
// the blanks it filled, where the value is still the one it wrote. Anything a
// person has touched stays and is reported with the reason. Once, within 30
// days, all in one transaction.
//
// Classes go first, then students, then staff: an account leads the classes and
// homerooms the import gave it until those are gone. A student is deleted the
// way the product deletes one (restorable, never erased); a class and an unused
// account are deleted outright.

const { inTransaction } = require('../../utils/transaction');
const classQueries = require('../../queries/class.queries');
const studentQueries = require('../../queries/student.queries');
const { fieldByTarget } = require('../import/studentImportTarget');
const { invalidateUser } = require('../access/accessStore');
const { gradeLabel } = require('../staffDirectory');
const { ImportError } = require('./readFiles');
const { UNDO_DAYS } = require('./rules');
const { batchRow, lockImports } = require('./batches');
const { enrolmentDigests } = require('./enrolment');
const { tablesPointingAt } = require('./references');

const DAY_MS = 24 * 60 * 60 * 1000;

/** The reason a person can act on, of all the tables that point at a record. */
function reasonFor(tables) {
  const some = (pattern) => [...tables].some((t) => pattern.test(t));
  if (some(/assess|mark|report|progress|^jk_|^sk_|quiz|submission|classwork/)) return 'HAS_MARKS';
  if (some(/attendance|check_in/)) return 'HAS_ATTENDANCE';
  return 'CHANGED';
}

// The same moment for a row nobody has saved since: both are the transaction's NOW().
const TOUCHED = "last_modified_at > created_at + INTERVAL '1 second'";
const lockRows = {
  class: `SELECT class_id AS id, subject, grade::text AS grade, ${TOUCHED} AS touched FROM classes WHERE class_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY class_id FOR UPDATE`,
  student: `SELECT student_id AS id, name, deleted_at IS NOT NULL AS gone, ${TOUCHED} AS touched FROM students_all WHERE student_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY student_id FOR UPDATE`,
  user: `SELECT user_id AS id, TRIM(CONCAT_WS(' ', first_name, last_name)) AS name, is_archived, ${TOUCHED} AS touched,
                (password <> '!' OR last_login_at IS NOT NULL OR last_seen_at IS NOT NULL OR google_sub IS NOT NULL OR apple_sub IS NOT NULL) AS used
           FROM users WHERE user_id = ANY($1::uuid[]) AND school::text = $2 ORDER BY user_id FOR UPDATE`,
};
const selectGuardians = `SELECT parent_student_link_id AS id, student_id, COALESCE(NULLIF(TRIM(parent_name), ''), parent_email, '') AS name, (parent_id IS NOT NULL OR invited_at IS NOT NULL) AS taken_up
  FROM parent_students WHERE parent_student_link_id = ANY($1::uuid[]) FOR UPDATE`;

/** Splits records into those to remove and those to keep, with why. */
const judge = (rows, reason) => {
  const [go, stay] = [[], []];
  for (const row of rows) { const why = reason(row); if (why) stay.push({ ...row, why }); else go.push(row); }
  return { go, stay };
};
const idsOf = (rows) => rows.map((row) => row.id);

async function undoClasses(client, ids, school, before) {
  const { rows } = await client.query(lockRows.class, [ids, school]);
  const built = await tablesPointingAt(client, 'class', idsOf(rows), ['class_students']);
  const now = await enrolmentDigests(client, 'class', idsOf(rows));
  return judge(rows, (c) => {
    if (built.has(c.id)) return reasonFor(built.get(c.id));
    if ((before.get(c.id)?.enrolled ?? null) !== now.get(c.id)) return 'ENROLMENT_CHANGED';
    return c.touched ? 'CHANGED' : null;
  });
}

async function undoStudents(client, ids, school, before, ourGuardians) {
  const { rows } = await client.query(lockRows.student, [ids, school]);
  const here = rows.filter((s) => !s.gone); // one somebody deleted already is theirs
  const built = await tablesPointingAt(client, 'student', idsOf(here), ['class_students', 'parent_students']);
  const now = await enrolmentDigests(client, 'student', idsOf(here));
  const { rows: linked } = await client.query(
    `SELECT DISTINCT student_id FROM parent_students WHERE student_id = ANY($1::uuid[])
       AND (parent_id IS NOT NULL OR invited_at IS NOT NULL OR parent_student_link_id <> ALL($2::uuid[]))`, [idsOf(here), ourGuardians]);
  const withParents = new Set(linked.map((l) => l.student_id));
  return judge(here, (s) => {
    if (built.has(s.id)) return reasonFor(built.get(s.id));
    if ((before.get(s.id)?.enrolled ?? null) !== now.get(s.id)) return 'ENROLMENT_CHANGED';
    return withParents.has(s.id) || s.touched ? 'CHANGED' : null;
  });
}

async function undoStaff(client, ids, school, invited) {
  const { rows } = await client.query(lockRows.user, [ids, school]);
  const built = await tablesPointingAt(client, 'user', idsOf(rows));
  return judge(rows, (u) => {
    if (u.used) return 'HAS_SIGNED_IN';
    const tables = built.get(u.id);
    if (tables && [...tables].some((t) => ['classes', 'class_teachers', 'students_all'].includes(t))) return 'HAS_STUDENTS';
    return tables || invited.has(u.id) || u.is_archived || u.touched ? 'CHANGED' : null;
  });
}

/** Puts the blanks back that still hold what the import wrote. */
async function clearFilled(client, records, school) {
  for (const { entity_id: id, before } of records) {
    const fields = Object.entries(before || {}).filter(([field]) => fieldByTarget.has(field));
    for (const [field, { was, now }] of fields) {
      const { column } = fieldByTarget.get(field); // one of ours, never the file's
      await client.query(
        `UPDATE students SET ${column} = $3, last_modified_at = NOW() WHERE student_id = $1 AND school::text = $4 AND ${column}::text = $2`, [id, now, was, school]);
    }
  }
}

const refusal = (code, message) => new ImportError(409, code, message);

/**
 * POST /batches/:id/undo
 * @returns {Promise<{ removed: { students, staff, classes }, kept: Array<{ entity, name, reason }> }>}  kept on the batch as well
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
    const made = (entity) => records.filter((r) => r.entity === entity && r.action === 'created').map((r) => r.entity_id);
    const before = new Map(records.filter((r) => r.action === 'created').map((r) => [r.entity_id, r.before]));

    // Judged before anything goes: taking a class away changes who is in what.
    const classes = await undoClasses(client, made('class'), school, before);
    const students = await undoStudents(client, made('student'), school, before, made('guardian_link'));
    for (const id of idsOf(classes.go)) await client.query(classQueries.deleteClassById, [id]);
    if (students.go.length) await client.query(studentQueries.softDeleteStudents, [idsOf(students.go), school, userId]);

    await clearFilled(client, records.filter((r) => r.action === 'filled'), school);
    // The guardian rows go with their student; a kept student keeps theirs.
    const { rows: guardians } = await client.query(selectGuardians, [made('guardian_link')]);
    const keptStudents = new Set(idsOf(students.stay));
    const links = judge(guardians.filter((g) => !keptStudents.has(g.student_id)), (g) => (g.taken_up ? 'CHANGED' : null));
    if (links.go.length) await client.query('DELETE FROM parent_students WHERE parent_student_link_id = ANY($1::uuid[])', [idsOf(links.go)]);

    // A deleted student no longer has the homeroom teacher this import made.
    const staffIds = made('user');
    await client.query('UPDATE students_all SET homeroom_teacher_id = NULL WHERE student_id = ANY($1::uuid[]) AND homeroom_teacher_id = ANY($2::uuid[])', [idsOf(students.go), staffIds]);
    const staff = await undoStaff(client, staffIds, school, new Set(records.filter((r) => r.invited_at).map((r) => r.entity_id)));
    if (staff.go.length) await client.query('DELETE FROM users WHERE user_id = ANY($1::uuid[]) AND school::text = $2', [idsOf(staff.go), school]);
    accounts = idsOf(staff.go);

    const kept = (entity, rows, name) => rows.map((row) => ({ entity, name: name(row), reason: row.why }));
    const undone = {
      removed: { students: students.go.length, staff: staff.go.length, classes: classes.go.length },
      kept: [
        ...kept('student', students.stay, (s) => s.name),
        ...kept('user', staff.stay, (u) => u.name),
        ...kept('class', classes.stay, (c) => `${gradeLabel(c.grade)} ${c.subject}`),
        ...kept('guardian_link', links.stay, (g) => g.name),
      ],
    };
    await client.query("UPDATE import_batches SET status = 'undone', undone_at = NOW(), summary = summary || $2 WHERE batch_id = $1", [batchId, JSON.stringify({ undone })]);
    return undone;
  });
  accounts.forEach(invalidateUser);
  return result;
}

module.exports = { undoBatch };
