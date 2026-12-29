// services/listImport/apply.js
//
// Brings a checked batch in, all of it or none of it: staff, then students,
// then classes, each made the way the product makes them by hand, and a line in
// import_records for everything made or filled in, in one transaction. Staff
// get no email here; invites.js sends those when the admin asks.

const { inTransaction } = require('../../utils/transaction');
const adminUserQueries = require('../../queries/adminUser.queries');
const bulkQueries = require('../../queries/bulk.queries');
const messagingQueries = require('../../queries/messaging.queries');
const { diffFillable, applyUpdate, fieldByTarget, sideEffects } = require('../import/studentImportTarget');
const { insertStudent } = require('../students/insertStudent');
const { insertClass, enrollGrade } = require('../classes/insertClass');
const { addressTaken } = require('../account/addressTaken');
const { ImportError } = require('./readFiles');
const { plain } = require('./values');
const { loadBatch, lockImports, uninvitedStaff } = require('./batches');
const { planBatch, digestOf, assertOpen, MAX_PROBLEMS } = require('./check');
const { enrolmentDigests } = require('./enrolment');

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
    if (person.title) await client.query('UPDATE users SET staff_title = $2 WHERE user_id = $1', [person.userId, person.title.slice(0, MAX_STAFF_TITLE)]);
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

/** Fills in what a student who is here already is missing, never over what they have. -> [{ studentId, before }] */
async function fillStudents(client, already) {
  const byId = new Map();
  for (const row of already) if (row.studentId && !byId.has(row.studentId)) byId.set(row.studentId, row.values);
  if (!byId.size) return [];
  const { rows } = await client.query('SELECT * FROM students WHERE student_id = ANY($1::uuid[]) ORDER BY student_id FOR UPDATE', [[...byId.keys()]]);
  const filled = [];
  for (const student of rows) {
    const diff = diffFillable(student, byId.get(student.student_id));
    if (!diff.length) continue;
    await applyUpdate(client, student.student_id, diff);
    filled.push({
      studentId: student.student_id,
      before: Object.fromEntries(diff.map((d) => [d.targetField, { was: student[fieldByTarget.get(d.targetField).column] ?? null, now: d.to }])),
    });
  }
  return filled;
}

/**
 * Makes the classes and puts their grade in them, as POST /api/classes does.
 * Where the lists themselves say who is in 4A and who in 4B, a class for 4A
 * takes 4A's students and not all of Grade 4.
 */
async function makeClasses(client, classes, { school, schoolYearId, term, placed }) {
  const ids = [];
  for (const cls of classes) {
    const row = await insertClass(client, {
      school, schoolYearId, grade: cls.grade, subject: cls.subject, teacherId: idOf(cls.teacher), teacherName: nameOf(cls.teacher), termId: term.term_id, termName: term.name,
    });
    ids.push(row.class_id);
    const sameGrade = placed.filter((s) => s.grade === cls.grade && s.section);
    const mine = cls.section ? sameGrade.filter((s) => plain(s.section) === plain(cls.section)).map((s) => s.studentId) : [];
    if (mine.length) await client.query(bulkQueries.enrollSpecificStudents, [row.class_id, mine]);
    else await enrollGrade(client, row, schoolYearId);
  }
  return ids;
}

const insertRecords = `
  INSERT INTO import_records (batch_id, entity, entity_id, action, before)
  SELECT $1, r.entity, r.id, r.action, r.before FROM jsonb_to_recordset($2::jsonb) AS r(entity TEXT, id UUID, action TEXT, before JSONB)`;
const markApplied = "UPDATE import_batches SET status = 'applied', applied_at = NOW(), summary = summary || $2 WHERE batch_id = $1 AND status = 'draft'";

/**
 * POST /batches/:id/apply
 * @param {{ school: string, batchId: string, fillBlanks?: boolean }} p  into the batch's own school year
 * @returns {Promise<{ counts: { students: { created, filled }, staff: { created }, classes: { created } }, invitesPending: number }>}
 * @throws {ImportError} NOT_A_DRAFT (a second press as well), CHECK_AGAIN, NOT_READY, EXPIRED; nothing is written then
 */
async function applyBatch({ school, batchId, fillBlanks = false }) {
  try {
    return await inTransaction(async (client) => {
      await lockImports(client, school); // two batches of the same people can't both find them missing
      const batch = await loadBatch(school, batchId, { client, lock: true });
      assertOpen(batch);
      if (!batch.checkedAs || batch.checkedAs !== digestOf(batch.sheets)) throw checkAgain();
      const plan = await planBatch(batch, client);
      if (!plan.ready) throw new ImportError(409, 'NOT_READY', plan.problems[0].message);
      const where = { school, schoolYearId: batch.schoolYearId };

      await makeStaff(client, plan.staff.create, school);
      const students = await makeStudents(client, plan.students.create, where);
      await sideEffects.enrollInGradeClasses(client, students, where); // the classes their grade has already
      const filled = fillBlanks ? await fillStudents(client, plan.students.already) : [];
      const withParents = [...students.map((s) => s.student_id), ...filled.map((f) => f.studentId)];
      const { rows: guardians } = withParents.length ? await client.query(messagingQueries.insertGuardianRowsForStudents, [withParents]) : { rows: [] };
      const placed = [
        ...plan.students.create.map((s, i) => ({ studentId: students[i].student_id, grade: s.values.grade, section: s.section })),
        ...plan.students.already.filter((s) => s.studentId).map((s) => ({ studentId: s.studentId, grade: s.values.grade, section: s.section })),
      ];
      const classIds = await makeClasses(client, plan.classes.create, { ...where, term: plan.term, placed });

      const [inClasses, ofClasses] = [await enrolmentDigests(client, 'student', students.map((s) => s.student_id)), await enrolmentDigests(client, 'class', classIds)];
      const created = (entity, id, enrolled) => ({ entity, id, action: 'created', before: enrolled === undefined ? null : { enrolled } });
      await client.query(insertRecords, [batchId, JSON.stringify([
        ...plan.staff.create.map((p) => created('user', p.userId)),
        ...students.map((s) => created('student', s.student_id, inClasses.get(s.student_id))),
        ...filled.map((f) => ({ entity: 'student', id: f.studentId, action: 'filled', before: f.before })),
        ...guardians.map((g) => created('guardian_link', g.parent_student_link_id)),
        ...classIds.map((id) => created('class', id, ofClasses.get(id))),
      ])]);

      const { rowCount } = await client.query(markApplied, [batchId, JSON.stringify({
        created: { students: students.length, staff: plan.staff.create.length, classes: classIds.length },
        filled: filled.length,
        leftOut: { rows: plan.leftOut, problems: plan.problems.slice(0, MAX_PROBLEMS) },
      })]);
      if (rowCount !== 1) throw checkAgain();
      return {
        counts: { students: { created: students.length, filled: filled.length }, staff: { created: plan.staff.create.length }, classes: { created: classIds.length } },
        invitesPending: (await uninvitedStaff(school, batchId, client)).length,
      };
    });
  } catch (err) {
    // Someone took one of these addresses in the same moment.
    if (err.code === '23505') throw checkAgain();
    throw err;
  }
}

module.exports = { applyBatch };
