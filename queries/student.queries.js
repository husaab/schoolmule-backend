const { PERSON_NAME } = require("./personName");
const { studentAvatarSql, studentPhotoSql } = require("../utils/avatar");

const studentQueries = {
  // GET    /students
  selectAllStudents: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by
    FROM students
    WHERE is_archived = false
  `,

  selectStudentsBySchool: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by,
      school_year_id,
      previous_student_id,
      ${studentAvatarSql('students')},
      ${studentPhotoSql('students')},
      (SELECT NULLIF(${PERSON_NAME('hr')}, '') FROM users hr WHERE hr.user_id = students.homeroom_teacher_id) AS homeroom_teacher_name
    FROM students
    WHERE school = $1 AND school_year_id = $2 AND is_archived = false
  `,

  // GET    /students/:id
  // The label of the school year a student record belongs to. Params: $1 student_id
  selectStudentYearLabel: `
    SELECT sy.label
    FROM students s
    JOIN school_years sy ON sy.school_year_id = s.school_year_id
    WHERE s.student_id = $1
  `,

  selectStudentById: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by,
      ${studentAvatarSql('students')},
      ${studentPhotoSql('students')}
    FROM students
    WHERE student_id = $1
  `,

  // The stored homeroom teacher, to tell whether an edit changes it.
  // $1 student_id, $2 school
  selectHomeroomTeacherId: `
    SELECT homeroom_teacher_id FROM students WHERE student_id = $1 AND school = $2
  `,

  // PUT /students/homeroom: one homeroom teacher (or none) for many students.
  // $1 student ids (distinct), $2 teacher or null, $3 school, $4 school year.
  // All or nothing: nobody changes unless every id is an active student of
  // that school and year (found = how many are).
  setHomeroomForStudents: `
    WITH picked AS (
      SELECT student_id FROM students
       WHERE student_id = ANY($1::uuid[]) AND school = $3 AND is_archived = false
         AND ($4::uuid IS NULL OR school_year_id = $4::uuid)
    ), changed AS (
      UPDATE students SET homeroom_teacher_id = $2::uuid, last_modified_at = NOW()
       WHERE student_id IN (SELECT student_id FROM picked)
         AND (SELECT count(*) FROM picked) = cardinality($1::uuid[])
         AND homeroom_teacher_id IS DISTINCT FROM $2::uuid
      RETURNING student_id
    )
    SELECT (SELECT count(*)::int FROM picked) AS found, (SELECT count(*)::int FROM changed) AS changed
  `,

  // GET /students/:id and the archive checks: a student of the caller's
  // school only. $1 = student_id, $2 = school
  selectStudentInSchool: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by,
      ${studentAvatarSql('students')},
      ${studentPhotoSql('students')}
    FROM students
    WHERE student_id = $1 AND school = $2
  `,

  // POST   /students
  createStudent: `
    INSERT INTO students (
      name,
      homeroom_teacher_id,
      grade,
      oen,
      school,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      school_year_id,
      date_of_birth,
      address,
      health_card_number,
      medical_notes,
      student_email,
      gender,
      custom_fields
    ) VALUES (
      $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19,
      -- $20 = the student's custom fields as JSON text: { values, notes }
      $20::jsonb
    )
    RETURNING *
  `,

  // PATCH  /students/:id
   updateStudentById: `
    UPDATE students
    SET
      name                 = COALESCE($1, name),
      -- $23 = the body carried homeroomTeacherId (so null clears it), $2 = the value.
      homeroom_teacher_id  = CASE WHEN $23::boolean THEN $2::uuid ELSE homeroom_teacher_id END,
      grade                = COALESCE($3, grade),
      oen                  = COALESCE($4, oen),
      mother_name          = COALESCE($6, mother_name),
      mother_email         = COALESCE($7, mother_email),
      mother_number        = COALESCE($8, mother_number),
      father_name          = COALESCE($9, father_name),
      father_email         = COALESCE($10, father_email),
      father_number        = COALESCE($11, father_number),
      emergency_contact    = COALESCE($12, emergency_contact),
      date_of_birth        = COALESCE($14, date_of_birth),
      address              = COALESCE($15, address),
      health_card_number   = COALESCE($16, health_card_number),
      medical_notes        = COALESCE($17, medical_notes),
      -- $18 = the body carried studentEmail (so null/'' clears it), $19 = the value.
      student_email        = CASE WHEN $18::boolean
                                  THEN NULLIF(LOWER(TRIM($19)), '') ELSE student_email END,
      -- $20 = the body carried gender (so null clears it), $21 = the value.
      gender               = CASE WHEN $20::boolean THEN $21::text ELSE gender END,
      -- $22 = the custom-field change as JSON text, or NULL when the body
      -- carried none. "values" merges key by key and a null value removes its
      -- key (jsonb_strip_nulls), so a field the form never touched is left
      -- alone and two people editing different fields don't undo each other;
      -- "notes", when present, replaces the student's notes.
      custom_fields        = CASE WHEN $22::jsonb IS NULL THEN custom_fields ELSE jsonb_build_object(
                               'values', jsonb_strip_nulls(
                                 COALESCE(custom_fields -> 'values', '{}'::jsonb)
                                 || COALESCE($22::jsonb -> 'values', '{}'::jsonb)),
                               'notes', CASE WHEN $22::jsonb ? 'notes' THEN $22::jsonb -> 'notes'
                                             ELSE COALESCE(custom_fields -> 'notes', '[]'::jsonb) END
                             ) END,
      last_modified_at     = NOW()
    -- $5 = the caller's school: only their own students, and a student never
    -- moves to another school here.
    WHERE student_id = $13 AND school::text = $5::text
    RETURNING *
  `,

  // DELETE /students/:id
  //  $1 = student_id, $2 = school
  // Delete is soft: `students` is a view of students_all without deleted
  // rows (student_soft_delete_migration.sql), so a deleted student drops out
  // of every query at once while every record stays. Archived too, so a
  // restore lands where they were. $1 student_id, $2 school, $3 deleted_by
  softDeleteStudent: `
    UPDATE students
    SET is_archived = TRUE, deleted_at = NOW(), deleted_by = $3, last_modified_at = NOW()
    WHERE student_id = $1 AND school = $2
    RETURNING student_id
  `,

  // The same for several at once. $1 student_id[], $2 school, $3 deleted_by
  softDeleteStudents: `
    UPDATE students
    SET is_archived = TRUE, deleted_at = NOW(), deleted_by = $3, last_modified_at = NOW()
    WHERE student_id = ANY($1::uuid[]) AND school = $2
    RETURNING student_id
  `,

  // Back to where they were before: archived if they had been archived.
  restoreStudent: `
    UPDATE students_all
    SET deleted_at = NULL, deleted_by = NULL, is_archived = (archived_at IS NOT NULL), last_modified_at = NOW()
    WHERE student_id = $1 AND school = $2 AND deleted_at IS NOT NULL
    RETURNING student_id, name, is_archived
  `,

  // Recently deleted: $1 school, $2 school_year_id
  selectDeletedStudentsBySchool: `
    SELECT
      s.student_id,
      s.name,
      s.grade,
      s.oen,
      s.homeroom_teacher_id,
      s.archived_at,
      s.deleted_at,
      s.deleted_by,
      TRIM(CONCAT_WS(' ', u.first_name, u.last_name)) AS deleted_by_name,
      ${studentAvatarSql('s')},
      ${studentPhotoSql('s')}
    FROM students_all s
    LEFT JOIN users u ON u.user_id = s.deleted_by
    WHERE s.school = $1 AND s.school_year_id = $2 AND s.deleted_at IS NOT NULL
    ORDER BY s.deleted_at DESC
  `,

  selectStudentsByGrade: `
    SELECT student_id
    FROM students
    WHERE school = $1 AND school_year_id = $2 AND grade = $3 AND is_archived = false
  `,

  // Archive-related queries
  selectArchivedStudentsBySchool: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by,
      school_year_id,
      previous_student_id,
      ${studentAvatarSql('students')},
      ${studentPhotoSql('students')}
    FROM students
    WHERE school = $1 AND school_year_id = $2 AND is_archived = true
    ORDER BY archived_at DESC
  `,

  archiveStudent: `
    UPDATE students
    SET
      is_archived = true,
      archived_at = NOW(),
      archived_by = $2,
      last_modified_at = NOW()
    WHERE student_id = $1 AND school = $3
    RETURNING *
  `,

  unarchiveStudent: `
    UPDATE students
    SET
      is_archived = false,
      archived_at = NULL,
      archived_by = NULL,
      last_modified_at = NOW()
    WHERE student_id = $1 AND school = $2
    RETURNING *
  `,

  // For showing ALL students (including archived) with filter option
  selectAllStudentsWithArchived: `
    SELECT
      student_id,
      name,
      school,
      homeroom_teacher_id,
      grade,
      oen,
      student_email,
      mother_name,
      mother_email,
      mother_number,
      father_name,
      father_email,
      father_number,
      emergency_contact,
      date_of_birth,
      address,
      health_card_number,
      gender,
      medical_notes,
      source_submission_id,
      custom_fields,
      created_at,
      last_modified_at,
      is_archived,
      archived_at,
      archived_by,
      school_year_id,
      previous_student_id,
      ${studentAvatarSql('students')},
      ${studentPhotoSql('students')}
    FROM students
    WHERE school = $1 AND school_year_id = $2
    ORDER BY is_archived ASC, name ASC
  `
};

module.exports = studentQueries;