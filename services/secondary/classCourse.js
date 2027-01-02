// services/secondary/classCourse.js
//
// The course a class teaches. Linking one puts the course's mark recipe into
// the gradebook; the database starts each student's course record (the
// triggers in high_school_04_record.sql).

const { SecondaryError, gradeProblem, settingsOf } = require('./settings');
const { applyRecipe } = require('./recipe');
const { isSecondary } = require('../../utils/gradeRank');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const SPANS = ['semester', 'full_year'];

/** The school's course a class may be given. */
async function courseForClass(client, school, courseId) {
  const { rows: [course] } = UUID_RE.test(String(courseId))
    ? await client.query('SELECT course_id, code, title, grade, recipe, archived_at FROM courses WHERE school = $1 AND course_id = $2', [school, courseId])
    : { rows: [] };
  if (!course) throw new SecondaryError(404, 'COURSE_NOT_FOUND', "That course isn't in your list any more.");
  if (course.archived_at) throw new SecondaryError(409, 'COURSE_ARCHIVED', `${course.code} is archived. Bring it back in Courses first.`);
  const problem = gradeProblem(await settingsOf(school, client), course.grade);
  if (problem) throw new SecondaryError(400, 'GRADE_NOT_OFFERED', problem);
  return course;
}

/**
 * The course a class in a list is: one of the school's, in that grade, whose
 * code is a word of the class's name or whose title is its name. Null when
 * there is none, or more than one.
 */
async function courseNamed(client, { school, grade, subject }) {
  if (!isSecondary(grade)) return null;
  const { rows } = await client.query(
    'SELECT course_id, code, title, grade, recipe FROM courses WHERE school = $1 AND grade = $2 AND archived_at IS NULL', [school, String(grade)]);
  const name = String(subject).trim().toUpperCase();
  // MTH1W, MTH1W-01 and "MTH1W Mathematics" all say the code.
  const byCode = rows.filter((c) => name === c.code || name.split(/[^A-Z0-9]+/).includes(c.code));
  const found = byCode.length ? byCode : rows.filter((c) => c.title.toUpperCase() === name);
  return found.length === 1 ? found[0] : null;
}

function readSpan(value) {
  const span = value ?? 'semester';
  if (!SPANS.includes(span)) throw new SecondaryError(400, 'BAD_SPAN', 'Say whether the class runs for a semester or the whole year.');
  return span;
}

/** Gives a class its course, inside the caller's transaction. */
async function linkCourse(client, classId, course, span) {
  await client.query('UPDATE classes SET course_id = $2, course_span = $3, grade = $4, last_modified_at = NOW() WHERE class_id = $1', [classId, course.course_id, span, course.grade]);
  await followTerm(client, classId);
  await applyRecipe(client, classId, course.recipe, { code: course.code });
}

/** A class that runs all year is in the term that is on now (the high school's own, where it has them); the database moves it from there. */
const followTerm = (client, classId) => client.query(
  `UPDATE classes c SET term_id = t.term_id, term_name = t.name FROM terms t
    WHERE c.class_id = $1 AND c.course_span = 'full_year' AND t.school = c.school AND t.school_year_id = c.school_year_id AND t.is_active
      AND t.high_school = EXISTS (SELECT 1 FROM terms o WHERE o.school = c.school AND o.school_year_id = c.school_year_id AND o.high_school)
    RETURNING c.*`, [classId]);

/** Takes the course away: its categories stay as ordinary ones, with their marks. */
async function unlinkCourse(client, classId) {
  await client.query("SELECT set_config('schoolmule.recipe', 'on', TRUE)");
  await client.query('UPDATE assessments SET course_part = NULL WHERE class_id = $1 AND course_part IS NOT NULL', [classId]);
  await client.query("SELECT set_config('schoolmule.recipe', '', TRUE)");
  await client.query('UPDATE classes SET course_id = NULL, course_span = NULL, last_modified_at = NOW() WHERE class_id = $1', [classId]);
}

/** PATCH /classes/:id with a courseId (null takes it away) or a courseSpan, inside the caller's transaction. */
async function changeCourse(client, classId, { courseId, courseSpan }) {
  const { rows: [cls] } = await client.query('SELECT school, course_id, course_span FROM classes WHERE class_id = $1 FOR UPDATE', [classId]);
  if (!cls) return;
  const wanted = courseId === undefined ? cls.course_id : courseId;
  if (!wanted) {
    if (cls.course_id) await unlinkCourse(client, classId);
    return;
  }
  const span = readSpan(courseSpan ?? cls.course_span);
  if (wanted === cls.course_id) {
    if (span === cls.course_span) return;
    if (await hasLockedMarks(client, classId)) throw new SecondaryError(409, 'MARKS_LOCKED', "This class has locked marks, so it can't change between a semester and the whole year.");
    await client.query('UPDATE classes SET course_span = $2, last_modified_at = NOW() WHERE class_id = $1', [classId, span]);
    await client.query('UPDATE course_attempts SET span = $2, updated_at = NOW() WHERE class_id = $1 AND locked_at IS NULL', [classId, span]);
    await followTerm(client, classId);
    return;
  }
  const course = await courseForClass(client, cls.school, wanted);
  // Another course's categories give way to this one's; marks in a part it doesn't have stop it.
  await linkCourse(client, classId, course, span);
}

/** A semester class whose marks are locked stays in the term that reported them. */
async function assertMayMoveTo(client, classId, termId) {
  const { rows } = await client.query("SELECT 1 FROM classes WHERE class_id = $1 AND course_span = 'semester' AND term_id IS DISTINCT FROM $2::uuid", [classId, termId]);
  if (rows.length && (await hasLockedMarks(client, classId))) throw new SecondaryError(409, 'MARKS_LOCKED', "This class has locked marks, so it stays in the term they were reported in.");
}

/** A class's locked report card marks keep it, and its course, where they are. */
async function hasLockedMarks(client, classId) {
  const { rows } = await client.query("SELECT 1 FROM course_mark_sheets WHERE class_id = $1 AND status = 'locked' LIMIT 1", [classId]);
  return rows.length > 0;
}

module.exports = { courseForClass, courseNamed, readSpan, linkCourse, changeCourse, followTerm, hasLockedMarks, assertMayMoveTo };
