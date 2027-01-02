// services/listImport/undo.js
//
// Takes an import back: what it made, where nobody has built on it since.
// Anything a person has touched stays and is reported with the reason. Once,
// within 30 days, all in one transaction. When there is nothing to take back
// the import stays as it is, and can be undone later.
//
// Parents go first, so that what links them to a new student doesn't keep the
// student: a parent whose account stays keeps their children. Then classes, then
// students, then staff: an account leads the classes and homerooms the import
// gave it until those are gone. A class that stays keeps its students. A student is deleted the way the product deletes one
// (restorable, never erased); a class and an unused account are deleted outright.

const { inTransaction } = require('../../utils/transaction');
const classQueries = require('../../queries/class.queries');
const studentQueries = require('../../queries/student.queries');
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

/** Accounts that are still as the import made them. `except`: what the caller judges itself */
async function judgeAccounts(client, batch, ids, invited, except, builtOn) {
  const { rows } = await client.query(lockRows.user, [ids, batch.school]);
  const built = await tablesPointingAt(client, 'user', idsOf(rows), except);
  return judge(rows, (u) => {
    if (u.used) return 'HAS_SIGNED_IN';
    const tables = built.get(u.id);
    return builtOn?.(u.id, tables) ?? (tables || invited.has(u.id) || u.is_archived || u.touched ? 'CHANGED' : null);
  });
}

const selectRoles = "SELECT user_id AS id FROM users WHERE user_id = ANY($1::uuid[]) AND role::text = 'PARENT'";
// Only a row that still has the account the import gave it. $1 [{ id, account }]
const GIVEN = 'jsonb_to_recordset($1::jsonb) AS g(id UUID, account UUID) WHERE ps.parent_student_link_id = g.id AND ps.parent_id = g.account';
const dropLinks = `DELETE FROM parent_students ps USING ${GIVEN} RETURNING ps.parent_id AS account`;
const emptyLinks = `UPDATE parent_students ps SET parent_id = NULL FROM ${GIVEN} RETURNING g.account`;
// Copies of the parents on a new student's file, made with the links: they say nothing the file doesn't. Only where
// nobody else is left on the child: beside another row they are what the other parent gets the emails by. $1 student_id[]
const IS_COPY = (ps) => `(${ps}.source = 'file' AND ${ps}.parent_id IS NULL AND ${ps}.invited_at IS NULL)`;
const dropCopies = `DELETE FROM parent_students ps WHERE ps.student_id = ANY($1::uuid[]) AND ${IS_COPY('ps')}
  AND NOT EXISTS (SELECT 1 FROM parent_students o WHERE o.student_id = ps.student_id AND ${IS_COPY('o')} IS NOT TRUE)`;

/** Takes the parents back: their links, and the accounts nobody has used. -> the accounts to delete, those that stay, and how many people are off their children */
async function removeParents(client, batch, { accounts, links, students, invited }) {
  const parents = idsOf((await client.query(selectRoles, [accounts])).rows);
  const verdict = await judgeAccounts(client, batch, parents, invited, ['parent_students.parent_id']);
  const staying = new Set(idsOf(verdict.stay));
  const given = (entity) => JSON.stringify(links.filter((l) => l.entity === entity && !staying.has(l.account)).map(({ id, account }) => ({ id, account })));
  const off = [...(await client.query(dropLinks, [given('guardian_added')])).rows, ...(await client.query(emptyLinks, [given('guardian_linked')])).rows];
  if (links.length) await client.query(dropCopies, [students]);
  // Somebody linked them to a child since, by hand or from another list: the account is in use.
  const { rows: linked } = await client.query('SELECT DISTINCT parent_id AS id FROM parent_students WHERE parent_id = ANY($1::uuid[])', [idsOf(verdict.go)]);
  const inUse = new Set(idsOf(linked));
  return {
    go: verdict.go.filter((p) => !inUse.has(p.id)), stay: [...verdict.stay, ...verdict.go.filter((p) => inUse.has(p.id)).map((p) => ({ ...p, why: 'CHANGED' }))],
    off: new Set([...idsOf(verdict.go).filter((id) => !inUse.has(id)), ...off.map((l) => l.account)]).size, all: new Set(parents),
  };
}

// After the students have gone: a deleted student's homeroom teacher doesn't count.
const selectHomerooms = 'SELECT DISTINCT homeroom_teacher_id AS id FROM students WHERE homeroom_teacher_id = ANY($1::uuid[])';

async function judgeStaff(client, batch, ids, invited) {
  const withHomeroom = new Set((await client.query(selectHomerooms, [ids])).rows.map((r) => r.id));
  return judgeAccounts(client, batch, ids, invited, ['students_all.homeroom_teacher_id'],
    (id, tables) => (withHomeroom.has(id) || (tables && [...tables].some((t) => ['classes', 'class_teachers'].includes(t))) ? 'HAS_STUDENTS' : null));
}

const refusal = (code, message) => new ImportError(409, code, message);

/**
 * POST /batches/:id/undo
 * @returns {Promise<{ removed: { students, staff, parents, classes }, kept: Array<{ entity, name, reason }>, status: 'undone'|'applied' }>}
 *   the batch's status now. 'applied': nothing could be taken back, and undo can be pressed again. Otherwise the result is kept on the batch.
 */
async function undoBatch({ school, batchId, userId }) {
  let accounts = [];
  const result = await inTransaction(async (client) => {
    await lockImports(client, school);
    const batch = await batchRow(client, school, batchId, { lock: true });
    if (batch.status === 'undone') throw refusal('ALREADY_UNDONE', 'This import was undone already.');
    if (batch.status !== 'applied') throw refusal('NOT_APPLIED', 'This import has not been brought in.');
    if (batch.busy) throw refusal('BUSY_WITH_BATCH', 'Invitations for this import are going out right now. Undo it once they are sent.');
    if (Date.now() - new Date(batch.appliedAt).getTime() > UNDO_DAYS * DAY_MS) throw refusal('TOO_LATE', `An import can be undone for ${UNDO_DAYS} days.`);

    const { rows: records } = await client.query('SELECT entity, entity_id, enrolled, invited_at FROM import_records WHERE batch_id = $1 ORDER BY entity, entity_id FOR UPDATE', [batchId]);
    const made = (entity) => new Map(records.filter((r) => r.entity === entity).map((r) => [r.entity_id, r.enrolled || []]));

    const invited = new Set(records.filter((r) => r.invited_at).map((r) => r.entity_id));
    const parents = await removeParents(client, batch, {
      accounts: [...made('user').keys()], invited, students: [...made('student').keys()],
      links: records.filter((r) => /^guardian_/.test(r.entity)).map((r) => ({ id: r.entity_id, entity: r.entity, account: r.enrolled[0] })),
    });

    // Judged before anything goes: taking a class away changes who is in what.
    const classes = await judgeClasses(client, batch, made('class'));
    const students = await judgeStudents(client, batch, made('student'), classes.studentsKept);
    for (const id of idsOf(classes.go)) await client.query(classQueries.deleteClassById, [id]);
    if (students.go.length) await client.query(studentQueries.softDeleteStudents, [idsOf(students.go), school, userId]);

    const staff = await judgeStaff(client, batch, [...made('user').keys()].filter((id) => !parents.all.has(id)), invited);
    accounts = [...idsOf(staff.go), ...idsOf(parents.go)];
    if (accounts.length) {
      // Only deleted students are left with them; one who is restored has no homeroom teacher any more.
      await client.query('UPDATE students_all SET homeroom_teacher_id = NULL WHERE homeroom_teacher_id = ANY($1::uuid[])', [accounts]);
      await client.query('DELETE FROM users WHERE user_id = ANY($1::uuid[]) AND school::text = $2', [accounts, school]);
    }

    const kept = (entity, rows, name) => rows.map((row) => ({ entity, name: name(row), reason: row.why }));
    const outcome = {
      removed: { students: students.go.length, staff: staff.go.length, parents: parents.off, classes: classes.go.length },
      kept: [...kept('student', students.stay, (s) => s.name), ...kept('user', [...staff.stay, ...parents.stay], (u) => u.name), ...kept('class', classes.stay, (c) => `${gradeLabel(c.grade)} ${c.subject}`)],
    };
    const undone = Object.values(outcome.removed).some((n) => n > 0);
    if (undone) await client.query("UPDATE import_batches SET status = 'undone', undone_at = NOW(), summary = summary || $2 WHERE batch_id = $1", [batchId, JSON.stringify({ undone: outcome })]);
    return { ...outcome, status: undone ? 'undone' : 'applied' };
  });
  accounts.forEach(invalidateUser);
  return result;
}

module.exports = { undoBatch };
