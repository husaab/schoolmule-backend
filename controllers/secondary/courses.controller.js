// controllers/secondary/courses.controller.js: /api/high-school/courses
const audit = require('../../services/audit/auditLog');
const courses = require('../../services/secondary/courses');
const { answer } = require('./answer');

const at = (req) => ({ userId: req.user.userId, schoolYearId: req.schoolYear?.schoolYearId ?? null });
const note = (req, course, action, summary, changes) => audit.record({
  ...audit.actorOf(req), action: `high_school.course_${action}`, entityType: 'course', entityId: course.courseId, summary, changes,
});

const LABELS = { code: 'Code', title: 'Name', grade: 'Grade', subjectArea: 'Subject', creditValue: 'Credit', hours: 'Hours', online: 'Online' };
const PART_LABELS = { classwork: 'Classwork', exam: 'Exam', task: 'Culminating task', literacy: 'Financial literacy', attendance: 'Attendance and participation' };
const changesOf = (before, after) => [
  ...Object.keys(LABELS).filter((k) => before[k] !== after[k]).map((k) => ({ key: k, label: LABELS[k], before: before[k], after: after[k] })),
  ...Object.keys(PART_LABELS).filter((k) => (before.recipe[k] ?? 0) !== (after.recipe[k] ?? 0))
    .map((k) => ({ key: `recipe.${k}`, label: `${PART_LABELS[k]} (%)`, before: before.recipe[k] ?? 0, after: after.recipe[k] ?? 0 })),
];

// GET /courses
const list = answer('load the courses', async (req) => ({ courses: await courses.listCourses(req.user.school, at(req).schoolYearId), ...courses.options() }));

// GET /courses/catalogue?q=&grade=
const catalogue = answer("load the Ministry's courses", (req) => courses.catalogue(req.user.school, { q: req.query.q, grade: req.query.grade }));

// POST /courses { code, title?, grade?, subjectArea?, creditValue?, hours?, online?, recipe? }
const create = answer('add the course', async (req) => {
  const course = await courses.createCourse(req.user.school, req.body ?? {}, at(req));
  await note(req, course, 'add', `Added the course ${course.code} ${course.title}`);
  return course;
}, { status: 201 });

// PATCH /courses/:courseId { any of the above, confirmed? }
const update = answer('save the course', async (req) => {
  const { before, course, classesChanged } = await courses.updateCourse(req.user.school, req.params.courseId, req.body ?? {}, at(req));
  const changes = changesOf(before, course);
  if (changes.length) await note(req, course, 'change', `Changed the course ${course.code}`, changes);
  return { ...course, classesChanged };
});

// PUT /courses/:courseId/archived { archived }
const archive = answer('save the course', async (req) => {
  const archived = req.body?.archived === true;
  const course = await courses.archiveCourse(req.user.school, req.params.courseId, archived, at(req));
  await note(req, course, 'archive', `${archived ? 'Archived' : 'Brought back'} the course ${course.code}`);
  return course;
});

// DELETE /courses/:courseId
const remove = answer('delete the course', async (req) => {
  const course = await courses.deleteCourse(req.user.school, req.params.courseId, at(req));
  await note(req, course, 'delete', `Deleted the course ${course.code} ${course.title}`);
  return { deleted: true };
});

module.exports = { list, catalogue, create, update, archive, remove };
