// Queries for the admin Users page (/api/admin/users). Every statement is
// pinned to a school so an admin can only ever see or touch their own tenant.

// The account's access role (RBAC staff role): id and name, for every row the
// Users page shows, and whether an admin also teaches (users.also_teaches,
// see queries/teachingStaff.js). A subquery so it also works in RETURNING.
const ACCESS_ROLE_COLS = `staff_role_id,
      (SELECT r.name FROM staff_roles r WHERE r.role_id = users.staff_role_id) AS staff_role_name,
      also_teaches`;

// Not in yet: still the invitation's unusable password, and never signed in.
// The founder of a school that made itself signs in with a code or Google
// before they choose a password (services/schools/admins.js asks the same).
const INVITE_PENDING = "(password = '!' AND last_login_at IS NULL)";

const adminUserQueries = {
  //  $1 = school. Student logins are managed on Student accounts, not here.
  //  role::text so the filter parses even before the enum has 'STUDENT'.
  selectUsersBySchool: `
    SELECT
      user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
      is_verified, is_verified_school, is_archived, archived_at,
      avatar, photo_path, created_at, last_modified_at,
      ${INVITE_PENDING} AS invite_pending,
      ${ACCESS_ROLE_COLS}
    FROM users
    WHERE school = $1 AND role::text <> 'STUDENT'
    ORDER BY is_archived, lower(last_name), lower(first_name)
  `,

  //  "Also teaches" on a new invite (an admin who teaches), like the phone.
  //  $1 user_id, $2 school
  setAlsoTeachesInSchool: `
    UPDATE users SET also_teaches = TRUE, last_modified_at = NOW()
    WHERE user_id = $1 AND school = $2 AND role::text = 'ADMIN'
    RETURNING also_teaches
  `,

  //  $1 = user_id, $2 = school. Any role: the controller answers 404 for a
  //  STUDENT login on the Users page routes (they live on Student accounts).
  //  $1 user_id, $2 school, $3 phone (tidied) | null
  updatePhoneInSchool: `
    UPDATE users SET phone = $3, last_modified_at = NOW()
    WHERE user_id = $1 AND school = $2
    RETURNING phone
  `,
  selectUserInSchool: `
    SELECT
      user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
      is_verified, is_verified_school, is_archived, archived_at,
      avatar, photo_path, created_at, last_modified_at,
      ${INVITE_PENDING} AS invite_pending, password <> '!' AS has_password,
      ${ACCESS_ROLE_COLS}
    FROM users
    WHERE user_id = $1 AND school = $2
  `,

  //  Classes a user teaches in a school year, as lead or additional teacher.
  //  $1 = user_id, $2 = school_year_id
  selectClassesForUser: `
    SELECT c.class_id, c.grade, c.subject, c.term_name,
           (c.teacher_id = $1) AS is_lead
    FROM classes c
    WHERE c.school_year_id = $2
      AND (c.teacher_id = $1
           OR EXISTS (SELECT 1 FROM class_teachers ct
                      WHERE ct.class_id = c.class_id AND ct.teacher_id = $1))
    ORDER BY c.grade, c.subject
  `,

  //  Homeroom groups: grades where the user is the homeroom teacher.
  //  $1 = user_id, $2 = school_year_id
  selectHomeroomForUser: `
    SELECT grade, COUNT(*)::int AS student_count
    FROM students
    WHERE homeroom_teacher_id = $1
      AND school_year_id = $2
      AND is_archived = false
    GROUP BY grade
    ORDER BY grade
  `,

  //  $1 = parent user_id, $2 = school
  //  Scoped to the school's active year, the same rule as
  //  parentStudent.queries.hasActiveYearLinks: the Users page uses this list
  //  to say "also a parent" and to offer the parent-portal preview, so it
  //  must agree with what the session and the preview endpoint grant.
  selectChildrenForParent: `
    SELECT s.student_id, s.name, s.grade, ps.relation
    FROM parent_students ps
    JOIN students s ON s.student_id = ps.student_id
    JOIN school_years sy ON sy.school_year_id = s.school_year_id
    WHERE ps.parent_id = $1 AND ps.school = $2
      AND sy.is_active = TRUE
      AND s.is_archived = false
    ORDER BY s.name
  `,

  //  Invited accounts get the unusable password '!' (bcrypt never matches it)
  //  until they set one through the invite link.
  //  $1 = email, $2 = username, $3 = first_name, $4 = last_name, $5 = school, $6 = role,
  //  $7 = staff_role_id|null (access role; staff only, the controller checks it),
  //  $8 = honorific|null (Mr./Ms./Mrs./Dr.; staff only)
  insertInvitedUser: `
    INSERT INTO users
      (user_id, email, username, password, first_name, last_name, school, role,
       is_verified, is_verified_school, staff_role_id, honorific, created_at, last_modified_at)
    VALUES
      (gen_random_uuid(), $1, $2, '!', $3, $4, $5, $6, true, true, $7, $8, NOW(), NOW())
    RETURNING user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
              is_verified, is_verified_school, is_archived, archived_at,
              created_at, last_modified_at,
              true AS invite_pending,
              ${ACCESS_ROLE_COLS}
  `,

  //  $1 = first_name, $2 = last_name, $3 = role, $4 = is_verified_school,
  //  $5 = user_id, $6 = school, $7 = staff_title|null (admins only; shown to
  //  parents; the controller sends null for any other role). $3 is used only
  //  as the role: users.role is the enum "role" in prod, and a second, text
  //  use of $3 fails with "inconsistent types deduced for parameter $3".
  //  $8 = whether to set the access role, $9 = staff_role_id|null (the
  //  controller clears it for a PARENT and checks who may change it).
  //  $10 = whether to set the title, $11 = honorific|null (a form that
  //  doesn't send one keeps the stored title).
  //  $12 = whether to set the phone, $13 = phone|null (likewise kept when not sent).
  //  $14 = also_teaches (the controller works out the value: false for any
  //  role but ADMIN, on when a teacher is made an admin, else as sent or kept).
  updateUserInSchool: `
    UPDATE users
    SET first_name = $1::text,
        last_name = $2::text,
        username = trim($1::text || ' ' || $2::text),
        role = $3,
        is_verified_school = $4,
        staff_title = $7,
        staff_role_id = CASE WHEN $8::boolean THEN $9::uuid ELSE staff_role_id END,
        honorific = CASE WHEN $10::boolean THEN $11::text ELSE honorific END,
        phone = CASE WHEN $12::boolean THEN $13::text ELSE phone END,
        also_teaches = $14::boolean,
        last_modified_at = NOW()
    WHERE user_id = $5 AND school = $6 AND is_archived = false AND role::text <> 'STUDENT'
    RETURNING user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
              is_verified, is_verified_school, is_archived, archived_at,
              created_at, last_modified_at,
              ${INVITE_PENDING} AS invite_pending,
              ${ACCESS_ROLE_COLS}
  `,

  //  What stops a user being archived: classes they lead and homeroom students
  //  in the given school year. Archiving them would leave those pointing at a
  //  hidden account, so the admin reassigns first.
  //  $1 = user_id, $2 = school_year_id
  selectArchiveBlockers: `
    SELECT
      (SELECT COALESCE(json_agg(json_build_object(
                'classId', class_id, 'grade', grade, 'subject', subject, 'termName', term_name)
                ORDER BY grade, subject), '[]'::json)
         FROM classes
        WHERE teacher_id = $1 AND school_year_id = $2) AS classes,
      (SELECT COUNT(*)::int
         FROM students
        WHERE homeroom_teacher_id = $1 AND school_year_id = $2 AND is_archived = false) AS homeroom_students
  `,

  //  What stops an admin's "Also teaches" being turned off: classes they lead
  //  or co-teach and homeroom students in the given school year. Off, they
  //  drop out of every teacher picker and their own day, so nothing in the
  //  current year should still have them as its teacher.
  //  $1 = user_id, $2 = school_year_id
  selectTeachingBlockers: `
    SELECT
      (SELECT COALESCE(json_agg(json_build_object(
                'classId', c.class_id, 'grade', c.grade, 'subject', c.subject, 'termName', c.term_name,
                'isLead', c.teacher_id = $1)
                ORDER BY c.grade, c.subject), '[]'::json)
         FROM classes c
        WHERE c.school_year_id = $2
          AND c.archived_at IS NULL -- an archived class isn't taught any more
          AND (c.teacher_id = $1
               OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = $1))) AS classes,
      (SELECT COUNT(*)::int
         FROM students
        WHERE homeroom_teacher_id = $1 AND school_year_id = $2 AND is_archived = false) AS homeroom_students
  `,

  //  Archive: hide from staff lists and pickers, and revoke school access so
  //  the account can't sign in. Every row that references them is kept.
  //  $1 = user_id, $2 = school, $3 = archived_by (admin user_id)
  archiveUserInSchool: `
    UPDATE users
    SET is_archived = true,
        archived_at = NOW(),
        archived_by = $3,
        is_verified_school = false,
        last_modified_at = NOW()
    WHERE user_id = $1 AND school = $2 AND is_archived = false AND role::text <> 'STUDENT'
    RETURNING user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
              is_verified, is_verified_school, is_archived, archived_at,
              created_at, last_modified_at,
              ${INVITE_PENDING} AS invite_pending,
              ${ACCESS_ROLE_COLS}
  `,

  //  Restore: back to an ordinary active account with school access.
  //  $1 = user_id, $2 = school
  unarchiveUserInSchool: `
    UPDATE users
    SET is_archived = false,
        archived_at = NULL,
        archived_by = NULL,
        declined_at = NULL,
        is_verified_school = true,
        last_modified_at = NOW()
    WHERE user_id = $1 AND school = $2 AND is_archived = true AND role::text <> 'STUDENT'
    RETURNING user_id, email, username, first_name, last_name, school, role, staff_title, honorific, phone,
              is_verified, is_verified_school, is_archived, archived_at,
              created_at, last_modified_at,
              ${INVITE_PENDING} AS invite_pending,
              ${ACCESS_ROLE_COLS}
  `,

  //  Classes a user leads in any year. In production classes.teacher_id is
  //  ON DELETE CASCADE, so deleting the user would delete these classes and
  //  every assessment and grade under them. The controller refuses instead.
  //  $1 = user_id
  countLeadClasses: `
    SELECT COUNT(*)::int AS count FROM classes WHERE teacher_id = $1
  `,

  //  $1 = user_id, $2 = school. Student logins are deleted on Student accounts.
  deleteUserInSchool: `
    DELETE FROM users WHERE user_id = $1 AND school = $2 AND role::text <> 'STUDENT'
  `,

  //  $1 = school
  selectSchoolName: `
    SELECT name FROM schools WHERE school_code = $1
  `,

  //  Invite links reuse password_reset_tokens with a longer lifetime.
  //  $1 = user_id
  createInviteToken: `
    INSERT INTO password_reset_tokens (user_id, expires_at)
    VALUES ($1, NOW() + interval '7 days')
    RETURNING token
  `,

  //  $1 = user_id
  deleteTokensForUser: `
    DELETE FROM password_reset_tokens WHERE user_id = $1
  `,
};

module.exports = adminUserQueries;
