#!/usr/bin/env node
// scripts/seed/playground/highSchool.js
//
// Adds a small high school to the PLAYGROUND test school, through the app's
// own routes: the switch, courses, Grade 9 and 11 students, classes with
// marked work, reporting periods and midterm marks. Every person is made up.
// Nothing is added twice; it stops if the school has Grade 9 students.
//
//   node scripts/seed/playground/highSchool.js http://localhost:4320/api
//
// The right to grant credits is the platform owner's to confirm (Observe →
// Schools), so without it the script stops after the switch and says so.

const C = require('./content');

const BASE = (process.argv[2] || 'http://127.0.0.1:4320/api').replace(/\/$/, '');
let token = null;
async function call(method, path, body) {
  const res = await fetch(`${BASE}${path}`, {
    method, headers: { 'Content-Type': 'application/json', ...(token && { Authorization: `Bearer ${token}` }) }, ...(body && { body: JSON.stringify(body) }),
  });
  const json = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(`${method} ${path}: ${res.status} ${json.code ?? ''} ${json.message ?? ''}`), { body: json });
  return json.data;
}

const STUDENTS = {
  9: ['Ayman Haddad', 'Dalia Qureshi', 'Elias Farah', 'Hana Siddiqui', 'Idris Malik', 'Jenna Rahim', 'Kamal Aziz', 'Leen Sabbagh'],
  11: ['Yara Haddad', 'Sami Darwish', 'Noor Kassem', 'Rami Odeh', 'Tala Mansour', 'Zayd Hashemi'],
};
// code, the teacher's last name, term, the whole year?
const CLASSES = [
  ['ENL1W', 'Dubois', 0], ['MTH1W', 'Saleh', 0], ['SNC1W', 'Farouk', 1], ['CGC1W', 'Kassem', 1], ['PPL1O', 'Okafor', 0, true],
  ['ENG3U', 'Dubois', 0], ['MCR3U', 'Saleh', 0], ['SBI3U', 'Farouk', 0], ['HSP3U', 'Kassem', 1],
];
const WORK = [['Unit 1 quiz', 20], ['Essay', 50], ['Unit 2 test', 40]];
const SKILLS = ['responsibility', 'organization', 'independentWork', 'collaboration', 'initiative', 'selfRegulation'];
const COMMENTS = ['Reads closely and backs up ideas with the text. Next, plan longer pieces before writing.', 'Solid work on the unit tests. Showing every step will lift the next one.', 'Joins in well and asks good questions. Keep notes up to date between classes.'];

(async () => {
  token = (await call('POST', '/auth/login', { email: `admin@${C.DOMAIN}`, password: C.PASSWORD })).token;
  const settings = await call('PUT', '/high-school/settings', { enabled: true, topGrade: '12', ministrySchoolNumber: '999999' });
  if (!settings.credits.granted) throw new Error('The switch is on. Now confirm in Observe → Schools that PLAYGROUND can grant credits, and run this again.');
  const list = await call('GET', '/students');
  if (list.some((s) => String(s.grade) === '9')) throw new Error('PLAYGROUND already has Grade 9 students. Nothing was added.');

  const terms = (await call('GET', '/terms?school=PLAYGROUND')).filter((t) => t.academicYear === C.YEAR_LABEL).sort((a, b) => (a.startDate < b.startDate ? -1 : 1));
  const teachers = await call('GET', '/users');
  const teacherOf = (last) => teachers.find((u) => `${u.fullName ?? `${u.firstName} ${u.lastName}`}`.trim().endsWith(last));

  const students = {};
  for (const [grade, names] of Object.entries(STUDENTS)) {
    students[grade] = [];
    for (const name of names) students[grade].push((await call('POST', '/students', { name, grade })).studentId);
  }
  console.log(`${students[9].length} Grade 9 and ${students[11].length} Grade 11 students`);

  const midterms = [];
  for (const [n, [code, last, term, year]] of CLASSES.entries()) {
    const course = await call('POST', '/high-school/courses', { code });
    const teacher = teacherOf(last);
    const made = await call('POST', '/classes', {
      courseId: course.courseId, courseSpan: year ? 'full_year' : 'semester', grade: course.grade, subject: course.title, teacherId: teacher.userId,
      teacherName: teacher.fullName ?? `${teacher.firstName} ${teacher.lastName}`, termId: terms[term].termId, termName: terms[term].name,
    });
    await call('POST', `/classes/${made.classId}/students/bulk`, { studentIds: students[course.grade] });
    if (term === 1) continue;
    const scores = [];
    for (const [w, [name, maxScore]] of WORK.entries()) {
      const work = await call('POST', '/assessments', { classId: made.classId, name, maxScore });
      const { assessmentId } = Array.isArray(work) ? work[0] : work;
      students[course.grade].forEach((studentId, s) => scores.push({ studentId, assessmentId, score: Math.round(maxScore * (0.62 + ((s * 7 + w * 5 + n * 3) % 36) / 100)) }));
    }
    await call('POST', `/studentAssessments/classes/${made.classId}/scores`, { scores });
    midterms.push([made.classId, n]);
  }
  console.log(`${CLASSES.length} classes`);

  const { periods } = await call('POST', '/high-school/reporting-periods/from-terms').then(() => call('GET', '/high-school/reporting-periods'));
  const midterm = periods[0];
  for (const [classId, n] of midterms.slice(0, 4)) {
    const sheet = await call('GET', `/high-school/classes/${classId}/marks/${midterm.periodId}`);
    await call('PUT', `/high-school/classes/${classId}/marks/${midterm.periodId}`, {
      students: sheet.students.map((s, i) => ({
        attemptId: s.attemptId, comment: COMMENTS[(i + n) % COMMENTS.length], absences: i % 4, lates: i % 3,
        skills: Object.fromEntries(SKILLS.map((k, j) => [k, ['E', 'G', 'G', 'S', 'G', 'E', 'N'][(i + j + n) % 7]])),
      })),
    });
    if (n !== 1) await call('POST', `/high-school/classes/${classId}/marks/${midterm.periodId}/submit`);
  }
  console.log(`${periods.length} reporting periods, ${midterm.name} marks entered`);

  // Yara (Grade 11) came from another Ontario school with these.
  const yara = students[11][0];
  for (const [code, mark, completedOn, credits] of [
    ['ENL1W', 81, '2025-01-30'], ['MTH1W', 74, '2025-01-30'], ['SNC1W', 78, '2025-06-25'], ['CGC1W', 85, '2025-06-25'], ['FSF1D', 72, '2025-06-25'], ['PPL1O', 88, '2025-06-25'],
    ['ENG2D', 83, '2026-01-30'], ['MPM2D', 70, '2026-01-30'], ['SNC2D', 76, '2026-06-25'], ['CHC2D', 79, '2026-06-25'], ['GLC2O', 90, '2026-06-25', 0.5], ['CHV2O', 84, '2026-06-25', 0.5], ['AVI2O', 91, '2026-06-25'],
  ]) await call('POST', `/high-school/students/${yara}/record/prior`, { source: 'transfer', code, mark, completedOn, otherSchool: 'Example Secondary School', ...(credits && { credits }) });
  for (const h of [{ doneOn: '2025-11-15', hours: 12, activity: 'Sorted donations', organization: 'Neighbourhood food bank' }, { doneOn: '2026-07-20', hours: 9.5, activity: 'Helped at summer reading club', organization: 'Public library' }]) await call('POST', `/high-school/students/${yara}/record/hours`, h);
  await call('PUT', `/high-school/students/${yara}/record/requirements/literacy`, { how: 'test', metOn: '2026-04-10' });
  await call('PATCH', `/high-school/students/${yara}/record`, { legalLastName: 'Haddad', legalFirstNames: 'Yara', grade9Year: 2024, enteredOn: '2026-09-08' });
  console.log('One Grade 11 record with credits from another school');
})().catch((err) => { console.error(err.message, JSON.stringify(err.body?.data ?? '').slice(0, 400)); process.exit(1); });
