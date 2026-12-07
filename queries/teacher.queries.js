// queries/teacher.queries.js
//
// The school's teachers, for every teacher picker (class lead and
// co-teachers, homeroom, the planner's account link). "Teachers" means
// teaching staff (queries/teachingStaff.js): every TEACHER plus an ADMIN with
// "Also teaches" on, so a principal who teaches can be given a class.

const { TEACHING_STAFF } = require('./teachingStaff');

const teacherQueries = {
  /**
   * GET all teaching staff in a given school.
   * $1 = school (public.school enum)
   */
  selectTeachersBySchool: `
    SELECT
      user_id,
      first_name,
      last_name,
      email,
      role::text AS role
    FROM users
    WHERE ${TEACHING_STAFF('users')}
      AND school = $1
      AND is_archived = false
    ORDER BY last_name, first_name
  `,

  selectTeacherById: `
    SELECT
      user_id,
      first_name,
      last_name,
      email,
      role::text AS role
    FROM users
    WHERE user_id = $1
      AND ${TEACHING_STAFF('users')}
      AND school = $2
  `
};

module.exports = teacherQueries;
