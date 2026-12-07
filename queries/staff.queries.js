/*
  queries/staff.queries.js
  Database queries for the staff directory.

  An entry is either typed in by the office, or linked to a teacher or admin
  account (staff.user_id). A linked entry's name, email, classes and
  homeroom are read live from the account here and shaped in
  services/staffDirectory.js; its stored full_name, email,
  teaching_assignments and homeroom_grade only hold what it showed at its
  last link or unlink.
*/

const { PERSON_NAME } = require("./personName");

// The account's this-year classes and homeroom grades, for a row that has a
// user id at `userId` in school `school`. "This year" is the school's active
// year: the directory is what families see now, whatever year the office is
// looking at.
const ACCOUNT_WORK = (userId, school) => `
  LEFT JOIN LATERAL (
    SELECT y.school_year_id FROM school_years y
    WHERE y.school = ${school} AND y.is_active = TRUE
    LIMIT 1
  ) yr ON ${userId} IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT COALESCE(json_agg(json_build_object('grade', t.grade, 'subject', t.subject)), '[]'::json) AS classes
    FROM (
      SELECT DISTINCT c.grade::text AS grade, TRIM(c.subject) AS subject
      FROM classes c
      WHERE c.school_year_id = yr.school_year_id
        AND c.archived_at IS NULL
        AND (c.teacher_id = ${userId}
             OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = ${userId}))
    ) t
  ) cls ON ${userId} IS NOT NULL
  LEFT JOIN LATERAL (
    SELECT COALESCE(json_agg(DISTINCT s.grade::text), '[]'::json) AS grades
    FROM students s
    WHERE s.homeroom_teacher_id = ${userId}
      AND s.school_year_id = yr.school_year_id
      AND s.is_archived = false
  ) hr ON ${userId} IS NOT NULL`;

// An unlinked row's picture comes from the account in the school with the
// same email; a linked row's from its own account.
const ENTRY_FROM = `
  FROM staff
  LEFT JOIN users u ON u.user_id = staff.user_id
  LEFT JOIN LATERAL (
    SELECT m.avatar, m.photo_path FROM users m
    WHERE staff.user_id IS NULL
      AND lower(m.email) = lower(staff.email) AND m.school = staff.school
      AND m.role::text IN ('TEACHER', 'ADMIN') AND m.is_archived IS NOT TRUE
    LIMIT 1
  ) acct ON TRUE
  ${ACCOUNT_WORK("staff.user_id", "staff.school")}`;

const ENTRY_COLUMNS = `
  staff.staff_id, staff.school, staff.user_id, staff.full_name, staff.staff_role,
  staff.teaching_assignments, staff.homeroom_grade, staff.email, staff.phone,
  staff.preferred_contact, staff.phone_contact_hours, staff.email_contact_hours, staff.created_at,
  CASE WHEN staff.user_id IS NOT NULL THEN u.avatar ELSE acct.avatar END AS avatar,
  CASE WHEN staff.user_id IS NOT NULL THEN u.photo_path ELSE acct.photo_path END AS photo_path,
  NULLIF(${PERSON_NAME("u")}, '') AS account_name,
  u.email AS account_email,
  u.role::text AS account_role,
  u.staff_title AS account_staff_title,
  (u.is_archived IS TRUE OR u.role::text NOT IN ('TEACHER', 'ADMIN')) AS account_inactive,
  cls.classes AS account_classes,
  hr.grades AS account_homeroom`;

// Every entry in a school, A to Z by the name it shows.
const selectStaffBySchool = `
  SELECT ${ENTRY_COLUMNS}
  ${ENTRY_FROM}
  WHERE staff.school = $1
  ORDER BY lower(COALESCE(NULLIF(${PERSON_NAME("u")}, ''), staff.full_name)) ASC;
`;

// One entry. $1 = staff_id, $2 = school
const selectStaffById = `
  SELECT ${ENTRY_COLUMNS}
  ${ENTRY_FROM}
  WHERE staff.staff_id = $1 AND staff.school = $2;
`;

// The entry for a user's account: the one linked to it, else an unlinked one
// with its email. $1 = user_id, $2 = email, $3 = school
const selectStaffForAccount = `
  SELECT ${ENTRY_COLUMNS}
  ${ENTRY_FROM}
  WHERE staff.school = $3
    AND (staff.user_id = $1 OR (staff.user_id IS NULL AND lower(staff.email) = lower($2)))
  ORDER BY (staff.user_id = $1) DESC NULLS LAST
  LIMIT 1;
`;

// The school's staff accounts that can be in the directory: teachers and
// admins with school access, not archived. Each with this year's classes and
// homeroom, the entry linked to it, and an unlinked entry with its email.
// $1 = school; $2 = one user_id, or NULL for all
const selectStaffAccounts = `
  SELECT u.user_id, NULLIF(${PERSON_NAME("u")}, '') AS account_name, u.first_name, u.last_name,
         u.email AS account_email, u.role::text AS account_role, u.staff_title AS account_staff_title,
         u.also_teaches AS account_also_teaches,
         (u.password = '!') AS invite_pending,
         cls.classes AS account_classes, hr.grades AS account_homeroom,
         linked.staff_id AS linked_staff_id,
         emailed.staff_id AS email_staff_id
  FROM users u
  ${ACCOUNT_WORK("u.user_id", "u.school")}
  LEFT JOIN staff linked ON linked.user_id = u.user_id AND linked.school = u.school
  LEFT JOIN LATERAL (
    SELECT e.staff_id FROM staff e
    WHERE e.school = u.school AND e.user_id IS NULL
      AND e.email IS NOT NULL AND lower(e.email) = lower(u.email)
    ORDER BY e.created_at
    LIMIT 1
  ) emailed ON TRUE
  WHERE u.school = $1
    AND ($2::uuid IS NULL OR u.user_id = $2::uuid)
    AND u.role::text IN ('TEACHER', 'ADMIN')
    AND u.is_archived IS NOT TRUE
    AND u.is_verified_school IS TRUE
  ORDER BY lower(u.last_name), lower(u.first_name);
`;

// A typed-in entry, or a linked one (user_id set, the account's values as
// its snapshot).
const insertStaff = `
  INSERT INTO staff (
    school, full_name, staff_role, teaching_assignments,
    homeroom_grade, email, phone, preferred_contact,
    phone_contact_hours, email_contact_hours, user_id
  )
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
  RETURNING staff_id;
`;

// The entry, locked for an edit. $1 = staff_id, $2 = school
const selectStaffForUpdate = `
  SELECT * FROM staff WHERE staff_id = $1 AND school = $2 FOR UPDATE;
`;

// Every column at once: the controller merged what the request changed.
const updateStaffById = `
  UPDATE staff
  SET full_name = $3, staff_role = $4, teaching_assignments = $5, homeroom_grade = $6,
      email = $7, phone = $8, preferred_contact = $9, phone_contact_hours = $10,
      email_contact_hours = $11, user_id = $12
  WHERE staff_id = $1 AND school = $2
  RETURNING staff_id;
`;

// Delete a staff member
const deleteStaffById = `
  DELETE FROM staff
  WHERE staff_id = $1 AND school = $2
  RETURNING staff_id;
`;

// Who can see the directory. No row: families can. $1 = school
const selectDirectorySettings = `
  SELECT visible_to_families, updated_at FROM staff_directory_settings WHERE school = $1;
`;

// $1 = school, $2 = visible_to_families, $3 = updated_by
const upsertDirectorySettings = `
  INSERT INTO staff_directory_settings (school, visible_to_families, updated_by, updated_at)
  VALUES ($1, $2, $3, NOW())
  ON CONFLICT (school) DO UPDATE
    SET visible_to_families = EXCLUDED.visible_to_families,
        updated_by = EXCLUDED.updated_by,
        updated_at = NOW()
  RETURNING visible_to_families, updated_at;
`;

module.exports = {
  selectDirectorySettings,
  upsertDirectorySettings,
  selectStaffBySchool,
  selectStaffById,
  selectStaffForAccount,
  selectStaffAccounts,
  insertStaff,
  selectStaffForUpdate,
  updateStaffById,
  deleteStaffById,
};
