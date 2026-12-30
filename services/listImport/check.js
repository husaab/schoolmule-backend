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
const { loadBatch, notADraft, expired } = require('./batches');
const { planImport, staffEmails } = require('./plan');
const { FIELDS } = require('./fields');
const { nameColumn } = require('./mapper');

const MAX_PROBLEMS = 200;
const MAX_CLASSES = 200;

// Archived students as well: nobody else may be given their OEN. $1 school, $2 school_year_id
const selectStudents = `SELECT student_id, name, grade::text AS grade, oen, date_of_birth, student_email, mother_email, father_email, is_archived IS TRUE AS archived
  FROM students WHERE school::text = $1 AND school_year_id = $2 ORDER BY student_id`;
// Everyone with a staff account: "Ms. Khan" may be any of them, also one who doesn't teach or has left (people.js). $1 school
const selectStaff = `SELECT user_id AS id, first_name AS first, last_name AS last, email, ${TEACHING_STAFF('users')} AS teaches, is_archived IS TRUE AS archived, is_verified_school IS NOT TRUE AS waiting
  FROM users WHERE school::text = $1 AND ${STAFF_ACCOUNT('users')} ORDER BY user_id`;
// Not the archived ones, which nobody joins any more. Older classes carry only their term's name, which every year has: those of this year. $1 school, $2 term_id, $3 its name, $4 school_year_id
const selectTermClasses = `SELECT c.class_id, c.subject, c.grade::text AS grade, c.teacher_id FROM classes c
  WHERE c.school::text = $1 AND ${inCurrentTerm('c', '$2', '$3')} AND (c.term_id IS NOT NULL OR c.school_year_id = $4) AND c.archived_at IS NULL ORDER BY c.class_id`;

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
  const { rows: classes } = term ? await client.query(selectTermClasses, [school, term.term_id, term.name, schoolYearId]) : { rows: [] };
  const held = emails.length ? await addressHolders(emails, client) : new Map();
  const holders = new Map([...held].map(([email, holder]) => [email, holderFor(school)(holder)]));

  return { ...planImport({ sheets, students: students.map((s) => ({ ...s, date_of_birth: isoDay(s.date_of_birth) })), people, classes, holders, term }), term };
}

const sorted = (map) => Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : 1));
/** Everything the admin decided and everything they were told, as one short text. */
const tokenOf = (sheets, plan) => crypto.createHash('sha256').update(JSON.stringify([
  sheets.map((s) => [s.sheetId, s.kind, s.headerRow, sorted(s.mapping), sorted(s.valueMaps).map(([name, map]) => [name, sorted(map)]), s.nameOrder]),
  plan.counts, plan.problems, plan.admins, plan.classPlan, plan.enrolSummary, plan.term?.term_id ?? null,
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
  if (batch.sheets.some((s) => !s.rows)) throw expired();
};

/** POST /batches/:id/check. Changes nothing but the note of what was checked. */
async function checkBatch(school, batchId) {
  const batch = await loadBatch(school, batchId);
  assertOpen(batch);
  const plan = await planBatch(batch, db);
  const checkToken = tokenOf(batch.sheets, plan);
  await db.query("UPDATE import_batches SET checked_as = $2, checked_columns = $3, checked_at = NOW() WHERE batch_id = $1 AND status = 'draft'", [batchId, checkToken, JSON.stringify(columnsOf(batch.sheets))]);
  return {
    counts: plan.counts, problems: plan.problems.slice(0, MAX_PROBLEMS), problemCounts: plan.problemCounts, ready: plan.ready, admins: plan.admins,
    classPlan: plan.classPlan.slice(0, MAX_CLASSES), classPlanTotal: plan.classPlan.length, enrolSummary: plan.enrolSummary, checkToken,
    changedColumns: changedSince(batch.checkedColumns, batch.sheets),
  };
}

module.exports = { MAX_PROBLEMS, planBatch, tokenOf, assertOpen, checkBatch };
