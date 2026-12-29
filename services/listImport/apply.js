// services/listImport/apply.js
//
// Brings a checked batch in, all of it or none of it: staff, then students,
// then classes, each made the way the product makes them by hand, and a line in
// import_records for everything made or filled in, in one transaction. Staff
// get no email here; invites.js sends those when the admin asks. Parents'
// contact details go on the student's file and nowhere else, as from the
// student form: guardian rows made here would freeze who gets the emails.

const { inTransaction } = require('../../utils/transaction');
const adminUserQueries = require('../../queries/adminUser.queries');
const bulkQueries = require('../../queries/bulk.queries');
const { diffFillable, applyUpdate, fieldByTarget } = require('../import/studentImportTarget');
const { insertStudent } = require('../students/insertStudent');
const { insertClass } = require('../classes/insertClass');
const { addressTaken } = require('../account/addressTaken');
const { ImportError } = require('./readFiles');
const { clip } = require('./profile');
const { loadBatch, lockImports, uninvitedStaff } = require('./batches');
const { planBatch, tokenOf, assertOpen, MAX_PROBLEMS, MAX_FILLS } = require('./check');
const { enrolmentsOf } = require('./enrolment');

const MAX_STAFF_TITLE = 60; // as the Users page
const checkAgain = () => new ImportError(409, 'CHECK_AGAIN', 'Something changed since the check. Check again, then bring them in.');

async function makeStaff(client, people, school) {
  for (const person of people) {
    if (await addressTaken(person.email, {}, client)) throw checkAgain(); // the rule itself, asked last
    const { rows: [account] } = await client.query(adminUserQueries.insertInvitedUser, [
      person.email, `${person.first} ${person.last}`, person.first, person.last, school, person.role, null, person.honorific,
    ]);
    person.userId = account.user_id;
    if (person.role !== 'ADMIN') continue;
    // Only an administrator carries a job title, and only one who teaches can lead a class.
    if (person.title) await client.query('UPDATE users SET staff_title = $2 WHERE user_id = $1', [person.userId, clip(person.title, MAX_STAFF_TITLE)]);
    if (person.teaches) await client.query(adminUserQueries.setAlsoTeachesInSchool, [person.userId, school]);
  }
}
const idOf = (teacher) => (teacher ? teacher.id ?? teacher.planned.userId : null);
const nameOf = (teacher) => { const p = teacher.planned || teacher; return `${p.first} ${p.last}`.trim(); };

async function makeStudents(client, students, { school, schoolYearId }) {
  const made = [];
  for (const { values: v, homeroom } of students) {
    made.push(await insertStudent(client, {
      name: v.name, grade: v.grade, school, schoolYearId, homeroomTeacherId: idOf(homeroom), oen: v.oen ?? null, gender: v.gender ?? null,
      mother: { name: v.motherName, email: v.motherEmail, phone: v.motherPhone }, father: { name: v.fatherName, email: v.fatherEmail, phone: v.fatherPhone },
      emergencyContact: v.emergencyContact ?? null, dateOfBirth: v.dateOfBirth, address: v.address, healthCardNumber: v.healthCardNumber,
      medicalNotes: v.medicalNotes, studentEmail: v.studentEmail ?? null,
    }));
  }
  return made;
}

/**
 * Fills in the blanks the plan named, never over what a student has.
 * @returns {Promise<Array<{ studentId, before, shown: { sheetId, row, name, rowName?, fields } }>>}
 */
async function fillStudents(client, already) {
  const toFill = new Map(already.filter((r) => r.studentId && Object.keys(r.fill).length).map((r) => [r.studentId, r]));
  if (!toFill.size) return [];
  // Not FOR UPDATE: a mark or an attendance entered meanwhile holds the student's key and mustn't wait for us.
  const { rows } = await client.query('SELECT * FROM students WHERE student_id = ANY($1::uuid[]) ORDER BY student_id FOR NO KEY UPDATE', [[...toFill.keys()]]);
  const filled = [];
  for (const student of rows) {
    const { sheetId, row, rowName, fill } = toFill.get(student.student_id);
    const diff = diffFillable(student, fill);
    if (!diff.length) continue;
    await applyUpdate(client, student.student_id, diff);
    filled.push({
      studentId: student.student_id,
      before: Object.fromEntries(diff.map((d) => [d.targetField, { was: student[fieldByTarget.get(d.targetField).column] ?? null, now: d.to }])),
      shown: { sheetId, row, name: student.name, ...(rowName ? { rowName } : {}), fields: diff.map((d) => d.targetField) },
    });
  }
  return filled;
}

/** Makes the classes and puts the plan's students in them, the new ones in the classes there were already too. -> the new classes' ids */
async function makeClasses(client, plan, newStudents, { school, schoolYearId }) {
  const enrol = (classId, students) => (students.length ? client.query(bulkQueries.enrollSpecificStudents, [classId, students]) : null);
  const made = (places) => places.map((i) => newStudents[i].student_id);
  for (const { classId, newStudents: places } of plan.enrol.existing) await enrol(classId, made(places));
  const ids = [];
  for (const cls of plan.classes.create) {
    const row = await insertClass(client, {
      school, schoolYearId, grade: cls.grade, subject: cls.subject, teacherId: idOf(cls.teacher), teacherName: nameOf(cls.teacher), termId: plan.term.term_id, termName: plan.term.name,
    });
    ids.push(row.class_id);
    await enrol(row.class_id, [...made(cls.newStudents), ...cls.studentIds]);
  }
  return ids;
}

const insertRecords = `
  INSERT INTO import_records (batch_id, entity, entity_id, action, before)
  SELECT $1, r.entity, r.id, r.action, r.before FROM jsonb_to_recordset($2::jsonb) AS r(entity TEXT, id UUID, action TEXT, before JSONB)`;
const markApplied = "UPDATE import_batches SET status = 'applied', applied_at = NOW(), summary = summary || $2 WHERE batch_id = $1 AND status = 'draft'";

/**
 * POST /batches/:id/apply
 * @param {{ school: string, batchId: string, checkToken: string, fillBlanks?: boolean }} p  into the batch's own school year
 * @returns {Promise<{ counts: { students: { created, filled }, staff: { created }, classes: { created } }, invitesPending: number, fills, fillsTotal }>}
 * @throws {ImportError} NOT_A_DRAFT (a second press as well), CHECK_AGAIN, NOT_READY, EXPIRED; nothing is written then
 */
async function applyBatch({ school, batchId, checkToken, fillBlanks = false }) {
  try {
    return await inTransaction(async (client) => {
      await lockImports(client, school); // two batches of the same people can't both find them missing
      const batch = await loadBatch(school, batchId, { client, lock: true });
      assertOpen(batch);
      if (typeof checkToken !== 'string' || !batch.checkedAs || checkToken !== batch.checkedAs) throw checkAgain();
      const plan = await planBatch(batch, client);
      if (!plan.ready) throw new ImportError(409, 'NOT_READY', plan.problems[0].message);
      if (tokenOf(batch.sheets, plan) !== checkToken) throw checkAgain(); // the school has changed since
      const where = { school, schoolYearId: batch.schoolYearId };

      await makeStaff(client, plan.staff.create, school);
      const students = await makeStudents(client, plan.students.create, where);
      const filled = fillBlanks ? await fillStudents(client, plan.students.already) : [];
      const classIds = await makeClasses(client, plan, students, where);

      const studentIds = students.map((s) => s.student_id);
      const [inClasses, ofClasses] = [await enrolmentsOf(client, 'student', studentIds), await enrolmentsOf(client, 'class', classIds)];
      const created = (entity, id, before = null) => ({ entity, id, action: 'created', before });
      await client.query(insertRecords, [batchId, JSON.stringify([
        ...plan.staff.create.map((p) => created('user', p.userId)),
        ...studentIds.map((id) => created('student', id, { classes: inClasses.get(id) })),
        ...filled.map((f) => ({ entity: 'student', id: f.studentId, action: 'filled', before: f.before })),
        ...classIds.map((id) => created('class', id, { students: ofClasses.get(id) })),
      ])]);

      const fills = { fills: filled.slice(0, MAX_FILLS).map((f) => f.shown), fillsTotal: filled.length };
      const { rowCount } = await client.query(markApplied, [batchId, JSON.stringify({
        created: { students: students.length, staff: plan.staff.create.length, classes: classIds.length },
        filled: filled.length,
        ...fills,
        leftOut: { rows: plan.leftOut, problems: plan.problems.slice(0, MAX_PROBLEMS) },
      })]);
      if (rowCount !== 1) throw checkAgain();
      return {
        counts: { students: { created: students.length, filled: filled.length }, staff: { created: plan.staff.create.length }, classes: { created: classIds.length } },
        invitesPending: (await uninvitedStaff(school, batchId, client)).length,
        ...fills,
      };
    });
  } catch (err) {
    // Someone took one of these addresses in the same moment.
    if (err.code === '23505') throw checkAgain();
    throw err;
  }
}

module.exports = { applyBatch };
