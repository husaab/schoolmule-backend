// services/secondary/courses.js
//
// A school's list of high school courses. A course with a Ministry code earns
// Ontario credits, so it needs credit authority; a school's own course has any
// other code and never does.

const db = require('../../config/database');
const { SecondaryError, settingsOf, gradeProblem } = require('./settings');
const authority = require('./creditAuthority');
const { SUBJECT_AREAS, COURSE_TYPES, cleanCode, looksLikeMinistryCode, describe, recipeFor, searchCourses } = require('./ministry');
const { normalizeRecipe, sameRecipe, applyRecipe, ruleOf } = require('./recipe');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const NOT_FOUND = () => new SecondaryError(404, 'COURSE_NOT_FOUND', "That course isn't in your list any more.");

const toCourse = (r) => ({
  courseId: r.course_id, code: r.code, title: r.title, grade: r.grade, courseType: r.course_type,
  typeLabel: COURSE_TYPES[r.course_type] ?? null, subjectArea: r.subject_area, subjectLabel: SUBJECT_AREAS[r.subject_area] ?? r.subject_area,
  isMinistry: r.is_ministry, creditValue: Number(r.credit_value), hours: r.hours, online: r.online, recipe: r.recipe,
  archived: Boolean(r.archived_at), classes: r.classes ?? 0, taken: r.taken ?? false,
  ministryRecipe: r.is_ministry ? sameRecipe(r.recipe, recipeFor({ code: r.code, grade: r.grade, courseType: r.course_type, subjectArea: r.subject_area })) : null,
});

const SELECT = `
  SELECT k.*,
         (SELECT COUNT(*)::int FROM classes c WHERE c.course_id = k.course_id AND c.school_year_id = $2::uuid AND c.archived_at IS NULL) AS classes,
         (EXISTS (SELECT 1 FROM classes c WHERE c.course_id = k.course_id) OR EXISTS (SELECT 1 FROM course_attempts a WHERE a.course_id = k.course_id)) AS taken
    FROM courses k`;

/** Every course of the school, by grade and code. `classes` counts this school year's. */
async function listCourses(school, schoolYearId) {
  const { rows } = await db.query(`${SELECT} WHERE k.school = $1 ORDER BY k.grade::int, k.code`, [school, schoolYearId]);
  return rows.map(toCourse);
}

async function getCourse(school, courseId, schoolYearId, client = db) {
  if (!UUID_RE.test(String(courseId))) throw NOT_FOUND();
  const { rows: [row] } = await client.query(`${SELECT} WHERE k.school = $1 AND k.course_id = $3`, [school, schoolYearId, courseId]);
  if (!row) throw NOT_FOUND();
  return toCourse(row);
}

const text = (value, max) => String(value ?? '').replace(/\s+/g, ' ').trim().slice(0, max);

/** What was sent, checked against the school's grades and its right to grant credits. */
async function readCourse(school, body, client) {
  const settings = await settingsOf(school, client);
  if (!settings.enabled) throw new SecondaryError(409, 'HIGH_SCHOOL_OFF', 'Turn on high school grades in School Settings first.');

  const code = cleanCode(body.code);
  if (!/^[A-Z0-9][A-Z0-9 ./-]{1,11}$/.test(code)) throw new SecondaryError(400, 'BAD_CODE', 'A course code has 2 to 12 letters and numbers.');
  const isMinistry = looksLikeMinistryCode(code);
  if (isMinistry && !(await authority.canGrant(school, { client }))) {
    throw new SecondaryError(403, 'NO_CREDIT_AUTHORITY', `${code} looks like a Ministry course code. Only a school that can grant Ontario credits may use one. Use a code of your own, or ask for credits in School Settings.`);
  }
  const from = isMinistry ? describe(code) : null;

  const title = text(body.title ?? from?.title, 120);
  if (!title) throw new SecondaryError(400, 'BAD_TITLE', 'Give the course a name.');
  const grade = String(body.grade ?? from?.grade ?? '');
  if (!['9', '10', '11', '12'].includes(grade)) throw new SecondaryError(400, 'BAD_GRADE', 'Choose the grade of the course, 9 to 12.');
  if (from?.grade && from.grade !== grade) throw new SecondaryError(400, 'BAD_GRADE', `${code} is a Grade ${from.grade} course.`);
  const notOffered = gradeProblem(settings, grade);
  if (notOffered) throw new SecondaryError(400, 'GRADE_NOT_OFFERED', notOffered);

  const subjectArea = body.subjectArea ?? from?.subjectArea ?? 'other';
  if (!Object.hasOwn(SUBJECT_AREAS, subjectArea)) throw new SecondaryError(400, 'BAD_SUBJECT', 'Choose a subject from the list.');
  const creditValue = isMinistry ? Number(body.creditValue ?? from.creditValue) : 0;
  // Credits come in halves; co-op can be worth several.
  if (isMinistry && !(creditValue > 0 && creditValue <= 4 && Number.isInteger(creditValue * 2))) throw new SecondaryError(400, 'BAD_CREDIT', 'A course is worth half a credit up to 4 credits, in halves.');
  const hours = body.hours === null || body.hours === undefined || body.hours === '' ? from?.hours ?? null : Number(body.hours);
  if (hours !== null && !(Number.isInteger(hours) && hours >= 1 && hours <= 1000)) throw new SecondaryError(400, 'BAD_HOURS', 'Hours are a whole number.');
  const courseType = from?.courseType ?? null;
  return {
    code, title, grade, courseType, subjectArea, isMinistry, creditValue, hours, online: body.online === true,
    recipe: body.recipe ? normalizeRecipe(body.recipe) : recipeFor({ code, grade, courseType, subjectArea }),
  };
}

const inOneGo = async (fn) => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    if (err.code === '23505' && err.constraint === 'courses_code_key') throw new SecondaryError(409, 'CODE_TAKEN', 'A course with this code is already in your list.');
    throw ruleOf(err) ?? err;
  } finally {
    client.release();
  }
};

async function createCourse(school, body, { userId, schoolYearId }) {
  return inOneGo(async (client) => {
    const c = await readCourse(school, body, client);
    const { rows: [row] } = await client.query(
      `INSERT INTO courses (school, code, title, grade, course_type, subject_area, is_ministry, credit_value, hours, online, recipe, created_by)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING course_id`,
      [school, c.code, c.title, c.grade, c.courseType, c.subjectArea, c.isMinistry, c.creditValue, c.hours, c.online, JSON.stringify(c.recipe), userId]);
    return getCourse(school, row.course_id, schoolYearId, client);
  });
}

// This school year's classes of a course whose final marks aren't locked, and how many have marks in them.
const OPEN_CLASSES = `
  SELECT c.class_id, EXISTS (SELECT 1 FROM assessments a JOIN student_assessments s ON s.assessment_id = a.assessment_id WHERE a.class_id = c.class_id) AS has_marks
    FROM classes c JOIN school_years y ON y.school_year_id = c.school_year_id
   WHERE c.course_id = $1 AND y.is_active
     AND NOT EXISTS (SELECT 1 FROM course_mark_sheets m WHERE m.class_id = c.class_id AND m.role = 'final' AND m.status = 'locked')`;

/**
 * Changes a course. Its code and grade are fixed once a class has used it. A
 * new recipe goes into this year's classes too, which moves their marks, so
 * it is asked about first when any has marks (409 CONFIRM_RECIPE).
 */
async function updateCourse(school, courseId, body, { schoolYearId }) {
  return inOneGo(async (client) => {
    const before = await getCourse(school, courseId, schoolYearId, client);
    const { rows: [lock] } = await client.query('SELECT 1 FROM courses WHERE course_id = $1 FOR UPDATE', [courseId]);
    if (!lock) throw NOT_FOUND();
    const keep = { code: before.code, title: before.title, grade: before.grade, subjectArea: before.subjectArea, creditValue: before.creditValue, hours: before.hours, online: before.online, recipe: before.recipe };
    const given = Object.fromEntries(Object.entries(body).filter(([k, v]) => k in keep && v !== undefined));
    const identity = cleanCode(given.code ?? before.code) !== before.code || String(given.grade ?? before.grade) !== before.grade;
    if (identity && before.taken) throw new SecondaryError(409, 'COURSE_IN_USE', "Classes have used this course, so its code and grade can't change. Add a new course instead.");
    const c = identity || 'creditValue' in given ? await readCourse(school, { ...keep, ...given }, client)
      : { ...(await unchecked({ ...keep, ...given })), courseType: before.courseType, isMinistry: before.isMinistry, creditValue: before.creditValue };

    await client.query(
      `UPDATE courses SET code = $2, title = $3, grade = $4, course_type = $5, subject_area = $6, is_ministry = $7, credit_value = $8,
              hours = $9, online = $10, recipe = $11, updated_at = NOW() WHERE course_id = $1`,
      [courseId, c.code, c.title, c.grade, c.courseType, c.subjectArea, c.isMinistry, c.creditValue, c.hours, c.online, JSON.stringify(c.recipe)]);
    // Students taking it now see the change; a locked mark keeps the course as it was.
    await client.query(
      `UPDATE course_attempts SET code = $2, title = $3, grade = $4, course_type = $5, subject_area = $6, is_ministry = $7, credit_value = $8, online = $9, updated_at = NOW()
        WHERE course_id = $1 AND locked_at IS NULL AND status IN ('enrolled', 'left')`,
      [courseId, c.code, c.title, c.grade, c.courseType, c.subjectArea, c.isMinistry, c.creditValue, c.online]);

    let classesChanged = 0;
    if (!sameRecipe(before.recipe, c.recipe)) {
      const { rows: open } = await client.query(OPEN_CLASSES, [courseId]);
      const marked = open.filter((o) => o.has_marks).length;
      if (marked && body.confirmed !== true) {
        throw new SecondaryError(409, 'CONFIRM_RECIPE', `${marked} ${marked === 1 ? 'class has' : 'classes have'} marks already. Changing how the mark is made up changes those students' marks now.`);
      }
      for (const o of open) await applyRecipe(client, o.class_id, c.recipe, { code: c.code });
      classesChanged = open.length;
    }
    return { before, course: await getCourse(school, courseId, schoolYearId, client), classesChanged };
  });
}

// An edit that leaves the code, grade and credit alone needs no credit
// authority: a school that lost it can still fix a title.
async function unchecked(body) {
  const title = text(body.title, 120);
  if (!title) throw new SecondaryError(400, 'BAD_TITLE', 'Give the course a name.');
  if (!Object.hasOwn(SUBJECT_AREAS, body.subjectArea)) throw new SecondaryError(400, 'BAD_SUBJECT', 'Choose a subject from the list.');
  const hours = body.hours === null || body.hours === '' ? null : Number(body.hours);
  if (hours !== null && !(Number.isInteger(hours) && hours >= 1 && hours <= 1000)) throw new SecondaryError(400, 'BAD_HOURS', 'Hours are a whole number.');
  return { code: body.code, title, grade: body.grade, subjectArea: body.subjectArea, hours, online: body.online === true, recipe: normalizeRecipe(body.recipe) };
}

/** Out of the pickers and back. Its classes and marks stay as they are. */
async function archiveCourse(school, courseId, archived, { schoolYearId }) {
  await getCourse(school, courseId, schoolYearId);
  await db.query('UPDATE courses SET archived_at = CASE WHEN $2 THEN COALESCE(archived_at, NOW()) END, updated_at = NOW() WHERE course_id = $1', [courseId, archived === true]);
  return getCourse(school, courseId, schoolYearId);
}

async function deleteCourse(school, courseId, { schoolYearId }) {
  const course = await getCourse(school, courseId, schoolYearId);
  if (course.taken) throw new SecondaryError(409, 'COURSE_IN_USE', 'Classes have used this course, so it stays on record. Archive it to take it out of the list.');
  await db.query('DELETE FROM courses WHERE course_id = $1', [courseId]);
  return course;
}

/** The Ministry's list for the picker, with what the school may do with it. */
async function catalogue(school, { q, grade }) {
  const allowed = await authority.canGrant(school);
  if (!allowed) return { allowed, courses: [] };
  const { rows } = await db.query('SELECT code FROM courses WHERE school = $1', [school]);
  const have = new Set(rows.map((r) => r.code));
  const settings = await settingsOf(school);
  return {
    allowed,
    courses: searchCourses(q, { grade: grade || null, limit: 60 })
      .filter((c) => !c.grade || !gradeProblem(settings, c.grade)).slice(0, 30)
      .map((c) => ({ ...c, subjectLabel: SUBJECT_AREAS[c.subjectArea], typeLabel: COURSE_TYPES[c.courseType] ?? null, added: have.has(c.code) })),
  };
}

const options = () => ({
  subjects: Object.entries(SUBJECT_AREAS).map(([id, label]) => ({ id, label })),
  recipes: Object.fromEntries(['9', '10', '11', '12'].map((grade) => [grade, recipeFor({ grade, subjectArea: 'other' })])),
});

module.exports = { listCourses, getCourse, createCourse, updateCourse, archiveCourse, deleteCourse, catalogue, options };
