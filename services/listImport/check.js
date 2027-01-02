// services/listImport/check.js
//
// What bringing in a batch would do, before anything is done: the plan
// (plan.js) made against what the school has now. The answer carries a token of
// everything it said. apply.js makes the same plan again inside its transaction
// and goes ahead only for the same token: what the admin saw is what happens.

const crypto = require('crypto');
const db = require('../../config/database');
const { selectCurrentTerm, inCurrentTerm } = require('../../queries/termScope');
const { TEACHING_STAFF, STAFF_ACCOUNT } = require('../../queries/teachingStaff');
const { addressHolders } = require('../account/addressTaken');
const { selectRemovals } = require('../../queries/guardians.queries');
const { whoHolds } = require('../guardians/parentAccounts');
const { invitesLeft } = require('../invites/inviteCap');
const { loadBatch, notADraft, expired } = require('./batches');
const { planImport, staffEmails, parentEmails, LOOK_AT } = require('./plan');
const { FIELDS } = require('./fields');
const { settingsOf, gradesOf } = require('../secondary/settings');
const { nameColumn } = require('./mapper');

const MAX_LISTED = 200; // of anything the check lists

// Archived students as well: nobody else may be given their OEN. $1 school, $2 school_year_id
const selectStudents = `SELECT student_id, name, grade::text AS grade, oen, date_of_birth, student_email, mother_name, mother_email, father_name, father_email, is_archived IS TRUE AS archived
  FROM students WHERE school::text = $1 AND school_year_id = $2 ORDER BY student_id`;
// Everyone with a staff account: "Ms. Khan" may be any of them, also one who doesn't teach or has left (people.js). $1 school
const selectStaff = `SELECT user_id AS id, first_name AS first, last_name AS last, email, ${TEACHING_STAFF('users')} AS teaches, is_archived IS TRUE AS archived, is_verified_school IS NOT TRUE AS waiting
  FROM users WHERE school::text = $1 AND ${STAFF_ACCOUNT('users')} ORDER BY user_id`;
// Who is linked to which child already. $1 school, $2 school_year_id
const selectLinks = `SELECT ps.student_id, ps.parent_id FROM parent_students ps JOIN students s ON s.student_id = ps.student_id
  WHERE s.school::text = $1 AND s.school_year_id = $2 AND ps.parent_id IS NOT NULL`;
// Not the archived ones, which nobody joins any more. Older classes carry only their term's name, which every year has: those of this year. $1 school, $2 term_id, $3 its name, $4 school_year_id
const selectTermClasses = `SELECT c.class_id, c.subject, c.grade::text AS grade, c.teacher_id FROM classes c
  WHERE c.school::text = $1 AND ${inCurrentTerm('c', '$2', '$3')} AND (c.term_id IS NOT NULL OR c.school_year_id = $4) AND c.archived_at IS NULL ORDER BY c.class_id`;
// The high school's own current term, where it has one. $1 school, $2 school_year_id
const selectHighSchoolTerm = 'SELECT term_id, name FROM terms WHERE school::text = $1 AND school_year_id = $2 AND is_active AND high_school ORDER BY start_date DESC LIMIT 1';

const two = (n) => String(n).padStart(2, '0');
/** A DATE as pg hands it over (that day, local midnight) -> 'YYYY-MM-DD' */
const isoDay = (day) => (day instanceof Date ? `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}` : day);

/** Who holds an address, as plan.js asks it. */
const holderFor = (school) => ({ owner, accounts = [] }) => {
  if (owner) return { owner: true };
  const mine = accounts.filter((a) => a.school === school);
  const colleague = mine.find((a) => a.worksThere);
  if (colleague) return { userId: colleague.userId };
  return mine.length ? { otherRole: true } : {};
};

/** A draft's plan, against its own school and school year, whatever year the caller has selected. */
async function planBatch(batch, client) {
  const { school, schoolYearId, sheets } = batch;
  const emails = staffEmails(sheets);
  const { rows: students } = await client.query(selectStudents, [school, schoolYearId]);
  const { rows: people } = await client.query(selectStaff, [school]);
  const { rows: [term = null] } = await client.query(selectCurrentTerm, [school, schoolYearId]);
  const { rows: [highSchoolTerm = null] } = await client.query(selectHighSchoolTerm, [school, schoolYearId]);
  const { rows: classes } = term ? await client.query(selectTermClasses, [school, term.term_id, term.name, schoolYearId]) : { rows: [] };
  const held = emails.length ? await addressHolders(emails, client) : new Map();
  const holders = new Map([...held].map(([email, holder]) => [email, holderFor(school)(holder)]));
  const hasParents = sheets.some((s) => s.kind === 'parents');
  const parentHolders = await whoHolds(hasParents ? parentEmails(sheets) : [], school, client);
  const { rows: links } = hasParents ? await client.query(selectLinks, [school, schoolYearId]) : { rows: [] };
  const { rows: removals } = hasParents ? await client.query(selectRemovals, [school, schoolYearId]) : { rows: [] };
  const staffRoom = emails.length ? await invitesLeft(school, client) : null;

  return { ...planImport({ sheets, students: students.map((s) => ({ ...s, date_of_birth: isoDay(s.date_of_birth) })), people, classes, holders, parentHolders, links: new Set(links.map((l) => `${l.student_id}|${l.parent_id}`)), removed: new Set(removals.map((r) => `${r.student_id}|${r.email}`)), term, highSchoolTerm, offered: gradesOf(await settingsOf(school, client)), staffRoom }), term, highSchoolTerm };
}

const sorted = (map) => Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : 1));
/** Everything the admin decided and everything they were told, as one short text. */
const tokenOf = (sheets, plan) => crypto.createHash('sha256').update(JSON.stringify([
  sheets.map((s) => [s.sheetId, s.kind, s.headerRow, sorted(s.mapping), sorted(s.valueMaps).map(([name, map]) => [name, sorted(map)]), s.nameOrder]),
  plan.counts, plan.problems, plan.newStudents, plan.newStaff, plan.newParents, plan.admins, plan.classPlan, plan.enrolSummary, plan.term?.term_id ?? null,
  ...(plan.highSchoolTerm ? [plan.highSchoolTerm.term_id] : []),
])).digest('hex');

const digest = (value) => crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 16);
/** Where every column of the lists goes and how its values are read, as { sheetId: { index: digest } }. */
const columnsOf = (sheets) => Object.fromEntries(sheets.map((s) => [s.sheetId, Object.fromEntries(s.columns.map(({ index }) => {
  const field = FIELDS[s.kind]?.length ? s.mapping[index] ?? null : null;
  return [index, digest(field && [s.kind, s.headerRow, field, sorted(s.valueMaps?.[field]), index === nameColumn(s) ? s.nameOrder : null])];
}))]));
/** The columns that go somewhere else, or are read otherwise, than at the last check. None at the first. */
const changedSince = (before, sheets) => {
  const now = columnsOf(sheets);
  return sheets.flatMap((s) => s.columns.filter(({ index }) => before?.[s.sheetId] && before[s.sheetId][index] !== now[s.sheetId][index]).map(({ index, heading }) => ({ sheetId: s.sheetId, index, heading })));
};

const assertOpen = (batch) => {
  if (batch.status !== 'draft') throw notADraft();
  if (batch.sheets.some((s) => s.cleared)) throw expired();
};

const first = (list) => list.slice(0, MAX_LISTED);
/** What the check said that still matters once the lists are in, for the import's own page: the first 200 of each. */
const toRemember = ({ leftOut, problems, problemCounts }) => {
  const comesIn = problems.filter((p) => p.rowComesIn);
  return {
    leftOut: { rows: leftOut, problems: first(problems.filter((p) => !p.rowComesIn)) },
    makeSure: first(comesIn.filter((p) => LOOK_AT.has(p.code))), withoutValue: first(comesIn.filter((p) => !LOOK_AT.has(p.code))), problemCounts,
  };
};

/** POST /batches/:id/check. Changes nothing but the note of what was checked. */
async function checkBatch(school, batchId) {
  const batch = await loadBatch(school, batchId);
  assertOpen(batch);
  const plan = await planBatch(batch, db);
  const checkToken = tokenOf(batch.sheets, plan);
  await db.query("UPDATE import_batches SET checked_as = $2, checked_columns = $3, checked_at = NOW() WHERE batch_id = $1 AND status = 'draft'", [batchId, checkToken, JSON.stringify(columnsOf(batch.sheets))]);
  return {
    counts: plan.counts, problems: first(plan.problems), problemCounts: plan.problemCounts, ready: plan.ready,
    newStudents: first(plan.newStudents), newStudentsTotal: plan.newStudents.length, newStaff: first(plan.newStaff), newStaffTotal: plan.newStaff.length,
    newParents: first(plan.newParents), newParentsTotal: plan.newParents.length,
    admins: first(plan.admins), adminsTotal: plan.admins.length, classPlan: first(plan.classPlan), classPlanTotal: plan.classPlan.length,
    enrolSummary: plan.enrolSummary, checkToken,
    changedColumns: changedSince(batch.checkedColumns, batch.sheets),
  };
}

module.exports = { planBatch, tokenOf, toRemember, assertOpen, checkBatch };
