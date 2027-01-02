const { studentAvatarSql, studentPhotoSql } = require("../utils/avatar");

const parentStudentQueries = {
  // GET /parent-students?school=X - Get all parent-student relations by school
  selectParentStudentsBySchool: `
    SELECT
      ps.parent_student_link_id,
      ps.student_id,
      ps.parent_id,
      ps.parent_name,
      ps.parent_email,
      ps.parent_number,
      ps.relation,
      ps.school,
      ps.created_at,
      s.name as student_name,
      s.grade as student_grade,
      u.first_name as parent_first_name,
      u.last_name as parent_last_name,
      u.email as parent_user_email
    FROM parent_students ps
    LEFT JOIN students s ON ps.student_id = s.student_id
    LEFT JOIN users u ON ps.parent_id = u.user_id
    WHERE ps.school = $1
    ORDER BY s.name, ps.parent_name
  `,

  // GET /parent-students/:id - Get parent-student relation by ID
  selectParentStudentById: `
    SELECT
      ps.parent_student_link_id,
      ps.student_id,
      ps.parent_id,
      ps.parent_name,
      ps.parent_email,
      ps.parent_number,
      ps.relation,
      ps.school,
      ps.created_at,
      s.name as student_name,
      s.grade as student_grade,
      u.first_name as parent_first_name,
      u.last_name as parent_last_name,
      u.email as parent_user_email
    FROM parent_students ps
    LEFT JOIN students s ON ps.student_id = s.student_id
    LEFT JOIN users u ON ps.parent_id = u.user_id
    WHERE ps.parent_student_link_id = $1
  `,

  // GET /parent-students/student/:studentId - Get all parent relations for a student
  selectParentsByStudentId: `
    SELECT
      ps.parent_student_link_id,
      ps.student_id,
      ps.parent_id,
      ps.parent_name,
      ps.parent_email,
      ps.parent_number,
      ps.relation,
      ps.school,
      ps.created_at,
      u.first_name as parent_first_name,
      u.last_name as parent_last_name,
      u.email as parent_user_email
    FROM parent_students ps
    LEFT JOIN users u ON ps.parent_id = u.user_id
    WHERE ps.student_id = $1
    ORDER BY ps.relation
  `,

  // GET /parent-students/parent/:parentId - Get all student relations for a parent,
  // scoped to a school year when one is provided (students are per-year rows after
  // rollover, so an unscoped query returns one duplicate child per year).
  selectStudentsByParentId: `
    SELECT
      ps.parent_student_link_id,
      ps.student_id,
      ps.parent_id,
      ps.parent_name,
      ps.parent_email,
      ps.parent_number,
      ps.relation,
      ps.school,
      ps.created_at,
      s.name as student_name,
      s.grade as student_grade,
      s.oen as student_oen,
      ${studentAvatarSql('s', 'student_avatar')},
      ${studentPhotoSql('s', 'photo_path')},
      s.homeroom_teacher_id,
      ht.first_name as homeroom_teacher_first_name,
      ht.last_name as homeroom_teacher_last_name
    FROM parent_students ps
    LEFT JOIN students s ON ps.student_id = s.student_id
    LEFT JOIN users ht ON s.homeroom_teacher_id = ht.user_id
    WHERE ps.parent_id = $1
      AND ($2::uuid IS NULL OR s.school_year_id = $2)
    ORDER BY s.grade, s.name
  `,

  // POST /parent-students - Create new parent-student relation
  createParentStudent: `
    INSERT INTO parent_students (
      student_id,
      parent_id,
      parent_name,
      parent_email,
      parent_number,
      relation,
      school
    ) VALUES ($1, $2, $3, $4, $5, $6, $7)
    RETURNING
      parent_student_link_id,
      student_id,
      parent_id,
      parent_name,
      parent_email,
      parent_number,
      relation,
      school,
      created_at
  `,

  // PATCH /parent-students/:id - Update parent-student relation
  updateParentStudent: `
    UPDATE parent_students
    SET
      parent_id = $1,
      parent_name = $2,
      parent_email = $3,
      parent_number = $4,
      relation = $5,
      source = NULL
    WHERE parent_student_link_id = $6
    RETURNING
      parent_student_link_id,
      student_id,
      parent_id,
      parent_name,
      parent_email,
      parent_number,
      relation,
      school,
      created_at
  `,

  // DELETE /parent-students/:id - Delete parent-student relation
  deleteParentStudent: `
    DELETE FROM parent_students
    WHERE parent_student_link_id = $1
  `,

  // The office took this guardian off the student, or moved the row to another
  // address: without a record, the next staff message would read the old address
  // from the student file and invite it again.
  // $1 link_id, $2 removed_by, $3 new parent_id|null, $4 new parent_email|null (both null on a delete)
  rememberGuardianRemoval: `
    INSERT INTO guardian_removals (student_id, email, removed_by)
    SELECT ps.student_id, LOWER(TRIM(COALESCE(u.email, ps.parent_email))), $2
    FROM parent_students ps LEFT JOIN users u ON u.user_id = ps.parent_id
    WHERE ps.parent_student_link_id = $1
      AND TRIM(COALESCE(u.email, ps.parent_email, '')) <> ''
      AND LOWER(TRIM(COALESCE(u.email, ps.parent_email))) IS DISTINCT FROM
          LOWER(TRIM(COALESCE((SELECT email FROM users WHERE user_id = $3::uuid), $4::text)))
    ON CONFLICT DO NOTHING
  `,

  // The office linked this address to the student (again). $1 student_id, $2 parent_id|null, $3 parent_email|null
  forgetGuardianRemoval: `
    DELETE FROM guardian_removals
    WHERE student_id = $1 AND email = LOWER(TRIM(COALESCE((SELECT email FROM users WHERE user_id = $2::uuid), $3::text)))
  `,

  // Does this user guard at least one current student? Decides whether a
  // staff account also holds the PARENT view (see utils/sessionContext).
  // Scoped to the school's active year: a teacher whose child graduated
  // loses the switcher instead of keeping an empty parent portal.
  hasActiveYearLinks: `
    SELECT 1
    FROM parent_students ps
    JOIN students s ON s.student_id = ps.student_id
    JOIN school_years sy ON sy.school_year_id = s.school_year_id
    WHERE ps.parent_id = $1
      AND sy.is_active = TRUE
      AND s.is_archived = FALSE
    LIMIT 1
  `,

  // The account a link would point at: its role (a student login is never a
  // parent or guardian, final review M1), its school, and whether its invite
  // is still open. The founder of a school that made itself has '!' too, but
  // signed in without an invite. $1 user_id
  selectLinkTarget: `
    SELECT role::text AS role, school::text AS school, (password = '!' AND last_login_at IS NULL) AS invite_pending
    FROM users WHERE user_id = $1
  `,

  // Check if parent-student relation already exists
  checkExistingRelation: `
    SELECT parent_student_link_id
    FROM parent_students
    WHERE student_id = $1 AND parent_id = $2
  `,

  // Check if another link already relates this parent to the same student
  // (excludes the row being updated; nonexistent link id yields no rows)
  checkExistingRelationExcludingLink: `
    SELECT parent_student_link_id
    FROM parent_students
    WHERE parent_id = $1
      AND parent_student_link_id <> $2
      AND student_id = (
        SELECT student_id FROM parent_students WHERE parent_student_link_id = $2
      )
  `
};

module.exports = parentStudentQueries;