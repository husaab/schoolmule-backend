// services/access/teaching.js
//
// "Teaching staff": every TEACHER, plus an ADMIN with "Also teaches" on. The
// JS twin of queries/teachingStaff.js TEACHING_STAFF; see that file for what
// it means and what it doesn't. Grants no permission.

const db = require('../../config/database');
const { TEACHING_STAFF } = require('../../queries/teachingStaff');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** row = { role, also_teaches } (a users row) */
const isTeachingStaffRow = (row) => {
  const role = String(row?.role ?? '');
  return role === 'TEACHER' || (role === 'ADMIN' && row?.also_teaches === true);
};

const TEACHING_STAFF_OF_SCHOOL = `/* teaching-staff:of-school */
  SELECT 1 FROM users
   WHERE user_id = $1 AND school = $2 AND ${TEACHING_STAFF('users')} AND is_archived = FALSE`;

/**
 * Whether `userId` is current (unarchived) teaching staff of `school`: the
 * people the teacher pickers list (GET /api/teachers). Check it before
 * naming someone a class's lead or co-teacher or a student's homeroom teacher.
 */
const isTeachingStaffOfSchool = async (userId, school) => {
  if (typeof userId !== 'string' || !UUID_RE.test(userId)) return false;
  const { rows } = await db.query(TEACHING_STAFF_OF_SCHOOL, [userId, school]);
  return rows.length > 0;
};

module.exports = { isTeachingStaffRow, isTeachingStaffOfSchool, TEACHING_STAFF_OF_SCHOOL };
