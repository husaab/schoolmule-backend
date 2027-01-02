// Parents' accounts and their links to children, many at a time
// (services/guardians/). The rules about the student file and the addresses
// the office removed are the ones a teacher's message follows (messaging.queries.js).

const { IS_EMAIL, OFFICE_REMOVED } = require('./guardianSql');
const { guardianRowsFromFile, staleFileGuardians } = require('./messaging.queries');

const WANTED = 'jsonb_to_recordset($1::jsonb) AS w(student_id UUID, user_id UUID, email TEXT, name TEXT, phone TEXT, relation TEXT)';

module.exports = {
  // $1 [{ email, first, last, phone }], $2 school
  insertParentAccounts: `
    INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, phone, created_at, last_modified_at)
    SELECT gen_random_uuid(), p.email, TRIM(CONCAT_WS(' ', p.first, p.last)), '!', p.first, COALESCE(p.last, ''), $2, 'PARENT', TRUE, TRUE, p.phone, NOW(), NOW()
      FROM jsonb_to_recordset($1::jsonb) AS p(email TEXT, first TEXT, last TEXT, phone TEXT)
    RETURNING user_id, email
  `,

  // $1 student_id[]
  deleteStaleFileGuardiansOf: staleFileGuardians('= ANY($1::uuid[])'),
  insertGuardianRowsFromFileOf: guardianRowsFromFile('= ANY($1::uuid[])'),

  // A child's row for that address which has no account yet gets it: the oldest
  // one, and only where the account isn't on the child already. $1 WANTED
  linkRowsByAddress: `
    UPDATE parent_students ps SET parent_id = pick.user_id, parent_number = COALESCE(NULLIF(TRIM(ps.parent_number), ''), pick.phone)
      FROM (SELECT DISTINCT ON (w.student_id, w.user_id) r.parent_student_link_id, w.user_id, w.phone
              FROM ${WANTED}
              JOIN parent_students r ON r.student_id = w.student_id AND r.parent_id IS NULL AND LOWER(TRIM(r.parent_email)) = LOWER(w.email)
             WHERE NOT EXISTS (SELECT 1 FROM parent_students o WHERE o.student_id = w.student_id AND o.parent_id = w.user_id)
             ORDER BY w.student_id, w.user_id, r.created_at, r.parent_student_link_id) pick
     WHERE ps.parent_student_link_id = pick.parent_student_link_id AND ps.parent_id IS NULL
    RETURNING ps.parent_student_link_id, ps.parent_id
  `,
  // $1 WANTED, $2 school
  insertMissingLinks: `
    INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, parent_number, relation, school)
    SELECT DISTINCT ON (w.student_id, w.user_id) w.student_id, w.user_id, w.name, w.email, w.phone, w.relation, $2
      FROM ${WANTED}
     WHERE NOT EXISTS (SELECT 1 FROM parent_students o WHERE o.student_id = w.student_id AND o.parent_id = w.user_id)
    RETURNING parent_student_link_id, parent_id
  `,
  // $1 WANTED
  forgetRemovals: `
    DELETE FROM guardian_removals gr USING ${WANTED}
     WHERE gr.student_id = w.student_id AND gr.email = LOWER(TRIM(w.email))
  `,

  // Every address on the files and guardian rows of a school's students that
  // isn't linked to an account on that child: one line for each child and
  // address. $1 school, $2 school_year_id
  selectAddressesOnFile: `
    WITH kids AS (
      SELECT s.* FROM students s WHERE s.school::text = $1 AND s.school_year_id = $2 AND s.is_archived IS NOT TRUE
    ), said AS (
      SELECT k.student_id, k.name AS student_name, k.grade::text AS grade, 1 AS src, f.relation, f.name, f.email, f.phone
        FROM kids k CROSS JOIN LATERAL (VALUES ('Mother', k.mother_name, k.mother_email, k.mother_number), ('Father', k.father_name, k.father_email, k.father_number)) AS f(relation, name, email, phone)
       WHERE ${IS_EMAIL('f.email')} AND NOT ${OFFICE_REMOVED('k', 'f.email')}
      UNION ALL
      SELECT k.student_id, k.name, k.grade::text, 0, ps.relation, ps.parent_name, ps.parent_email, ps.parent_number
        FROM kids k JOIN parent_students ps ON ps.student_id = k.student_id
       WHERE ps.parent_id IS NULL AND ${IS_EMAIL('ps.parent_email')}
    )
    SELECT DISTINCT ON (LOWER(TRIM(said.email)), said.student_id)
           said.student_id, said.student_name, said.grade, said.relation, NULLIF(TRIM(said.name), '') AS name, LOWER(TRIM(said.email)) AS email, NULLIF(TRIM(said.phone), '') AS phone
      FROM said
     WHERE NOT EXISTS (SELECT 1 FROM parent_students ps JOIN users u ON u.user_id = ps.parent_id
                        WHERE ps.student_id = said.student_id AND LOWER(u.email) = LOWER(TRIM(said.email)))
     ORDER BY LOWER(TRIM(said.email)), said.student_id, said.src, said.relation DESC
  `,
  // Which of these are on a student's file as the student's own. $1 school, $2 address[] in lower case
  selectStudentsOwnAddresses: `
    SELECT DISTINCT LOWER(TRIM(student_email)) AS email FROM students
     WHERE school::text = $1 AND is_archived IS NOT TRUE AND LOWER(TRIM(student_email)) = ANY($2::text[])
  `,
  // Who the office took off which child. $1 school, $2 school_year_id
  selectRemovals: `
    SELECT gr.student_id, gr.email FROM guardian_removals gr JOIN students s ON s.student_id = gr.student_id
     WHERE s.school::text = $1 AND s.school_year_id = $2
  `,
  // Students nobody can be invited for: no account is linked to them, and no
  // address is on file. $1 school, $2 school_year_id
  countWithoutAddress: `
    SELECT count(*)::int AS n FROM students s
     WHERE s.school::text = $1 AND s.school_year_id = $2 AND s.is_archived IS NOT TRUE
       AND NOT COALESCE(${IS_EMAIL('s.mother_email')}, FALSE) AND NOT COALESCE(${IS_EMAIL('s.father_email')}, FALSE)
       AND NOT EXISTS (SELECT 1 FROM parent_students ps WHERE ps.student_id = s.student_id AND (ps.parent_id IS NOT NULL OR ${IS_EMAIL('ps.parent_email')}))
  `,
  // Which of these are students of the school, for a form that names them. $1 student_id[], $2 school
  selectStudentsInSchool: `
    SELECT student_id, name FROM students WHERE student_id = ANY($1::uuid[]) AND school::text = $2 AND is_archived IS NOT TRUE
  `,
};
