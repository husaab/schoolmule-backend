// services/secondary/recipe.js
//
// A course's mark recipe in a class's gradebook. Each part of the recipe is a
// top-level category there, weighted by the recipe, so services/gradeEngine.js
// works a course's mark out like any other and every screen shows the same one.
// The database keeps the categories whole (high_school_03_courses.sql).

const { SecondaryError } = require('./settings');

const PARTS = Object.freeze(['classwork', 'exam', 'task', 'literacy', 'attendance']);
const ORDER = { classwork: 1, literacy: 2, task: 3, exam: 4, attendance: 5 };
const WORK_WEIGHT = 10;

const partName = (part, recipe, code) => ({
  classwork: 'Classwork',
  exam: 'Final exam',
  task: recipe.exam || recipe.literacy ? 'Culminating task' : 'Final evaluation',
  literacy: 'Financial literacy modules',
  attendance: 'Attendance and participation',
}[part]);
// The Ministry counts this test as the Grade 9 math exam.
const workName = (part, recipe, code) => (part === 'exam' && code === 'MTH1W' ? 'EQAO Grade 9 mathematics assessment' : partName(part, recipe, code));

/** A recipe from a request: every part 0 to 100, together 100, and never without classwork. */
function normalizeRecipe(input) {
  const bad = (message) => new SecondaryError(400, 'BAD_RECIPE', message);
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw bad('Say how the mark is made up.');
  const recipe = {};
  for (const part of PARTS) {
    const value = input[part] === undefined || input[part] === null || input[part] === '' ? 0 : Number(input[part]);
    if (!Number.isFinite(value) || value < 0 || value > 100) throw bad('Each part of the mark is a percent from 0 to 100.');
    recipe[part] = Math.round(value * 100) / 100;
  }
  const total = PARTS.reduce((sum, p) => sum + recipe[p], 0);
  if (Math.abs(total - 100) > 0.001) throw bad(`The parts of the mark add up to ${Math.round(total * 100) / 100}%. They must add up to 100%.`);
  if (recipe.classwork <= 0) throw bad('Classwork must count for something.');
  return recipe;
}

const sameRecipe = (a, b) => PARTS.every((p) => Number(a?.[p] ?? 0) === Number(b?.[p] ?? 0));

/**
 * Puts a course's recipe into a class's gradebook, inside the caller's
 * transaction: missing categories are made, weights set, and a part the recipe
 * no longer has goes, unless it holds marks.
 * @throws {SecondaryError} 409 HAS_CATEGORIES, PART_HAS_MARKS
 */
async function applyRecipe(client, classId, recipe, { code = '' } = {}) {
  await client.query("SELECT set_config('schoolmule.recipe', 'on', TRUE)");
  const { rows: top } = await client.query(
    `SELECT a.assessment_id, a.name, a.course_part, a.is_parent,
            EXISTS (SELECT 1 FROM assessments w JOIN student_assessments s ON s.assessment_id = w.assessment_id WHERE w.parent_assessment_id = a.assessment_id) AS has_marks
       FROM assessments a WHERE a.class_id = $1 AND a.parent_assessment_id IS NULL`, [classId]);
  if (top.some((a) => a.is_parent && !a.course_part)) {
    throw new SecondaryError(409, 'HAS_CATEGORIES', 'This class already has its own gradebook categories. Make a new class for the course instead.');
  }
  const byPart = new Map(top.filter((a) => a.course_part).map((a) => [a.course_part, a]));
  const made = {};
  for (const part of PARTS) {
    const weight = recipe[part];
    const there = byPart.get(part);
    if (!weight && there) {
      if (there.has_marks) throw new SecondaryError(409, 'PART_HAS_MARKS', `“${there.name}” already has marks in a class of this course, so it can't be taken out.`);
      await client.query('DELETE FROM assessments WHERE assessment_id = $1', [there.assessment_id]);
    } else if (weight && there) {
      await client.query('UPDATE assessments SET weight_points = $2, name = $3, sort_order = $4, last_modified_at = NOW() WHERE assessment_id = $1',
        [there.assessment_id, weight, partName(part, recipe, code), ORDER[part]]);
      made[part] = there.assessment_id;
    } else if (weight) {
      const { rows: [a] } = await client.query(
        `INSERT INTO assessments (class_id, name, is_parent, weight_points, sort_order, course_part) VALUES ($1, $2, TRUE, $3, $4, $5) RETURNING assessment_id`,
        [classId, partName(part, recipe, code), weight, ORDER[part], part]);
      made[part] = a.assessment_id;
      if (part !== 'classwork') {
        await client.query(
          `INSERT INTO assessments (class_id, name, is_parent, parent_assessment_id, weight_points, max_score, sort_order) VALUES ($1, $2, FALSE, $3, $4, 100, 1)`,
          [classId, workName(part, recipe, code), a.assessment_id, WORK_WEIGHT]);
      }
    }
  }
  // Work that stood on its own before the class had a course.
  await client.query(
    `UPDATE assessments SET parent_assessment_id = $2, weight_points = COALESCE(weight_points, $3)
      WHERE class_id = $1 AND parent_assessment_id IS NULL AND course_part IS NULL`, [classId, made.classwork, WORK_WEIGHT]);
  await client.query("SELECT set_config('schoolmule.recipe', '', TRUE)");
}

/** A refusal raised by the database's own rules (SM409), worded for the person; null for any other error. */
const ruleOf = (err) => (err?.code === 'SM409' ? new SecondaryError(409, 'COURSE_RULE', err.message) : null);

/** In a controller's catch: answers 409 with the rule's own words and returns true, or returns false. */
const answeredRule = (res, err) => {
  const rule = err instanceof SecondaryError ? err : ruleOf(err);
  if (!rule) return false;
  res.status(rule.status).json({ status: 'failed', code: rule.code, message: rule.message });
  return true;
};

module.exports = { PARTS, WORK_WEIGHT, normalizeRecipe, sameRecipe, applyRecipe, ruleOf, answeredRule };
