// controllers/secondary/marks.controller.js: reporting periods, and the marks
// teachers submit for them and the office locks (/api/high-school).
const audit = require('../../services/audit/auditLog');
const periods = require('../../services/secondary/periods');
const sheets = require('../../services/secondary/markSheets');
const { marksStatus } = require('../../services/secondary/reportCards');
const { can } = require('../../services/access/access');
const { answer } = require('./answer');

const OFFICE = 'high_school_records';
const isOffice = (req) => can(req, OFFICE);
const yearOf = (req) => req.schoolYear?.schoolYearId ?? null;
const note = (req, action, entityType, entityId, summary, changes) => audit.record({ ...audit.actorOf(req), action: `high_school.${action}`, entityType, entityId, summary, changes });

// GET /reporting-periods
const listPeriods = answer('load the reporting periods', async (req) => ({ periods: await periods.listPeriods(req.user.school, yearOf(req)) }));

// POST /reporting-periods { name, termId, startsOn, endsOn, issuedOn, semesterRole, fullYearRole }
const createPeriod = answer('add the reporting period', async (req) => {
  const period = await periods.createPeriod(req.user.school, yearOf(req), req.body ?? {});
  await note(req, 'period_add', 'reporting_period', period.periodId, `Added the reporting period ${period.name}`);
  return period;
}, { status: 201 });

// POST /reporting-periods/from-terms
const makePeriods = answer('make the reporting periods', async (req) => {
  const made = await periods.makePeriods(req.user.school, yearOf(req));
  await note(req, 'period_add', 'reporting_period', null, `Made ${made.length} reporting periods from the year's terms`);
  return { periods: made };
}, { status: 201 });

const LABELS = { name: 'Name', termName: 'Term', startsOn: 'First day', endsOn: 'Last day', issuedOn: 'Report cards go home', semesterRole: 'Semester courses', fullYearRole: 'Full-year courses' };
// PATCH /reporting-periods/:periodId
const updatePeriod = answer('save the reporting period', async (req) => {
  const { before, period } = await periods.updatePeriod(req.user.school, req.params.periodId, req.body ?? {});
  const changes = Object.keys(LABELS).filter((k) => before[k] !== period[k]).map((k) => ({ key: k, label: LABELS[k], before: before[k], after: period[k] }));
  if (changes.length) await note(req, 'period_change', 'reporting_period', period.periodId, `Changed the reporting period ${period.name}`, changes);
  return period;
});

// DELETE /reporting-periods/:periodId
const deletePeriod = answer('delete the reporting period', async (req) => {
  const period = await periods.deletePeriod(req.user.school, req.params.periodId);
  await note(req, 'period_delete', 'reporting_period', period.periodId, `Deleted the reporting period ${period.name}`);
  return { deleted: true };
});

// GET /reporting-periods/:periodId/classes: the office, and whoever sets the periods, see every class and how far it is; a teacher their own
const classes = answer('load the classes', (req) => sheets.classesIn(req.user.school, req.params.periodId, { teacherId: can(req, 'school_setup') ? null : req.user.userId }));

const at = (req) => [req.user.school, req.params.classId, req.params.periodId];
const named = (sheet) => `${sheet.class.code} (${sheet.class.teacherName}), ${sheet.period.name}`;

// GET /classes/:classId/marks/:periodId
const getSheet = answer('load the marks', (req) => sheets.getSheet(...at(req)));

// PUT /classes/:classId/marks/:periodId { students: [{ attemptId, mark?, markCode?, skills?, comment?, esl?, iep? }] }
const saveEntries = answer('save the marks', (req) => sheets.saveEntries(...at(req), req.body?.students, { userId: req.user.userId, office: isOffice(req) }));

// POST /classes/:classId/marks/:periodId/submit
const submit = answer('submit the marks', async (req) => {
  const sheet = await sheets.submit(...at(req), req.user.userId);
  await note(req, 'marks_submit', 'class', req.params.classId, `Submitted marks: ${named(sheet)}`);
  return sheet;
});

// POST /classes/:classId/marks/:periodId/reopen { note? }: a teacher takes them back, the office returns them
const reopen = answer('reopen the marks', async (req) => {
  const sheet = await sheets.reopen(...at(req), { userId: req.user.userId, note: isOffice(req) ? req.body?.note : null });
  await note(req, 'marks_reopen', 'class', req.params.classId, `Reopened marks: ${named(sheet)}`);
  return sheet;
});

// POST /classes/:classId/marks/:periodId/lock
const lock = answer('lock the marks', async (req) => {
  const sheet = await sheets.lock(...at(req), req.user.userId);
  await note(req, 'marks_lock', 'class', req.params.classId, `Locked ${sheet.period.role} marks: ${named(sheet)}`);
  return sheet;
});

// POST /classes/:classId/marks/:periodId/late { attemptId, mark?, markCode?, skills, comment?, esl?, iep? }: someone not on a locked sheet
const addLate = answer('add the marks', async (req) => {
  const sheet = await sheets.addLate(...at(req), req.body ?? {}, req.user.userId);
  await note(req, 'marks_add_late', 'course_attempt', req.body.attemptId, `Added one student's marks to a locked sheet: ${named(sheet)}`);
  return sheet;
});

// PATCH /results/:resultId { reason, mark?, skills?, comment? }
const correct = answer('correct the mark', async (req) => {
  const { classId, periodId, attemptId } = await sheets.correct(req.user.school, req.params.resultId, req.body, req.user.userId);
  await note(req, 'mark_correct', 'course_attempt', attemptId, 'Corrected a locked mark');
  return sheets.getSheet(req.user.school, classId, periodId);
});

/** GET /high-school/reporting-periods/:periodId/report-cards: whose marks are all locked, for the Report Cards page. */
const reportCards = answer('load the report cards', async (req) => ({ students: await marksStatus(req.user.school, req.params.periodId) }));

module.exports = { reportCards, OFFICE, listPeriods, createPeriod, makePeriods, updatePeriod, deletePeriod, classes, getSheet, saveEntries, submit, reopen, lock, addLate, correct };
