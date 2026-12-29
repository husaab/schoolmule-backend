// services/listImport/check.js
//
// What bringing in a batch would do, before anything is done: the plan
// (plan.js) made against what the school has now. apply.js makes the same plan
// again inside its transaction, and only for what was checked: the batch keeps
// a digest of everything the admin decided, and any change to a sheet clears it.

const crypto = require('crypto');
const db = require('../../config/database');
const { loadCandidates } = require('../import/studentImportTarget');
const { selectCurrentTerm } = require('../../queries/termScope');
const { TEACHING_STAFF } = require('../../queries/teachingStaff');
const { addressHolders } = require('../account/addressTaken');
const { loadBatch, notADraft, expired } = require('./batches');
const { planImport, staffEmails } = require('./plan');

const MAX_PROBLEMS = 200;

const selectTeachers = `SELECT user_id AS id, first_name AS first, last_name AS last, email FROM users
  WHERE school::text = $1 AND ${TEACHING_STAFF('users')} AND is_archived = FALSE`;
const selectTermClasses = 'SELECT class_id, subject, grade::text AS grade, teacher_id FROM classes WHERE school::text = $1 AND term_id = $2';

const two = (n) => String(n).padStart(2, '0');
/** A DATE as pg hands it over (that day, local midnight) -> 'YYYY-MM-DD' */
const isoDay = (day) => (day instanceof Date ? `${day.getFullYear()}-${two(day.getMonth() + 1)}-${two(day.getDate())}` : day);

/** A draft's plan, against its own school and school year, whatever year the caller has selected. */
async function planBatch(batch, client) {
  const { school, schoolYearId, sheets } = batch;
  const emails = staffEmails(sheets);
  const students = await loadCandidates(client, { school, schoolYearId });
  const { rows: people } = await client.query(selectTeachers, [school]);
  const { rows: [term = null] } = await client.query(selectCurrentTerm, [school, schoolYearId]);
  const { rows: classes } = term ? await client.query(selectTermClasses, [school, term.term_id]) : { rows: [] };
  const held = emails.length ? await addressHolders(emails, client) : new Map();
  const holders = new Map([...held].map(([email, h]) => [email, h.owner ? { owner: true } : { userId: h.accounts.find((a) => a.school === school)?.userId }]));
  return { ...planImport({ sheets, students: students.map((s) => ({ ...s, date_of_birth: isoDay(s.date_of_birth) })), people, classes, holders, term }), term };
}

const sorted = (map) => Object.entries(map || {}).sort(([a], [b]) => (a < b ? -1 : 1));
/** A digest of everything the admin decides about a batch. */
const digestOf = (sheets) => crypto.createHash('sha256').update(JSON.stringify(sheets.map((s) => [
  s.sheetId, s.kind, s.headerRow, sorted(s.mapping), sorted(s.valueMaps).map(([name, map]) => [name, sorted(map)]),
]))).digest('hex');

const assertOpen = (batch) => {
  if (batch.status !== 'draft') throw notADraft();
  if (batch.sheets.some((s) => !s.rows)) throw expired();
};

/** POST /batches/:id/check. Changes nothing but the note of what was checked. */
async function checkBatch(school, batchId) {
  const batch = await loadBatch(school, batchId);
  assertOpen(batch);
  const { counts, problems, ready, admins } = await planBatch(batch, db);
  // If a sheet changes while we look, the digest is of what we saw, and apply will say so.
  await db.query("UPDATE import_batches SET checked_as = $2, checked_at = NOW() WHERE batch_id = $1 AND status = 'draft'", [batchId, digestOf(batch.sheets)]);
  return { counts, problems: problems.slice(0, MAX_PROBLEMS), ready, admins };
}

module.exports = { MAX_PROBLEMS, planBatch, digestOf, assertOpen, checkBatch };
