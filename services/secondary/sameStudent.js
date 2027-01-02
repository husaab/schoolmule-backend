// services/secondary/sameStudent.js
//
// One student, two high school records: somebody who left and came back, or was
// added twice. A transcript from one of them would miss the other's courses,
// so none is issued until the office says: the same student (the records are
// joined, for good) or somebody else.

const { inTransaction } = require('../../utils/transaction');
const { SecondaryError } = require('./settings');
const { recordOf } = require('./record');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DIGITS = (column) => `regexp_replace(COALESCE(${column}, ''), '\\D', '', 'g')`;

/** Other records here with the same education number, or the same name and birth date, that have something on them. */
async function lookalikes(client, school, recordId) {
  const { rows } = await client.query(
    `WITH mine AS (
       SELECT ${DIGITS('s.oen')} AS oen, lower(btrim(s.name)) AS name, s.date_of_birth
         FROM secondary_record_students r JOIN students_all s ON s.student_id = r.student_id WHERE r.record_id = $1)
     SELECT DISTINCT ON (o.record_id) o.record_id, s.student_id, s.name, s.grade::text AS grade, s.date_of_birth::text AS birth_date, y.label AS year,
            (SELECT COUNT(*)::int FROM course_attempts a WHERE a.record_id = o.record_id AND a.status <> 'void') AS courses
       FROM secondary_records o JOIN secondary_record_students r ON r.record_id = o.record_id
       JOIN students_all s ON s.student_id = r.student_id LEFT JOIN school_years y ON y.school_year_id = s.school_year_id
      WHERE o.school = $2 AND o.record_id <> $1
        AND NOT EXISTS (SELECT 1 FROM secondary_records me WHERE me.record_id = $1 AND (o.record_id = ANY(me.not_same_as) OR $1 = ANY(o.not_same_as)))
        AND (EXISTS (SELECT 1 FROM course_attempts a WHERE a.record_id = o.record_id AND a.status <> 'void') OR EXISTS (SELECT 1 FROM community_hours h WHERE h.record_id = o.record_id))
        AND EXISTS (SELECT 1 FROM mine m WHERE (length(m.oen) = 9 AND m.oen = ${DIGITS('s.oen')}) OR (m.date_of_birth = s.date_of_birth AND m.name = lower(btrim(s.name))))
      ORDER BY o.record_id, y.start_date DESC NULLS LAST`, [recordId, school]);
  return rows.map((r) => ({ recordId: r.record_id, studentId: r.student_id, name: r.name, grade: r.grade, birthDate: r.birth_date, year: r.year, courses: r.courses }));
}

/** Runs `fn` with both records locked, once the other one is known to look like this student. */
const withOther = (school, studentId, otherId, fn) => inTransaction(async (client) => {
  const { recordId } = await recordOf(client, school, studentId);
  await client.query('SELECT 1 FROM secondary_records WHERE record_id = ANY($1::uuid[]) ORDER BY record_id FOR UPDATE', [[recordId, otherId].filter((id) => UUID_RE.test(String(id)))]);
  const other = (await lookalikes(client, school, recordId)).find((o) => o.recordId === otherId);
  if (!other) throw new SecondaryError(404, 'NOT_FOUND', "That record isn't there any more. Open this student again.");
  await fn(client, recordId);
  return { other };
});

/** Somebody else: never asked about again. */
const notSame = (school, studentId, otherId) => withOther(school, studentId, otherId, (client, recordId) => client.query(
  'UPDATE secondary_records SET not_same_as = array_append(not_same_as, $2::uuid), updated_at = NOW() WHERE record_id = $1', [recordId, otherId]));

/** The same student: everything on the other record moves to this one. What this record already says about the student stays. */
const join = (school, studentId, otherId) => withOther(school, studentId, otherId, async (client, recordId) => {
  const both = [recordId, otherId];
  await client.query("SELECT set_config('schoolmule.joining_records', 'on', TRUE)");
  await client.query(
    `UPDATE secondary_records me
        SET legal_last_name = COALESCE(me.legal_last_name, o.legal_last_name), legal_first_names = COALESCE(me.legal_first_names, o.legal_first_names),
            grade9_year = COALESCE(LEAST(me.grade9_year, o.grade9_year), me.grade9_year, o.grade9_year), entered_on = COALESCE(me.entered_on, o.entered_on),
            diploma_on = COALESCE(me.diploma_on, o.diploma_on), certificate_on = COALESCE(me.certificate_on, o.certificate_on),
            notes = NULLIF(CONCAT_WS(E'\\n', me.notes, o.notes), ''), not_same_as = ARRAY(SELECT DISTINCT unnest(me.not_same_as || o.not_same_as)), updated_at = NOW()
       FROM secondary_records o WHERE me.record_id = $1 AND o.record_id = $2`, both);
  for (const table of ['course_attempts', 'community_hours', 'transcript_issues', 'secondary_record_students']) {
    await client.query(`UPDATE ${table} SET record_id = $1 WHERE record_id = $2`, both);
  }
  await client.query(
    `INSERT INTO secondary_requirements (record_id, requirement, how, met_on, mark, note, updated_by)
     SELECT $1, requirement, how, met_on, mark, note, updated_by FROM secondary_requirements WHERE record_id = $2 ON CONFLICT (record_id, requirement) DO NOTHING`, both);
  await client.query('DELETE FROM secondary_requirements WHERE record_id = $1', [otherId]);
  await client.query('DELETE FROM secondary_records WHERE record_id = $1', [otherId]);
});

module.exports = { lookalikes, notSame, join };
