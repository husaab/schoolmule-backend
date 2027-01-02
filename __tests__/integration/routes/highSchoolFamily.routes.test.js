// What a family sees of high school: credits only once they were sent (or as
// the school chose), course comments, report cards by period, classes missed.
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { highSchool, SCHOOL, SKILLS } = require('../setup/highSchool');

const PARENT = '550e8400-e29b-41d4-a716-446655440020';
const STRANGER = '550e8400-e29b-41d4-a716-446655440021';
const LOGIN = '550e8400-e29b-41d4-a716-446655440022';

let hs;
let student;
const as = (userId, role) => (path) => authenticatedRequest('get', path, { userId, role, roles: [role], email: `${userId}@example.test`, username: 'Test Person', school: SCHOOL });
const parent = as(PARENT, 'PARENT');
const family = async (studentId = student) => (await parent(`/api/parent-portal/students/${studentId}/high-school`).expect(200)).body.data;
const settings = (more) => hs.admin('put', '/api/high-school/settings', { enabled: true, topGrade: '12', ...more }).expect(200);
const link = (studentId) => hs.pool.query(
  "INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Test Parent', 'parent@example.test', 'Mother', $3)", [studentId, PARENT, SCHOOL]);
const send = (studentId, term) => hs.pool.query(
  `INSERT INTO report_cards (student_id, term, student_name, grade, file_path, school, generated_at, email_sent, email_sent_at)
   VALUES ($1, $2, 'Sam Example', '11', $3, $4, NOW(), true, NOW())
   ON CONFLICT (student_id, term) DO UPDATE SET generated_at = NOW(), email_sent_at = NOW()`, [studentId, term, `x/${studentId}/${term}.pdf`, SCHOOL]);

beforeAll(() => { getApp(); });
beforeEach(async () => {
  hs = await highSchool();
  for (const [id, role] of [[PARENT, 'PARENT'], [STRANGER, 'PARENT'], [LOGIN, 'STUDENT']]) {
    await hs.pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1::uuid, $1::text || '@example.test', $1::text, '!', 'Test', 'Person', $2, $3, true, true)`, [id, SCHOOL, role]);
  }
  student = await hs.student('Sam Example', '11');
  await link(student);
});

describe('credits and progress', () => {
  let cls;
  beforeEach(async () => {
    cls = await hs.course('ENG3U');
    await hs.enroll(cls, student);
    await hs.lock(cls, 'Semester 1 Midterm', { [student]: 70 });
    await hs.lock(cls, 'Semester 1 Final', { [student]: 72 });
  });

  it('shows a final mark and its credit once that report card was sent, not before', async () => {
    await send(student, 'Semester 1 Midterm');
    const before = await family();
    expect(before).toMatchObject({ grantsCredits: true, progress: { credits: { earned: 0 } } });
    expect(before.attempts).toEqual([expect.objectContaining({ code: 'ENG3U', status: 'enrolled', mark: null, creditEarned: 0, markToCome: true })]);
    await send(student, 'Semester 1 Final');
    const after = await family();
    expect(after.progress.credits.earned).toBe(1);
    expect(after.attempts).toEqual([expect.objectContaining({ status: 'completed', mark: 72, creditEarned: 1, markToCome: false })]);
  });

  it('shows it once the school year is over, sent or not', async () => {
    await hs.pool.query("UPDATE school_years SET is_active = false, start_date = '2024-09-01', end_date = '2025-06-30' WHERE school_year_id = $1", [hs.yearId]);
    await hs.pool.query("INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active) SELECT school, school_id, '2099-2100', '2099-09-01', '2100-06-30', true FROM school_years WHERE school_year_id = $1", [hs.yearId]);
    const { familyRecord } = require('../../../services/secondary/family');
    expect((await familyRecord(SCHOOL, student)).attempts[0]).toMatchObject({ mark: 72, markToCome: false });
  });

  it('waits again for a mark corrected since, until the new report card was sent', async () => {
    await send(student, 'Semester 1 Final');
    const { result_id: id } = await hs.one('SELECT r.result_id FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id WHERE m.role = $1', ['final']);
    await hs.admin('patch', `/api/high-school/results/${id}`, { mark: 91, reason: 'The exam was added up wrong' }).expect(200);
    expect((await family()).attempts[0]).toMatchObject({ mark: null, creditEarned: 0, markToCome: true });
    await send(student, 'Semester 1 Final');
    expect((await family()).attempts[0]).toMatchObject({ mark: 91, creditEarned: 1, markToCome: false });
  });

  it('holds back the mark of a withdrawal the same way', async () => {
    const other = await hs.course('MCR3U');
    await hs.enroll(other, student);
    const { attempt_id: id } = await hs.attempt(other, student);
    await hs.pool.query("UPDATE course_attempts SET status = 'left', ended_on = '2026-11-01' WHERE attempt_id = $1", [id]);
    await hs.admin('put', `/api/high-school/students/${student}/record/courses/${id}/leaving`, { as: 'withdrawn', mark: 38 }).expect(200);
    const seen = async () => (await family()).attempts.find((a) => a.code === 'MCR3U');
    expect(await seen()).toMatchObject({ status: 'withdrawn', mark: null, markToCome: false });
    await send(student, 'Semester 1 Final');
    expect(await seen()).toMatchObject({ status: 'withdrawn', mark: 38 });
  });

  it('is not shown to someone linked only to an earlier year of the child', async () => {
    await settings({ familiesSee: 'locked' });
    await hs.pool.query("INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active) SELECT school, school_id, '2019-2020', '2019-09-01', '2020-06-30', false FROM school_years WHERE school_year_id = $1", [hs.yearId]);
    const { student_id: earlier } = await hs.one(
      `INSERT INTO students_all (name, school, grade, school_year_id) SELECT name, school, '10', (SELECT school_year_id FROM school_years WHERE label = '2019-2020' AND school = $2) FROM students_all WHERE student_id = $1 RETURNING student_id`, [student, SCHOOL]);
    await hs.pool.query('UPDATE students_all SET previous_student_id = $1 WHERE student_id = $2', [earlier, student]);
    await hs.pool.query('SELECT secondary_record_of($1)', [earlier]);
    await link(earlier);
    expect((await family(earlier)).attempts).toHaveLength(1);
    await hs.pool.query('DELETE FROM parent_students WHERE student_id = $1', [student]);
    expect(await family(earlier)).toBeNull();
  });

  it('follows the school’s choice: as soon as it is locked, or never', async () => {
    expect((await hs.admin('get', '/api/high-school/settings')).body.data.familiesSee).toBe('emailed');
    await settings({ familiesSee: 'locked' });
    expect((await family()).attempts[0]).toMatchObject({ mark: 72, markToCome: false });
    // An app from before this choice saves without it, and changes nothing.
    await settings();
    expect((await hs.admin('get', '/api/high-school/settings')).body.data.familiesSee).toBe('locked');
    await settings({ familiesSee: 'never' });
    expect(await family()).toBeNull();
    await hs.admin('put', '/api/high-school/settings', { enabled: true, topGrade: '12', familiesSee: 'always' }).expect(400);
  });

  it('keeps the office’s own notes to the office, and courses nobody has decided about', async () => {
    const other = await hs.course('MCR3U');
    await hs.enroll(other, student);
    const { attempt_id: attemptId } = await hs.attempt(other, student);
    await hs.pool.query("UPDATE course_attempts SET status = 'left', ended_on = '2026-11-01' WHERE attempt_id = $1", [attemptId]);
    await hs.admin('patch', `/api/high-school/students/${student}/record`, { notes: 'Only for the office' }).expect(200);
    await settings({ familiesSee: 'locked' });
    const seen = await family();
    expect(seen.attempts.map((a) => a.code)).toEqual(['ENG3U']);
    expect(JSON.stringify(seen)).not.toMatch(/Only for the office|corrections|undecided|legal/i);
  });

  it('is only for the child’s own family, and the same for the student', async () => {
    await as(STRANGER, 'PARENT')(`/api/parent-portal/students/${student}/high-school`).expect(403);
    await hs.pool.query('INSERT INTO school_classroom_settings (school, enabled, login_from_grade) VALUES ($1, TRUE, $2)', [SCHOOL, '9']);
    await hs.pool.query('INSERT INTO student_account_links (user_id, student_id, school_year_id) VALUES ($1, $2, $3)', [LOGIN, student, hs.yearId]);
    await hs.pool.query('INSERT INTO student_accounts (user_id, school, consent_at) VALUES ($1, $2, NOW())', [LOGIN, SCHOOL]);
    await send(student, 'Semester 1 Final');
    const res = await as(LOGIN, 'STUDENT')('/api/student/high-school').expect(200);
    expect(res.body.data).toEqual(await family());
  });
});

it('lists report cards and comments by reporting period, once sent', async () => {
  const cls = await hs.course('ENG3U');
  await hs.enroll(cls, student);
  await hs.lock(cls, 'Semester 1 Midterm', { [student]: 70 });
  const feedback = async () => (await parent(`/api/parent-portal/students/${student}/feedback`).expect(200)).body.data.reportCardFeedback;
  const cards = async () => (await parent(`/api/parent-portal/students/${student}/report-cards`).expect(200)).body.data;
  expect([await feedback(), await cards()]).toEqual([[], []]);
  await send(student, 'Semester 1 Midterm');
  expect(await feedback()).toEqual([expect.objectContaining({
    subject: expect.stringContaining('ENG3U'), term: 'Semester 1 Midterm', teacherName: 'Ms. Test Teacher', comment: 'Works with care.', skills: SKILLS, workHabits: null,
  })]);
  expect(await cards()).toEqual([expect.objectContaining({ term: 'Semester 1 Midterm' })]);
  // Printed again since it was sent: the new file waits for its own email.
  await hs.pool.query("UPDATE report_cards SET generated_at = NOW() + interval '1 minute' WHERE student_id = $1", [student]);
  expect(await cards()).toEqual([]);
});

it('counts classes missed in each course', async () => {
  const cls = await hs.course('ENG3U');
  await hs.enroll(cls, student);
  for (const [day, status] of [['2026-09-08', 'ABSENT'], ['2026-09-09', 'LATE'], ['2026-09-10', 'PRESENT'], ['2026-12-01', 'ABSENT']]) {
    await hs.pool.query('INSERT INTO class_attendance (class_id, student_id, attendance_date, status) VALUES ($1, $2, $3, $4)', [cls, student, day, status]);
  }
  const { body: { data } } = await parent(`/api/parent-portal/students/${student}/attendance?from=2026-09-01&to=2026-09-30`).expect(200);
  expect(data.byCourse).toEqual([{ classId: cls, code: 'ENG3U', title: expect.any(String), missed: 1, late: 1, total: 3 }]);
});

it('a school that can’t grant credits shows courses and marks, with no diploma to count toward', async () => {
  await hs.pool.query('DELETE FROM school_credit_authority');
  const cls = await hs.course({ code: 'MATH11', title: 'Mathematics', grade: '11' });
  await hs.enroll(cls, student);
  await hs.lock(cls, 'Semester 1 Final', { [student]: 81 });
  await settings({ familiesSee: 'locked' });
  expect(await family()).toMatchObject({ grantsCredits: false, attempts: [{ code: 'MATH11', status: 'completed', mark: 81, creditEarned: 0 }] });
  expect((await hs.admin('get', `/api/high-school/students/${student}/record`).expect(200)).body.data.grantsCredits).toBe(false);
});

it('a JK to Grade 8 child sees exactly what they did before', async () => {
  const younger = await hs.student('Ali Example', '4');
  await link(younger);
  expect(await family(younger)).toBeNull();
  const attendance = (await parent(`/api/parent-portal/students/${younger}/attendance?from=2026-09-01&to=2026-09-30`).expect(200)).body.data;
  expect(Object.keys(attendance).sort()).toEqual(['days', 'from', 'studentId', 'summary', 'to']);
  const feedback = (await parent(`/api/parent-portal/students/${younger}/feedback`).expect(200)).body.data;
  expect(feedback).toEqual({ studentId: younger, progressFeedback: [], reportCardFeedback: [], progressReports: [] });
});
