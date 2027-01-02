// services/secondary/transcripts.js
//
// Showing, issuing and printing a student's transcript. What it says is worked
// out in transcript.js. Issuing keeps a copy that never changes
// (transcript_issues), and printing it again prints that copy, so the school
// always has exactly what it gave out.

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { createPDFBuffer } = require('../../utils/pdfGenerator');
const { renderTranscript } = require('../../templates/transcriptTemplate');
const { loadSchool } = require('../reportEngine/data/common');
const authority = require('./creditAuthority');
const { SecondaryError, settingsOf } = require('./settings');
const { readRecord, recordOf } = require('./record');
const { lookalikes } = require('./sameStudent');
const { contentsOf, problemsOf, stampOf } = require('./transcript');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max) || null;
const CANT_ISSUE = 'Your school can’t grant Ontario credits at the moment, so it can’t issue transcripts. You can still print an unofficial copy.';

/** The education number and birth date, from the newest of the student's years that has them. */
async function studentOf(client, recordId) {
  const { rows: [s] } = await client.query(
    `SELECT (array_agg(s.oen ORDER BY y.start_date DESC NULLS LAST) FILTER (WHERE btrim(s.oen) <> ''))[1] AS oen,
            (array_agg(s.date_of_birth::text ORDER BY y.start_date DESC NULLS LAST) FILTER (WHERE s.date_of_birth IS NOT NULL))[1] AS birth_date
       FROM secondary_record_students r JOIN students_all s ON s.student_id = r.student_id LEFT JOIN school_years y ON y.school_year_id = s.school_year_id
      WHERE r.record_id = $1`, [recordId]);
  return { oen: (s.oen ?? '').replace(/\D/g, ''), birthDate: s.birth_date };
}
async function schoolOf(client, school) {
  const [settings, { info }] = [await settingsOf(school, client), await loadSchool(client, school)];
  return { name: info.name, number: settings.ministrySchoolNumber ?? '', boardName: settings.boardName ?? info.board, boardNumber: settings.boardNumber ?? '', principal: info.principal };
}

/** Courses that are over but whose final marks aren't locked: they can't be on it yet. */
async function waitingFor(client, recordId) {
  const { rows } = await client.query(
    `SELECT DISTINCT COALESCE(a.code, a.title) AS code
       FROM course_attempts a JOIN classes c ON c.class_id = a.class_id
       JOIN reporting_periods p ON p.school_year_id = c.school_year_id
        AND CASE WHEN c.course_span = 'full_year' THEN p.full_year_role = 'final' ELSE p.term_id = c.term_id AND p.semester_role = 'final' END
      WHERE a.record_id = $1 AND a.status = 'enrolled' AND a.is_ministry AND p.ends_on < $2 ORDER BY 1`, [recordId, authority.today()]);
  return rows.map((r) => r.code);
}

/** Refuses a school that never had the right to grant credits. */
async function assertHadCredits(client, school) {
  if (!(await authority.periodsOf(school, client)).length) await authority.assertCanGrant(school, { client });
}

async function read(client, school, studentId) {
  await assertHadCredits(client, school);
  const record = await readRecord(client, school, studentId);
  const { recordId } = await recordOf(client, school, studentId);
  const contents = contentsOf({ record, student: await studentOf(client, recordId), school: await schoolOf(client, school) });
  return { recordId, name: record.name, contents, stamp: stampOf(contents), problems: problemsOf({ contents, record, others: await lookalikes(client, school, recordId) }) };
}

const ISSUES = `
  SELECT i.issue_id, i.issued_to, i.reason, i.contents, i.issued_at, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS issued_by
    FROM transcript_issues i LEFT JOIN users u ON u.user_id = i.issued_by`;
/** `current`: it still says what the record says today. */
const toIssue = (stamp) => (i) => ({ issueId: i.issue_id, issuedTo: i.issued_to, reason: i.reason, issuedOn: i.contents.issuedOn, issuedBy: i.issued_by || null, current: stampOf(i.contents) === stamp });

/** The transcript as it would be issued now, what stands in the way, and every one issued so far. */
const getTranscript = (school, studentId) => inTransaction(async (client) => {
  const { recordId, contents, stamp, problems } = await read(client, school, studentId);
  const { rows } = await client.query(`${ISSUES} WHERE i.record_id = $1 ORDER BY i.issued_at DESC`, [recordId]);
  const mayIssue = await authority.canGrant(school, { client });
  return { mayIssue, why: mayIssue ? null : CANT_ISSUE, contents, stamp, problems, waiting: await waitingFor(client, recordId), issues: rows.map(toIssue(stamp)) };
});

/** Keeps a copy for good and answers it. `body.stamp` is what the person had on screen: if the record changed since, they look again. */
const issue = (school, studentId, body, userId) => inTransaction(async (client) => {
  await authority.assertCanGrant(school, { client });
  const issuedTo = text(body.issuedTo, 200);
  if (!issuedTo) throw new SecondaryError(400, 'BAD_INPUT', 'Say who the transcript is for.');
  const { recordId } = await recordOf(client, school, studentId);
  await client.query('SELECT 1 FROM secondary_records WHERE record_id = $1 FOR UPDATE', [recordId]);
  const { contents, stamp, problems } = await read(client, school, studentId);
  if (problems.length) throw Object.assign(new SecondaryError(409, 'NOT_READY', problems[0].message), { data: { problems } });
  if (body.stamp !== stamp) throw new SecondaryError(409, 'CHANGED', 'The record changed since you opened this. Look at the transcript again before you issue it.');
  const { rows: [{ issue_id: issueId }] } = await client.query(
    'INSERT INTO transcript_issues (school, record_id, issued_to, reason, contents, issued_by) VALUES ($1, $2, $3, $4, $5, $6) RETURNING issue_id',
    [school, recordId, issuedTo, text(body.reason, 300), { ...contents, issuedOn: authority.today() }, userId]);
  const { rows: [made] } = await client.query(`${ISSUES} WHERE i.issue_id = $1`, [issueId]);
  return toIssue(stamp)(made);
});

const PAGE = { format: 'Letter', landscape: true, margin: { top: 0, right: 0, bottom: 0, left: 0 }, lockDown: true };
const nameOf = ({ student }, fallback) => [student.lastName, student.givenNames].filter(Boolean).join(', ') || fallback;
async function print(contents, { official, name }) {
  return { pdf: await createPDFBuffer(renderTranscript(contents, { official }), PAGE), fileName: `Transcript - ${nameOf(contents, name)}${official ? ` ${contents.issuedOn}` : ' (unofficial)'}.pdf` };
}

/** An unofficial copy of what the record says today, marked as one on every page. */
async function unofficialCopy(school, studentId) {
  const { contents, name } = await inTransaction((client) => read(client, school, studentId));
  return print({ ...contents, issuedOn: authority.today() }, { official: false, name });
}

/** An issued transcript, for the Ministry's blank form: the same every time. */
async function issuedCopy(school, issueId) {
  await authority.assertCanGrant(school);
  const { rows: [i] } = UUID_RE.test(String(issueId)) ? await db.query(
    `SELECT i.contents, (SELECT r.student_id FROM secondary_record_students r WHERE r.record_id = i.record_id LIMIT 1) AS student_id
       FROM transcript_issues i WHERE i.issue_id = $1 AND i.school = $2`, [issueId, school]) : { rows: [] };
  if (!i) throw new SecondaryError(404, 'NOT_FOUND', "That transcript isn't here.");
  return { ...(await print(i.contents, { official: true, name: 'student' })), studentId: i.student_id };
}

module.exports = { getTranscript, issue, unofficialCopy, issuedCopy };
