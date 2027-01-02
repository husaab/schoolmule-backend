// services/reportEngine/data/highSchool.js
//
// ReportData for Grades 9 to 12. `term` is the name of a reporting period, and
// the card prints that period's locked marks: courses, not subjects, and the
// diploma page when a course ended with it. Nothing here is worked out again
// from the gradebook; services/secondary keeps what was locked.

const { PERSON_NAME } = require('../../../queries/personName');
const authority = require('../../secondary/creditAuthority');
const { listPeriods } = require('../../secondary/periods');
const { coursesOf, periodNamed } = require('../../secondary/reportCards');
const { readRecord } = require('../../secondary/record');
const { CREDITS, progress } = require('../../secondary/diploma');
const { ReportSkip, NO_PROGRESS_REPORT } = require('./errors');
const { loadDaysAbsent, loadSchool, loadAssets } = require('./common');
const { formatSchoolYearLabel, generatedDateToday, gradeLabel, gradeNumber, gradeText, splitName, text } = require('./format');

/** The diploma page's rows, in the Ministry's order: a row is one requirement or several that it counts together. */
const ROWS = {
  2024: [
    ['english', 'English (1 credit per grade)', ['english_9', 'english_10', 'english_11', 'english_12']],
    ['math', 'Mathematics (Grade 9, Grade 10, and 1 credit in Grade 11 or 12)', ['math_9', 'math_10', 'math_senior']],
    ['science', 'Science', ['science']],
    ['tech', 'Technological education (1 credit in Grade 9 or 10)', ['tech']],
    ['history', 'Canadian history (Grade 10)', ['history']],
    ['geography', 'Canadian geography (Grade 9)', ['geography']],
    ['arts', 'The arts', ['arts']],
    ['health_pe', 'Health and physical education', ['health_pe']],
    ['french', 'French as a second language', ['french']],
    ['civics', 'Civics and citizenship', ['civics']],
    ['careers', 'Career studies', ['careers']],
    ['stem', 'STEM-related course group', ['stem'], 'Business studies, computer studies, cooperative education, mathematics, science or technological education'],
  ],
  1999: [
    ['english', 'English (1 credit per grade)', ['english_9', 'english_10', 'english_11', 'english_12']],
    ['math', 'Mathematics (at least 1 credit in Grade 11 or 12)', ['math_senior', 'math']],
    ['science', 'Science', ['science']],
    ['history', 'Canadian history (Grade 10)', ['history']],
    ['geography', 'Canadian geography (Grade 9)', ['geography']],
    ['arts', 'The arts', ['arts']],
    ['health_pe', 'Health and physical education', ['health_pe']],
    ['french', 'French as a second language', ['french']],
    ['careers', 'Career studies', ['careers']],
    ['civics', 'Civics and citizenship', ['civics']],
    ['group_1', 'Group 1', ['group_1'], 'English, French, another language, social sciences and the humanities, Canadian and world studies, guidance and career education, or cooperative education'],
    ['group_2', 'Group 2', ['group_2'], 'Health and physical education, the arts, business studies, French, or cooperative education'],
    ['group_3', 'Group 3', ['group_3'], 'Science (Grade 11 or 12), technological education, French, computer studies, or cooperative education'],
  ],
};
const STUDENT_YEAR = 'SELECT s.school_year_id, y.label FROM students_all s LEFT JOIN school_years y ON y.school_year_id = s.school_year_id WHERE s.student_id = $1';
const sum = (list, of) => Math.round(list.reduce((n, x) => n + of(x), 0) * 100) / 100;
const shown = (n) => (n > 0 ? String(n) : '');

/**
 * What the student has toward the diploma at the end of a period. "Earned this
 * report" is what the courses ending on this card added to it, so it is nothing
 * for a course the student already had the credit for.
 * @param {object} record     services/secondary/record.js readRecord
 * @param {object} period
 * @param {Set<string>} here  the attempts that end with this report
 */
function graduationOf(record, period, here) {
  const by = (d) => !d || d <= period.endsOn;
  // This card's courses come after anything else earned the same day.
  const attempts = record.attempts.filter((a) => a.creditEarned > 0 && by(a.completedOn)).map((a) => (here.has(a.attemptId) ? { ...a, completedOn: `${period.endsOn}~` } : a));
  const hours = record.hours.filter((h) => by(h.doneOn));
  const requirements = Object.fromEntries(Object.entries(record.requirements).filter(([, r]) => by(r.metOn)));
  const year = record.record.grade9Year;
  const progressOf = (list) => {
    const p = progress({ grade9Year: year, attempts: list, hours: sum(hours, (h) => h.hours), hoursNeeded: record.record.hoursRequired, requirements });
    const compulsory = p.rules ? p.rules.compulsory - p.compulsory.left : 0;
    return { ...p, slots: new Map(p.compulsory.slots.map((s) => [s.id, s])), done: { compulsory, optional: p.credits.earned - compulsory, total: p.credits.earned, online: sum(list.filter((a) => a.online), (a) => a.creditEarned) } };
  };
  const p = progressOf(attempts);
  const before = progressOf(attempts.filter((a) => !here.has(a.attemptId)));
  if (!p.rules) return null;

  const earnedOf = (at, ids) => sum(ids, (id) => at.slots.get(id).earned);
  const rows = ROWS[p.rules.from].map(([key, label, ids, note]) => {
    const toDate = earnedOf(p, ids);
    return { key, label, ...(note && { note }), needed: String(sum(ids, (id) => p.slots.get(id).needed)), earned: shown(toDate - earnedOf(before, ids)), toDate: shown(toDate) };
  });
  const granted = p.compulsory.granted;
  if (granted) rows.push({ key: 'granted', label: 'Compulsory credits granted as equivalent', needed: '', earned: '', toDate: String(granted) });

  const total = (key, label, needed, earned, toDate) => ({ key, label, bold: true, needed: String(needed), earned: String(earned), toDate: String(toDate) });
  const credits = (key, label, needed) => total(key, label, needed, p.done[key] - before.done[key], p.done[key]);
  const other = Object.fromEntries(p.other.map((o) => [o.id, o]));
  const excused = { online: ['opted_out'], financial_literacy: ['not_required'] };
  const notApplicable = (id) => !other[id] || excused[id].includes(requirements[id]?.how);

  return {
    rules: p.rules.label,
    rows: [
      credits('compulsory', 'Compulsory Credits', p.rules.compulsory),
      ...rows,
      credits('optional', 'Optional Credits', CREDITS - p.rules.compulsory),
      credits('total', 'Total Credits Required for Graduation', CREDITS),
      total('hours', 'Community Involvement', `${other.hours.needed} hours`, sum(hours.filter((h) => h.doneOn >= period.startsOn), (h) => h.hours), other.hours.done),
      { ...total('online', 'Online Learning Graduation Requirement', notApplicable('online') ? '' : 2, notApplicable('online') ? '' : shown(p.done.online - before.done.online), notApplicable('online') ? '' : other.online.how ?? shown(other.online.done)), notApplicable: notApplicable('online') },
      { ...total('literacy', 'Ontario Secondary School Literacy Graduation Requirement', '', '', ''), done: other.literacy.met },
      { ...total('financial_literacy', 'Ontario Financial Literacy Graduation Requirement', '', '', ''), done: Boolean(other.financial_literacy?.met) && !notApplicable('financial_literacy'), notApplicable: notApplicable('financial_literacy') },
    ],
  };
}

/** @throws {ReportSkip} 422 with what to do about it: no such period, marks that aren't locked, no courses */
async function assembleHighSchool({ student, docType, term, reportDate, client, dataVersion }) {
  const say = (message) => new ReportSkip(message, 422);
  if (docType !== 'report_card') throw say(NO_PROGRESS_REPORT);
  const { rows: [year] } = await client.query(STUDENT_YEAR, [student.student_id]);
  const periods = year?.school_year_id ? await listPeriods(student.school, year.school_year_id, client) : [];
  const period = periodNamed(periods, term);
  if (!period) throw say(`“${term}” isn't one of this year's reporting periods. Grades 9 to 12 get a report card for each period set up in Course marks.`);

  const credits = authority.covers(await authority.periodsOf(student.school, client), period.endsOn);
  const { courses, waiting } = await coursesOf(client, { studentId: student.student_id, period, periods, credits });
  if (waiting.length) throw say(`Marks for ${period.name} aren't locked yet in ${waiting.join(', ')}. Lock them in Course marks first.`);
  if (!courses.length) throw say(`No courses are reported for ${student.name} in ${period.name}.`);

  const ending = courses.filter((c) => c.reports.some((r) => r.current && r.final));
  let graduation = null;
  if (credits && ending.length) {
    graduation = graduationOf(await readRecord(client, student.school, student.student_id), period, new Set(ending.map((c) => c.id)));
    if (!graduation) throw say(`The year ${student.name} started Grade 9 decides their diploma requirements. Enter it on the High school tab of their profile.`);
  }
  const school = await loadSchool(client, student.school);
  const { rows: [homeroom] } = student.homeroom_teacher_id ? await client.query(`SELECT ${PERSON_NAME('u')} AS name FROM users u WHERE u.user_id = $1`, [student.homeroom_teacher_id]) : { rows: [] };
  const grade = gradeText(student.grade);

  return {
    dataVersion,
    meta: {
      docType, term: period.name, termNumber: null, termLabel: period.name.toUpperCase(), schoolYear: formatSchoolYearLabel(year.label),
      reportDate: reportDate || period.issuedOn, generatedDate: generatedDateToday(),
    },
    school: school.info,
    assets: await loadAssets(client, school),
    student: {
      id: student.student_id, name: text(student.name), ...splitName(student.name), oen: text(student.oen), grade, gradeLabel: gradeLabel(grade), gradeNumber: gradeNumber(grade),
      homeroomTeacher: text(homeroom?.name), teacherAssistant: '', daysAbsent: await loadDaysAbsent(client, student.student_id),
    },
    subjects: [], skills: [], comments: [], learningSkills: [],
    reporting: { period: period.name, term: text(period.termName), final: ending.length > 0, credits },
    courses, graduation,
    extra: {},
  };
}

module.exports = { assembleHighSchool, graduationOf };
