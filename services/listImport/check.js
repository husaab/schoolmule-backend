// services/listImport/check.js
//
// What bringing in a batch would do, before anything is done: the plan
// (plan.js) made against what the school has now. The answer carries a token of
// everything it said. apply.js makes the same plan again inside its transaction
// and goes ahead only for the same token: what the admin saw is what happens.

const crypto = require('crypto');
const db = require('../../config/database');
const { loadCandidates } = require('../import/studentImportTarget');
const { selectCurrentTerm, inCurrentTerm } = require('../../queries/termScope');
const { TEACHING_STAFF } = require('../../queries/teachingStaff');
const { addressHolders } = require('../account/addressTaken');
const { checkStudentEmails } = require('../classroom/emailProblems');
const { loadBatch, notADraft, expired } = require('./batches');
const { planImport, staffEmails } = require('./plan');

const MAX_PROBLEMS = 200;
const MAX_FILLS = 200;

const selectTeachers = `SELECT user_id AS id, first_name AS first, last_name AS last, email FROM users
  WHERE school::text = $1 AND ${TEACHING_STAFF('users')} AND is_archived = FALSE`;
// Older classes carry only their term's name, which every year has: those of this year. $1 school, $2 term_id, $3 its name, $4 school_year_id
const selectTermClasses = `SELECT c.class_id, c.subject, c.grade::text AS grade, c.teacher_id FROM classes c
  WHERE c.school::text = $1 AND ${inCurrentTerm('c', '$2', '$3')} AND (c.term_id IS NOT NULL OR c.school_year_id = $4) ORDER BY c.class_id`;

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

/** The addresses this plan would fill in that the student form would refuse: address -> its own words. */
async function refusedAddresses(school, plan, client) {
  const items = plan.students.already.filter((r) => r.fill.studentEmail).map((r) => ({ studentId: r.studentId, email: r.fill.studentEmail }));
  const checked = await checkStudentEmails({ school, domains: [], items }, client);
  return new Map([...checked].flatMap(([i, { problems }]) => { const problem = problems.find((p) => p.blocking); return problem ? [[items[i].email, problem.message]] : []; }));
}

/** A draft's plan, against its own school and school year, whatever year the caller has selected. */
async function planBatch(batch, client) {
  const { school, schoolYearId, sheets } = batch;
  const emails = staffEmails(sheets);
  const students = (await loadCandidates(client, { school, schoolYearId })).map((s) => ({ ...s, date_of_birth: isoDay(s.date_of_birth) }));
  const { rows: people } = await client.query(selectTeachers, [school]);
  const { rows: [term = null] } = await client.query(selectCurrentTerm, [school, schoolYearId]);
  const { rows: classes } = term ? await client.query(selectTermClasses, [school, term.term_id, term.name, schoolYearId]) : { rows: [] };
  const held = emails.length ? await addressHolders(emails, client) : new Map();
  const holders = new Map([...held].map(([email, holder]) => [email, holderFor(school)(holder)]));

  const make = (blockedEmails) => planImport({ sheets, students, people, classes, holders, blockedEmails, term });
  const first = make(new Map());
  const blocked = await refusedAddresses(school, first, client);
  return { ...(blocked.size ? make(blocked) : first), term };
}

const sorted = (map) => Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : 1));
/** Everything the admin decided and everything they were told, as one short text. */
const tokenOf = (sheets, plan) => crypto.createHash('sha256').update(JSON.stringify([
  sheets.map((s) => [s.sheetId, s.kind, s.headerRow, sorted(s.mapping), sorted(s.valueMaps).map(([name, map]) => [name, sorted(map)]), s.nameOrder]),
  plan.counts, plan.problems, plan.admins, plan.fills, plan.enrolSummary, plan.term?.term_id ?? null,
])).digest('hex');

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
  await db.query("UPDATE import_batches SET checked_as = $2, checked_at = NOW() WHERE batch_id = $1 AND status = 'draft'", [batchId, checkToken]);
  return {
    counts: plan.counts, problems: plan.problems.slice(0, MAX_PROBLEMS), ready: plan.ready, admins: plan.admins,
    fills: plan.fills.slice(0, MAX_FILLS), fillsTotal: plan.fills.length, enrolSummary: plan.enrolSummary, checkToken,
  };
}

module.exports = { MAX_PROBLEMS, MAX_FILLS, planBatch, tokenOf, assertOpen, checkBatch };
