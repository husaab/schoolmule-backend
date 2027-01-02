// queries/studentExport.queries.js
const { PERSON_NAME } = require('./personName');

module.exports = {
  // The students to export, with the guardians the school has for each. An
  // account's own phone number is never read: a guardian's is the one the
  // school typed. $1 school, $2 school_year_id | null, $3 student ids
  selectStudentsForExport: `
    SELECT s.student_id, s.name, s.grade::text AS grade, s.oen, s.gender, s.address, s.student_email,
           to_char(s.date_of_birth, 'YYYY-MM-DD') AS date_of_birth,
           s.mother_name, s.mother_email, s.mother_number, s.father_name, s.father_email, s.father_number,
           s.emergency_contact, s.medical_notes, s.health_card_number, s.custom_fields,
           (SELECT NULLIF(${PERSON_NAME('hr')}, '') FROM users hr WHERE hr.user_id = s.homeroom_teacher_id) AS homeroom_teacher_name,
           (SELECT json_agg(json_build_object(
                     'name', COALESCE(NULLIF(TRIM(ps.parent_name), ''), NULLIF(${PERSON_NAME('u')}, '')),
                     'email', COALESCE(NULLIF(TRIM(u.email), ''), ps.parent_email),
                     'number', ps.parent_number, 'relation', ps.relation) ORDER BY ps.created_at, ps.parent_student_link_id)
              FROM parent_students ps LEFT JOIN users u ON u.user_id = ps.parent_id
             WHERE ps.student_id = s.student_id) AS guardians
      FROM students s
     WHERE s.school = $1 AND ($2::uuid IS NULL OR s.school_year_id = $2) AND s.student_id = ANY($3::uuid[])
  `,
};
