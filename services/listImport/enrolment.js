// services/listImport/enrolment.js
//
// Who is in which class, as a digest: taken when an import is applied and again
// when it is undone, so that a student somebody has moved since, or a class
// somebody has added a student to, is seen for what it is and kept.

const digest = (own, other) => `
  SELECT ${own} AS id, md5(string_agg(${other}::text, ',' ORDER BY ${other}::text)) AS enrolled
    FROM class_students WHERE ${own} = ANY($1::uuid[]) GROUP BY ${own}`;
const QUERIES = { student: digest('student_id', 'class_id'), class: digest('class_id', 'student_id') };

/** @param {'student'|'class'} entity -> Map(id -> digest, or null for one in no class or with no students) */
async function enrolmentDigests(client, entity, ids) {
  const digests = new Map(ids.map((id) => [id, null]));
  if (!ids.length) return digests;
  const { rows } = await client.query(QUERIES[entity], [ids]);
  for (const row of rows) digests.set(row.id, row.enrolled);
  return digests;
}

module.exports = { enrolmentDigests };
