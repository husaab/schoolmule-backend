// services/secondary/record.js
//
// A student's high school record: every course taken, here and elsewhere, the
// hours and literacy beside them, and how far that is toward the diploma. One
// record follows the student through the years; the database finds or makes it
// (secondary_record_of in high_school_04_record.sql).

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { readCalendarDate } = require('../../utils/calendarDate');
const { isSecondary } = require('../../utils/gradeRank');
const { periodsOf } = require('./creditAuthority');
const { SecondaryError, settingsOf } = require('./settings');
const { SUBJECT_AREAS, cleanCode, describe: readCode } = require('./ministry');
const { progress, slotsFor, slotsTaking, substitutionProblem, METHODS, MAX_SUBSTITUTIONS } = require('./diploma');
const { NOTES, showsEveryTry } = require('./transcript');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const bad = (message, code = 'BAD_INPUT') => new SecondaryError(400, code, message);
const gone = (message) => new SecondaryError(404, 'NOT_FOUND', message);
const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;
const number = (v) => (v === null || v === undefined ? null : Number(v));
function day(raw, message) {
  if (raw === null || raw === undefined || raw === '') return null;
  const read = readCalendarDate(raw);
  if (!read.ok) throw bad(message, 'BAD_DATE');
  return read.value;
}

/** The record of one of the school's students. Made the first time, for a student in Grade 9 or above. */
async function recordOf(client, school, studentId) {
  const { rows: [s] } = UUID_RE.test(String(studentId))
    ? await client.query('SELECT s.student_id, s.name, s.grade::text AS grade, r.record_id FROM students s LEFT JOIN secondary_record_students r ON r.student_id = s.student_id WHERE s.student_id = $1 AND s.school = $2', [studentId, school])
    : { rows: [] };
  if (!s) throw gone("That student isn't in your school.");
  if (!s.record_id) {
    if (!isSecondary(s.grade) || !(await settingsOf(school, client)).enabled) throw new SecondaryError(404, 'NO_RECORD', `${s.name} has no high school record. It starts in Grade 9.`);
    ({ rows: [{ record_id: s.record_id }] } = await client.query('SELECT secondary_record_of($1) AS record_id', [studentId]));
  }
  return { recordId: s.record_id, name: s.name, grade: s.grade };
}

const toAttempt = (a) => ({
  attemptId: a.attempt_id, source: a.source, classId: a.class_id, code: a.code, title: a.title, grade: a.grade, courseType: a.course_type,
  subjectArea: a.subject_area, isMinistry: a.is_ministry, creditValue: number(a.credit_value), creditEarned: number(a.credit_earned), online: a.online, span: a.span,
  status: a.status, startedOn: a.started_on, endedOn: a.ended_on, completedOn: a.completed_on, mark: a.mark, compulsoryCredits: number(a.compulsory_credits),
  countsAs: a.counts_as, substitution: a.substitution, transcriptNotes: [...(a.transcript_notes ?? '')], otherSchool: a.other_school, reason: a.reason, locked: Boolean(a.locked_at),
  corrections: a.corrections ?? 0, markCorrected: Boolean(a.mark_corrected),
});
const ATTEMPTS = `
  SELECT a.attempt_id, a.source, a.class_id, a.code, a.title, a.grade, a.course_type, a.subject_area, a.is_ministry, a.credit_value, a.credit_earned, a.online, a.span, a.status,
         a.started_on::text, a.ended_on::text, a.completed_on::text, a.mark, a.compulsory_credits, a.counts_as, a.substitution, a.transcript_notes, a.other_school, a.reason, a.locked_at, a.record_id,
         (SELECT COUNT(*)::int FROM secondary_revisions v WHERE v.attempt_id = a.attempt_id AND v.entity = 'attempt') AS corrections,
         EXISTS (SELECT 1 FROM secondary_revisions v WHERE v.attempt_id = a.attempt_id AND v.entity = 'attempt' AND v.after ? 'mark') AS mark_corrected
    FROM course_attempts a`;

async function readRecord(client, school, studentId) {
  const { recordId, name, grade } = await recordOf(client, school, studentId);
  const { rows: [r] } = await client.query(
    `SELECT legal_last_name, legal_first_names, grade9_year, entered_on::text, left_on::text, community_hours_required, diploma_on::text, certificate_on::text, notes
       FROM secondary_records WHERE record_id = $1`, [recordId]);
  const { rows: attemptRows } = await client.query(`${ATTEMPTS} WHERE a.record_id = $1 ORDER BY COALESCE(a.completed_on, a.ended_on, a.started_on), a.code`, [recordId]);
  const { rows: hours } = await client.query('SELECT entry_id, done_on::text, hours::float AS hours, activity, organization FROM community_hours WHERE record_id = $1 ORDER BY done_on DESC, created_at DESC', [recordId]);
  const { rows: requirementRows } = await client.query('SELECT requirement, how, met_on::text, mark, note FROM secondary_requirements WHERE record_id = $1', [recordId]);
  // `fits`: the requirements each course meets without a substitution.
  const attempts = attemptRows.map(toAttempt).map((a) => ({ ...a, fits: slotsTaking(r.grade9_year, a) }));
  const grantsCredits = attempts.some((a) => a.creditEarned > 0) || (await periodsOf(school, client)).length > 0;
  const requirements = Object.fromEntries(requirementRows.map((q) => [q.requirement, { how: q.how, metOn: q.met_on, mark: q.mark, note: q.note }]));
  return {
    studentId, name, grade,
    // False for a school that never could grant Ontario credits: there is no diploma to count toward.
    grantsCredits,
    record: {
      legalLastName: r.legal_last_name, legalFirstNames: r.legal_first_names, grade9Year: r.grade9_year, enteredOn: r.entered_on, leftOn: r.left_on,
      hoursRequired: r.community_hours_required, diplomaOn: r.diploma_on, certificateOn: r.certificate_on, notes: r.notes,
    },
    attempts, requirements,
    hours: hours.map((h) => ({ entryId: h.entry_id, doneOn: h.done_on, hours: h.hours, activity: h.activity, organization: h.organization })),
    progress: progress({ grade9Year: r.grade9_year, attempts, hours: hours.reduce((n, h) => n + h.hours, 0), hoursNeeded: r.community_hours_required, requirements }),
    // Left a class, and the office hasn't said what that was.
    undecided: attempts.filter((a) => a.status === 'left').map((a) => a.attemptId),
    options: { slots: slotsFor(r.grade9_year), methods: METHODS, notes: NOTES },
  };
}
const getRecord = (school, studentId) => inTransaction((client) => readRecord(client, school, studentId));

/** Runs a change to one student's record and answers the whole record after it. */
const change = (school, studentId, fn) => inTransaction(async (client) => {
  const { recordId } = await recordOf(client, school, studentId);
  await client.query('SELECT 1 FROM secondary_records WHERE record_id = $1 FOR UPDATE', [recordId]);
  const about = await fn(client, recordId);
  return { about, record: await readRecord(client, school, studentId) };
});

const FIELDS = {
  legalLastName: ['legal_last_name', (v) => text(v, 80)], legalFirstNames: ['legal_first_names', (v) => text(v, 120)], notes: ['notes', (v) => text(v, 1000)],
  enteredOn: ['entered_on', (v) => day(v, 'Enter the day the student started here.')], leftOn: ['left_on', (v) => day(v, 'Enter the day the student left.')],
  diplomaOn: ['diploma_on', (v) => day(v, 'Enter the day the diploma was granted.')], certificateOn: ['certificate_on', (v) => day(v, 'Enter the day the certificate was granted.')],
  grade9Year: ['grade9_year', (v) => { const y = Number(v); if (!Number.isInteger(y) || y < 1999 || y > 2200) throw bad('Enter the year the student started Grade 9.'); return y; }],
  hoursRequired: ['community_hours_required', (v) => { const h = Number(v); if (!Number.isInteger(h) || h < 0 || h > 40) throw bad('Required hours are a whole number from 0 to 40.'); return h; }],
};
const updateRecord = (school, studentId, body) => change(school, studentId, async (client, recordId) => {
  const given = Object.keys(FIELDS).filter((k) => body[k] !== undefined);
  if (!given.length) throw bad('Nothing to save.');
  const values = given.map((k) => FIELDS[k][1](body[k]));
  await client.query(`UPDATE secondary_records SET ${given.map((k, i) => `${FIELDS[k][0]} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE record_id = $1`, [recordId, ...values]);
  return given;
});

async function attemptIn(client, recordId, attemptId) {
  const { rows: [a] } = UUID_RE.test(String(attemptId)) ? await client.query(`${ATTEMPTS} WHERE a.record_id = $1 AND a.attempt_id = $2`, [recordId, attemptId]) : { rows: [] };
  if (!a) throw gone("That course isn't on this record any more.");
  return toAttempt(a);
}

/**
 * What it was when a student left a class: a withdrawal, which a Grade 11 or 12
 * transcript shows with the mark on that day, or nothing to record.
 */
const decideLeaving = (school, studentId, attemptId, body, userId) => change(school, studentId, async (client, recordId) => {
  const a = await attemptIn(client, recordId, attemptId);
  if (a.locked || !['left', 'withdrawn', 'void'].includes(a.status)) throw new SecondaryError(409, 'NOT_LEFT', `The student hasn't left ${a.code ?? a.title}.`);
  const { as } = body;
  if (as !== 'withdrawn' && as !== 'void') throw bad('Choose a withdrawal, or nothing to record.');
  const mark = as === 'withdrawn' ? body.mark : null;
  if (as === 'withdrawn') {
    if (a.grade !== '11' && a.grade !== '12') throw bad('Only a withdrawal from a Grade 11 or 12 course goes on a transcript.');
    if (!Number.isInteger(mark) || mark < 0 || mark > 100) throw bad('Enter the mark the student had that day, 0 to 100.');
  }
  await client.query('UPDATE course_attempts SET status = $2, mark = $3, reason = $4, decided_by = $5, decided_at = NOW(), updated_at = NOW() WHERE attempt_id = $1', [attemptId, as, mark, text(body.reason, 300), userId]);
  return a;
});

/** The requirement the office counts a course toward; null gives it back to SchoolMule to work out. */
const setCountsAs = (school, studentId, attemptId, body, userId) => change(school, studentId, async (client, recordId) => {
  const a = await attemptIn(client, recordId, attemptId);
  const { rows: [r] } = await client.query('SELECT grade9_year FROM secondary_records WHERE record_id = $1', [recordId]);
  const countsAs = body.countsAs || null;
  const substitution = Boolean(countsAs) && body.substitution === true;
  if (countsAs && !slotsFor(r.grade9_year).some((s) => s.id === countsAs)) throw bad('Choose a requirement from the list.');
  if (countsAs && !(a.creditEarned > 0)) throw new SecondaryError(409, 'NO_CREDIT', "This course hasn't earned a credit.");
  if (countsAs && !substitution && !slotsTaking(r.grade9_year, a).includes(countsAs)) throw new SecondaryError(409, 'DOES_NOT_FIT', `${a.code ?? a.title} doesn't meet that requirement by itself. Count it there as a substitution, if the principal allows one.`);
  if (substitution) {
    const problem = substitutionProblem(a);
    if (problem) throw new SecondaryError(409, 'NO_SUBSTITUTION', problem);
    const { rows: [{ n }] } = await client.query('SELECT COUNT(*)::int AS n FROM course_attempts WHERE record_id = $1 AND substitution AND attempt_id <> $2', [recordId, attemptId]);
    if (n >= MAX_SUBSTITUTIONS) throw new SecondaryError(409, 'TOO_MANY_SUBSTITUTIONS', `A student can have at most ${MAX_SUBSTITUTIONS} substitutions.`);
  }
  // The mark is locked; which requirement it meets is the principal's to decide, and is kept like any change to it.
  await client.query("SELECT set_config('schoolmule.change_reason', $1, TRUE), set_config('schoolmule.change_by', $2, TRUE)", [text(body.reason, 300) ?? 'Changed the requirement it counts toward', userId]);
  await client.query('UPDATE course_attempts SET counts_as = $2, substitution = $3, decided_by = $4, decided_at = NOW(), updated_at = NOW() WHERE attempt_id = $1', [attemptId, countsAs, substitution, userId]);
  return a;
});

/** Letters the office adds beside a course on the transcript. */
const setTranscriptNotes = (school, studentId, attemptId, body, userId) => change(school, studentId, async (client, recordId) => {
  const a = await attemptIn(client, recordId, attemptId);
  const letters = Array.isArray(body.notes) ? Object.keys(NOTES).filter((n) => body.notes.includes(n)) : null;
  if (!letters || letters.length !== new Set(body.notes).size) throw bad('Choose notes from the list.');
  if (letters.includes('S') && !showsEveryTry(a)) throw bad('Only a Grade 11 or 12 course can be marked for extraordinary circumstances.');
  await client.query("SELECT set_config('schoolmule.change_reason', $1, TRUE), set_config('schoolmule.change_by', $2, TRUE)", [text(body.reason, 300) ?? 'Changed the notes on the transcript', userId]);
  await client.query('UPDATE course_attempts SET transcript_notes = $2, updated_at = NOW() WHERE attempt_id = $1', [attemptId, letters.join('') || null]);
  return a;
});

/** A credit from before: one course from another Ontario school, or credits granted as equivalent. */
function readPrior(body) {
  const completedOn = day(body.completedOn, 'Enter when it was completed or granted.');
  if (!completedOn) throw bad('Enter when it was completed or granted.', 'BAD_DATE');
  const otherSchool = text(body.otherSchool, 120);
  if (body.source === 'equivalent') {
    const credits = Number(body.credits);
    const compulsory = Number(body.compulsoryCredits ?? 0);
    if (!(credits > 0 && credits <= 30 && Number.isInteger(credits * 2))) throw bad('Equivalent credits are from half a credit to 30, in halves.');
    if (!(compulsory >= 0 && compulsory <= credits && Number.isInteger(compulsory * 2))) throw bad('The compulsory credits are part of the credits granted, in halves.');
    return { source: 'equivalent', code: null, title: text(body.title, 120) ?? 'Equivalent credits', is_ministry: false, credit_value: credits, credit_earned: credits, compulsory_credits: compulsory, mark: null, status: 'completed', completed_on: completedOn, other_school: otherSchool, online: false };
  }
  if (body.source !== 'transfer') throw bad('Choose a course from another school, or equivalent credits.');
  const c = readCode(cleanCode(body.code));
  if (!c) throw bad('Enter the five-character Ministry course code, such as ENG2D.');
  const grade = String(c.grade ?? body.grade ?? '');
  if (!isSecondary(grade)) throw bad('Choose the grade of the course, 9 to 12.');
  const title = text(body.title, 120) ?? c.title;
  if (!title) throw bad('Give the course a name.');
  const { mark } = body;
  if (!Number.isInteger(mark) || mark < 0 || mark > 100) throw bad('A mark is a whole number from 0 to 100.');
  const credit = Number(body.credits ?? c.creditValue);
  if (!(credit > 0 && credit <= 4 && Number.isInteger(credit * 2))) throw bad('A course is worth half a credit up to 4, in halves.');
  const passed = mark >= 50;
  return {
    source: 'transfer', code: c.code, title, grade, course_type: c.courseType, subject_area: Object.hasOwn(SUBJECT_AREAS, c.subjectArea) ? c.subjectArea : 'other', is_ministry: true,
    credit_value: credit, credit_earned: passed ? credit : 0, compulsory_credits: null, mark, status: passed ? 'completed' : 'failed', completed_on: completedOn, other_school: otherSchool, online: body.online === true,
  };
}
const addPrior = (school, studentId, body, userId) => change(school, studentId, async (client, recordId) => {
  const row = { school, record_id: recordId, created_by: userId, ...readPrior(body) };
  const columns = Object.keys(row);
  await client.query(`INSERT INTO course_attempts (${columns.join(', ')}) VALUES (${columns.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
  return row;
});
const priorIn = async (client, recordId, attemptId) => {
  const a = await attemptIn(client, recordId, attemptId);
  if (a.source === 'class') throw new SecondaryError(409, 'TAKEN_HERE', 'This course was taken here. Its mark is corrected on the class’s marks page.');
  return a;
};
const updatePrior = (school, studentId, attemptId, body) => change(school, studentId, async (client, recordId) => {
  const a = await priorIn(client, recordId, attemptId);
  const row = readPrior({ source: a.source, code: a.code, title: a.title, grade: a.grade, mark: a.mark, credits: a.creditValue, compulsoryCredits: a.compulsoryCredits, completedOn: a.completedOn, otherSchool: a.otherSchool, online: a.online, ...body, ...(body.source && body.source !== a.source ? { source: a.source } : {}) });
  const columns = Object.keys(row);
  await client.query(`UPDATE course_attempts SET ${columns.map((c, i) => `${c} = $${i + 2}`).join(', ')}, updated_at = NOW() WHERE attempt_id = $1`, [attemptId, ...Object.values(row)]);
  return a;
});
const deletePrior = (school, studentId, attemptId) => change(school, studentId, async (client, recordId) => {
  const a = await priorIn(client, recordId, attemptId);
  await client.query('DELETE FROM course_attempts WHERE attempt_id = $1', [attemptId]);
  return a;
});

function readHours(body) {
  const doneOn = day(body.doneOn, 'Enter the day it was done.');
  if (!doneOn) throw bad('Enter the day it was done.', 'BAD_DATE');
  const hours = Number(body.hours);
  if (!(hours > 0 && hours <= 500)) throw bad('Enter how many hours, such as 2.5.');
  const activity = text(body.activity, 200);
  if (!activity) throw bad('Say what the student did.');
  return [doneOn, Math.round(hours * 100) / 100, activity, text(body.organization, 120)];
}
const addHours = (school, studentId, body, userId) => change(school, studentId, (client, recordId) => client.query(
  'INSERT INTO community_hours (record_id, done_on, hours, activity, organization, created_by) VALUES ($1, $2, $3, $4, $5, $6)', [recordId, ...readHours(body), userId]));
const hoursGone = ({ rowCount }) => { if (!rowCount) throw gone('Those hours aren’t there any more.'); };
const id = (raw) => { if (!UUID_RE.test(String(raw))) throw gone('Those hours aren’t there any more.'); return raw; };
const updateHours = (school, studentId, entryId, body) => change(school, studentId, async (client, recordId) => hoursGone(await client.query(
  'UPDATE community_hours SET done_on = $3, hours = $4, activity = $5, organization = $6, updated_at = NOW() WHERE record_id = $1 AND entry_id = $2', [recordId, id(entryId), ...readHours(body)])));
const deleteHours = (school, studentId, entryId) => change(school, studentId, async (client, recordId) => hoursGone(await client.query(
  'DELETE FROM community_hours WHERE record_id = $1 AND entry_id = $2', [recordId, id(entryId)])));

const FINANCIAL_PASS = 70;
/** Literacy, financial literacy or online learning: how it was met, or `how: null` to take it back. */
const setRequirement = (school, studentId, requirement, body, userId) => change(school, studentId, async (client, recordId) => {
  if (!Object.hasOwn(METHODS, requirement)) throw gone("That isn't a diploma requirement.");
  if (!body.how) return client.query('DELETE FROM secondary_requirements WHERE record_id = $1 AND requirement = $2', [recordId, requirement]);
  if (!Object.hasOwn(METHODS[requirement], body.how)) throw bad('Choose how it was met.');
  const mark = body.mark === null || body.mark === undefined || body.mark === '' ? null : Number(body.mark);
  if (mark !== null && !(Number.isInteger(mark) && mark >= 0 && mark <= 100)) throw bad('A mark is a whole number from 0 to 100.');
  if (body.how === 'modules' && mark !== null && mark < FINANCIAL_PASS) throw bad(`The financial literacy modules are passed at ${FINANCIAL_PASS}%.`);
  return client.query(
    `INSERT INTO secondary_requirements (record_id, requirement, how, met_on, mark, note, updated_by) VALUES ($1, $2, $3, $4, $5, $6, $7)
     ON CONFLICT (record_id, requirement) DO UPDATE SET how = EXCLUDED.how, met_on = EXCLUDED.met_on, mark = EXCLUDED.mark, note = EXCLUDED.note, updated_by = EXCLUDED.updated_by, updated_at = NOW()`,
    [recordId, requirement, body.how, day(body.metOn, 'Enter the day it was met.'), mark, text(body.note, 300), userId]);
});

/** What was changed on one locked course, newest first: its mark, or what it counts as. */
async function corrections(school, attemptId) {
  if (!UUID_RE.test(String(attemptId))) throw gone("That course isn't on this record any more.");
  const { rows } = await db.query(
    `SELECT v.before, v.after, v.reason, v.changed_at, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS changed_by
       FROM secondary_revisions v JOIN course_attempts a ON a.attempt_id = v.attempt_id LEFT JOIN users u ON u.user_id = v.changed_by
      WHERE v.attempt_id = $1 AND a.school = $2 AND v.entity = 'attempt' ORDER BY v.revision_id DESC`, [attemptId, school]);
  return rows.map((r) => ({ before: r.before, after: r.after, reason: r.reason, changedAt: r.changed_at, changedBy: r.changed_by || null }));
}

module.exports = { recordOf, readRecord, getRecord, setTranscriptNotes, updateRecord, decideLeaving, setCountsAs, addPrior, updatePrior, deletePrior, addHours, updateHours, deleteHours, setRequirement, corrections };
