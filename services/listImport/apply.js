// services/listImport/apply.js
//
// Brings a checked batch in, all of it or none of it: staff, then students, then
// parents, then classes, each made the way the product makes them by hand, and a line in
// import_records for everything made, in one transaction. A student who is here
// already is never written on: only a new class takes them, with their grade.
// Nobody gets an email here; invites.js sends those when the admin asks. The
// parents' contact details on a list of students go on the student's file and
// nowhere else, as from the student form: guardian rows made from them would
// freeze who gets the emails. A list of parents is what makes accounts for them.

const { inTransaction } = require('../../utils/transaction');
const adminUserQueries = require('../../queries/adminUser.queries');
const bulkQueries = require('../../queries/bulk.queries');
const { insertStudent } = require('../students/insertStudent');
const { insertClass } = require('../classes/insertClass');
const { isSecondary } = require('../../utils/gradeRank');
const { courseNamed, linkCourse } = require('../secondary/classCourse');
const { addressTaken } = require('../account/addressTaken');
const { takeInvite } = require('../invites/inviteCap');
const { makeParentAccounts, linkParents } = require('../guardians/parentAccounts');
const { cleanPhone } = require('../../utils/phone');
const { ImportError } = require('./readFiles');
const { clip } = require('./profile');
const { loadBatch, lockImports, uninvitedPeople } = require('./batches');
const { planBatch, tokenOf, toRemember, assertOpen } = require('./check');
const { enrolmentsOf } = require('./enrolment');

const MAX_STAFF_TITLE = 60; // as the Users page
const checkAgain = () => new ImportError(409, 'CHECK_AGAIN', 'Something changed since the check. Check again, then bring them in.');

async function makeStaff(client, people, school) {
  // An account is an invitation to be sent: a school on trial makes so many a day, here as on the Users page.
  if (people.length && !(await takeInvite(school, client, people.length))) throw checkAgain();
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
 * Makes the parents' accounts and links them, and those who have one, to their children.
 * Inviting them is what a school on trial does so many times a day, not this (invites.js).
 */
async function makeParents(client, people, newStudents, school) {
  const fresh = people.filter((p) => !p.userId);
  // Their addresses were asked about in this transaction, with the plan.
  const made = await makeParentAccounts(client, school, fresh.map((p) => ({ ...p, phone: p.phone && cleanPhone(p.phone) })));
  const links = people.flatMap((p) => p.children.map((child) => ({
    studentId: child.studentId ?? newStudents[child.made].student_id, userId: p.userId ?? made.get(p.email),
    email: p.email, name: `${p.first} ${p.last}`.trim(), phone: p.phone, relation: child.relation,
  })));
  return { userIds: [...made.values()], ...(await linkParents(client, school, links)) };
}

/** Makes the classes and puts the plan's students in them, the new ones in the classes there were already too. -> the new classes' ids */
async function makeClasses(client, plan, newStudents, { school, schoolYearId }) {
  const enrol = (classId, students) => (students.length ? client.query(bulkQueries.enrollSpecificStudents, [classId, students]) : null);
  const made = (places) => places.map((i) => newStudents[i].student_id);
  for (const { classId, newStudents: places } of plan.enrol.existing) await enrol(classId, made(places));
  const ids = [];
  for (const cls of plan.classes.create) {
    const term = (isSecondary(cls.grade) && plan.highSchoolTerm) || plan.term;
    const row = await insertClass(client, {
      school, schoolYearId, grade: cls.grade, subject: cls.subject, teacherId: idOf(cls.teacher), teacherName: nameOf(cls.teacher), termId: term.term_id, termName: term.name,
    });
    const course = await courseNamed(client, { school, grade: cls.grade, subject: cls.subject });
    if (course) await linkCourse(client, row.class_id, course, 'semester');
    ids.push(row.class_id);
    await enrol(row.class_id, [...made(cls.newStudents), ...cls.studentIds]);
  }
  return ids;
}

const insertRecords = `
  INSERT INTO import_records (batch_id, entity, entity_id, enrolled)
  SELECT $1, r.entity, r.id, r.enrolled FROM jsonb_to_recordset($2::jsonb) AS r(entity TEXT, id UUID, enrolled JSONB)`;
const markApplied = "UPDATE import_batches SET status = 'applied', applied_at = NOW(), checked_columns = NULL, summary = summary || $2 WHERE batch_id = $1 AND status = 'draft'";

/**
 * POST /batches/:id/apply
 * @param {{ school: string, batchId: string, checkToken: string }} p  into the batch's own school year
 * @returns {Promise<{ counts: { students: { created }, staff: { created }, parents: { created }, classes: { created } }, linkedParents?: number, invitesPending: number }>}
 * @throws {ImportError} NOT_A_DRAFT (a second press as well), CHECK_AGAIN, NOT_READY, EXPIRED; nothing is written then
 */
async function applyBatch({ school, batchId, checkToken }) {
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
      const parents = await makeParents(client, plan.parents.people, students, school);
      const classIds = await makeClasses(client, plan, students, where);

      const studentIds = students.map((s) => s.student_id);
      const [inClasses, ofClasses] = [await enrolmentsOf(client, 'student', studentIds), await enrolmentsOf(client, 'class', classIds)];
      const made = (entity, id, enrolled = null) => ({ entity, id, enrolled });
      await client.query(insertRecords, [batchId, JSON.stringify([
        ...[...plan.staff.create.map((p) => p.userId), ...parents.userIds].map((id) => made('user', id)),
        ...parents.added.map((l) => made('guardian_added', l.linkId, [l.userId])),
        ...parents.linked.map((l) => made('guardian_linked', l.linkId, [l.userId])),
        ...studentIds.map((id) => made('student', id, inClasses.get(id))),
        ...classIds.map((id) => made('class', id, ofClasses.get(id))),
      ])]);

      const created = { students: students.length, staff: plan.staff.create.length, parents: parents.userIds.length, classes: classIds.length };
      const linked = plan.counts.parents.linked; // parents who had an account already, and got a child
      const { rowCount } = await client.query(markApplied, [batchId, JSON.stringify({ created, ...(linked ? { linkedParents: linked } : {}), ...toRemember(plan) })]);
      if (rowCount !== 1) throw checkAgain();
      return {
        counts: Object.fromEntries(Object.entries(created).map(([kind, n]) => [kind, { created: n }])),
        ...(linked ? { linkedParents: linked } : {}),
        invitesPending: (await uninvitedPeople(school, batchId, client)).length,
      };
    });
  } catch (err) {
    // Someone took one of these addresses in the same moment.
    if (err.code === '23505') throw checkAgain();
    throw err;
  }
}

module.exports = { applyBatch };
