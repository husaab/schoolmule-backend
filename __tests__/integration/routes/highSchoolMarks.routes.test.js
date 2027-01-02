// Reporting periods and final marks for Grades 9 to 12: a teacher submits, the
// office returns or locks, and a locked final is the student's permanent
// record. Made-up people and schools only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const { authenticatedRequest, getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';
const OTHER = '550e8400-e29b-41d4-a716-446655440011';
const SKILLS = { responsibility: 'G', organization: 'G', independentWork: 'S', collaboration: 'E', initiative: 'G', selfRegulation: 'N' };

describe('Integration: high school marks', () => {
  let pool, yearId, sem1, sem2, classId, final, a, b;
  beforeAll(() => { getApp(); pool = getTestPool(); });

  const admin = (method, url, body) => authenticatedRequest(method, url).send(body);
  const as = (userId) => (method, url, body) => authenticatedRequest(method, url, { userId, email: `${userId}@example.test`, username: 'Test Teacher', role: 'TEACHER', school: SCHOOL }).send(body);
  const teacher = as(TEACHER);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const all = async (sql, params) => (await pool.query(sql, params)).rows;
  const student = async (name) => (await admin('post', '/api/students', { name, grade: '9' }).expect(201)).body.data.studentId;
  const url = (period = final, cls = classId) => `/api/high-school/classes/${cls}/marks/${period}`;
  const periodsOf = async () => (await admin('get', '/api/high-school/reporting-periods').expect(200)).body.data.periods;
  const attemptOf = (studentId) => one('SELECT attempt_id, status, mark, credit_earned::float AS credit, completed_on::text, locked_at IS NOT NULL AS locked FROM course_attempts WHERE student_id = $1', [studentId]);
  /** Marks in every part of the course, so the final has all it needs. */
  const score = async (studentId, value) => {
    await pool.query(
      `INSERT INTO student_assessments (student_id, assessment_id, score, status)
       SELECT $1, a.assessment_id, $3, 'graded' FROM assessments a WHERE a.class_id = $2 AND NOT a.is_parent
       ON CONFLICT (student_id, assessment_id) DO UPDATE SET score = EXCLUDED.score`, [studentId, classId, value]);
  };
  const fill = async (marks) => teacher('put', url(), { students: await Promise.all(Object.entries(marks).map(async ([s, mark]) => ({ attemptId: (await attemptOf(s)).attempt_id, mark, skills: SKILLS, comment: 'Works with care.' }))) });
  const locked = async (marks) => {
    await fill(marks).then((r) => expect(r.status).toBe(200));
    await teacher('post', `${url()}/submit`).expect(200);
    return admin('post', `${url()}/lock`);
  };

  beforeEach(async () => {
    ({ school_year_id: yearId } = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]));
    const { school_id: schoolId } = await one('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]);
    for (const [id, n] of [[TEACHER, 1], [OTHER, 2]]) {
      await pool.query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ($1, $3, 'Test Teacher', '!', 'Test', 'Teacher', $2, 'TEACHER', true, true)`, [id, SCHOOL, `teacher${n}@example.test`]);
    }
    const term = (name, from, to, on) => one(
      `INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id)
       VALUES ($1, $2, $3, $4, $5, '2026-2027', $6, $7) RETURNING term_id`, [SCHOOL, schoolId, name, from, to, on, yearId]);
    ({ term_id: sem1 } = await term('Semester 1', '2026-09-01', '2027-01-31', true));
    ({ term_id: sem2 } = await term('Semester 2', '2027-02-01', '2027-06-30', false));
    await pool.query(`INSERT INTO school_secondary_settings (school, enabled, top_grade) VALUES ($1, true, '12')`, [SCHOOL]);
    await pool.query("INSERT INTO school_credit_authority (school, granted_on) VALUES ($1, '2020-01-01')", [SCHOOL]);
    const { body: { data: course } } = await admin('post', '/api/high-school/courses', { code: 'ENL1W' }).expect(201);
    classId = (await admin('post', '/api/classes', { courseId: course.courseId, grade: '9', subject: 'English', teacherName: 'Test Teacher', teacherId: TEACHER, termId: sem1, termName: 'Semester 1' }).expect(201)).body.data.classId;
    await admin('post', '/api/assessments', { classId, name: 'Essay', maxScore: 100 }).expect(201);
    a = await student('Test Student A');
    b = await student('Test Student B');
    for (const s of [a, b]) await admin('post', `/api/classes/${classId}/students`, { studentId: s }).expect(201);
    await admin('post', '/api/high-school/reporting-periods/from-terms').expect(201);
    final = (await periodsOf()).find((p) => p.name === 'Semester 1 Final').periodId;
  });

  it('makes the periods from the terms, once', async () => {
    expect((await periodsOf()).map((p) => [p.name, p.semesterRole, p.fullYearRole])).toEqual([
      ['Semester 1 Midterm', 'interim', 'interim'], ['Semester 1 Final', 'final', 'interim'], ['Semester 2 Midterm', 'interim', 'none'], ['Semester 2 Final', 'final', 'final']]);
    expect((await admin('post', '/api/high-school/reporting-periods/from-terms')).body.code).toBe('HAS_PERIODS');
  });

  it('adds, changes and deletes a period, with one final a term', async () => {
    const body = { name: 'Extra', termId: sem2, startsOn: '2027-02-01', endsOn: '2027-03-01', issuedOn: '2027-03-08', semesterRole: 'interim', fullYearRole: 'none' };
    const { periodId } = (await admin('post', '/api/high-school/reporting-periods', body).expect(201)).body.data;
    expect((await admin('patch', `/api/high-school/reporting-periods/${periodId}`, { semesterRole: 'final' })).body.message).toBe('This term already has its final report for semester courses.');
    expect((await admin('patch', `/api/high-school/reporting-periods/${periodId}`, { name: 'Progress' }).expect(200)).body.data.name).toBe('Progress');
    await admin('delete', `/api/high-school/reporting-periods/${periodId}`).expect(200);
    expect((await teacher('post', '/api/high-school/reporting-periods', body)).status).toBe(403);
  });

  it('works the mark out from the gradebook, and says what is missing', async () => {
    await score(a, 80);
    const { data } = (await teacher('get', url()).expect(200)).body;
    expect(data).toMatchObject({ status: 'open', period: { role: 'final' }, class: { code: 'ENL1W', creditValue: 1 } });
    expect(data.students.find((s) => s.studentId === a)).toMatchObject({ calculated: 80, mark: 80, waitingFor: [] });
    expect(data.students.find((s) => s.studentId === b)).toMatchObject({ calculated: null, mark: null, waitingFor: ['Classwork', 'Final exam', 'Attendance and participation'] });
    const refused = await teacher('post', `${url()}/submit`);
    expect([refused.status, refused.body.code]).toEqual([409, 'INCOMPLETE']);
    expect(refused.body.data.problems.map((p) => p.message)).toEqual(expect.arrayContaining(['has no mark yet', 'has no learning skills yet']));
  });

  it('follows the gradebook until a mark is typed, and keeps what was submitted', async () => {
    await score(a, 71); await score(b, 60);
    const row = async (s) => (await teacher('get', url()).expect(200)).body.data.students.find((x) => x.studentId === s);
    const save = async (s, entry) => teacher('put', url(), { students: [{ attemptId: (await attemptOf(s)).attempt_id, ...entry }] }).expect(200);
    await save(a, { skills: SKILLS });
    await save(b, { skills: SKILLS, mark: 65 });
    await score(a, 78); await score(b, 61);
    expect([await row(a), await row(b)]).toEqual([expect.objectContaining({ mark: 78, typed: false }), expect.objectContaining({ mark: 65, calculated: 61, typed: true })]);
    await save(b, { mark: null });
    expect(await row(b)).toMatchObject({ mark: 61, typed: false });

    await teacher('post', `${url()}/submit`).expect(200);
    await score(a, 20);
    expect(await row(a)).toMatchObject({ mark: 78, calculated: 78 });
    await teacher('post', `${url()}/reopen`).expect(200);
    expect(await row(a)).toMatchObject({ mark: 20 });
  });

  it('goes to the office, comes back with a note, and is locked as the permanent record', async () => {
    await score(a, 81); await score(b, 42);
    await fill({ [a]: 82, [b]: 42 }).then((r) => expect(r.status).toBe(200));
    await teacher('post', `${url()}/submit`).expect(200);
    expect((await fill({ [a]: 90 })).body.code).toBe('SUBMITTED');
    expect((await teacher('post', `${url()}/lock`)).status).toBe(403);
    const back = (await admin('post', `${url()}/reopen`, { note: 'Check the exam marks.' }).expect(200)).body.data;
    expect(back).toMatchObject({ status: 'open', returnedNote: 'Check the exam marks.' });

    const done = await locked({ [a]: 82, [b]: 42 });
    expect(done.status).toBe(200);
    expect(done.body.data).toMatchObject({ status: 'locked', median: 62 });
    expect(await attemptOf(a)).toMatchObject({ status: 'completed', mark: 82, credit: 1, completed_on: '2027-01-31', locked: true });
    expect(await attemptOf(b)).toMatchObject({ status: 'failed', mark: 42, credit: 0, locked: true });

    // The gradebook moving on, or the class going, changes nothing.
    await score(a, 10);
    expect((await admin('get', url())).body.data.students.find((s) => s.studentId === a)).toMatchObject({ mark: 82, calculated: 81 });
    expect((await fill({ [a]: 50 })).body.code).toBe('MARKS_LOCKED');
    const gone = await admin('delete', `/api/classes/${classId}`);
    expect([gone.status, gone.body.message]).toEqual([409, "This class has report card marks with the office or locked, so it can't be deleted. Archive it instead."]);
  });

  it('corrects a locked mark only with a reason, and keeps what it was', async () => {
    await score(a, 81); await score(b, 48);
    const { body } = await locked({ [a]: 81, [b]: 48 });
    const { resultId } = body.data.students.find((s) => s.studentId === b);
    expect((await admin('patch', `/api/high-school/results/${resultId}`, { mark: 52 })).body.code).toBe('NEED_REASON');
    expect((await teacher('patch', `/api/high-school/results/${resultId}`, { mark: 52, reason: 'Exam re-marked' })).status).toBe(403);
    await admin('patch', `/api/high-school/results/${resultId}`, { mark: 52, reason: 'Exam re-marked' }).expect(200);
    expect(await attemptOf(b)).toMatchObject({ status: 'completed', mark: 52, credit: 1 });
    const seen = async (student) => (await admin('get', `/api/high-school/students/${student}/record`).expect(200)).body.data.attempts[0].markCorrected;
    expect([await seen(a), await seen(b)]).toEqual([false, true]);
    expect(await all('SELECT entity, before, after, reason FROM secondary_revisions ORDER BY revision_id')).toEqual([
      { entity: 'result', before: { mark: 48 }, after: { mark: 52 }, reason: 'Exam re-marked' },
      { entity: 'attempt', before: { mark: 48, status: 'failed', credit_earned: 0 }, after: { mark: 52, status: 'completed', credit_earned: 1 }, reason: 'Exam re-marked' }]);
  });

  it("won't grant a credit the school had no right to grant that day", async () => {
    await score(a, 81); await score(b, 70);
    await pool.query("UPDATE school_credit_authority SET ended_on = '2026-12-31'");
    const refused = await locked({ [a]: 81, [b]: 70 });
    expect([refused.status, refused.body.code]).toEqual([409, 'NO_CREDIT_AUTHORITY']);
    expect(await attemptOf(a)).toMatchObject({ status: 'enrolled', locked: false });
  });

  it('accepts an excused exam, and prints the attendance it counted', async () => {
    await score(a, 81); await score(b, 70);
    await pool.query("UPDATE student_assessments s SET status = 'excused', score = NULL FROM assessments w WHERE w.assessment_id = s.assessment_id AND w.name = 'Final exam' AND s.student_id = $1", [a]);
    for (const [day, status] of [['2026-09-08', 'ABSENT'], ['2026-09-09', 'LATE'], ['2026-09-10', 'PRESENT']]) {
      await pool.query('INSERT INTO class_attendance (class_id, student_id, attendance_date, status) VALUES ($1, $2, $3, $4)', [classId, a, day, status]);
    }
    const done = await locked({ [a]: 81, [b]: 70 });
    expect(done.status).toBe(200);
    expect(done.body.data.students.find((s) => s.studentId === a).attendance).toEqual({ missed: 1, total: 3, late: 1 });
  });

  it('names the Grade 9 to 12 classes that have no course, which report nothing', async () => {
    const plain = async (grade, subject, termId) => (await admin('post', '/api/classes', { grade, subject, teacherName: 'Test Teacher', teacherId: TEACHER, termId, termName: 'Semester' }).expect(201)).body.data.classId;
    const assembly = await plain('10', 'Assembly', sem1);
    await plain('8', 'Math', sem1);
    await plain('10', 'Assembly', sem2);
    const list = (asker) => asker('get', `/api/high-school/reporting-periods/${final}/classes`).expect(200).then((r) => r.body.data);
    for (const asker of [admin, teacher]) {
      const { classes, withoutCourse } = await list(asker);
      expect(classes.map((c) => c.classId)).toEqual([classId]);
      expect(withoutCourse).toEqual([{ classId: assembly, subject: 'Assembly', grade: '10', teacherName: 'Test Teacher' }]);
    }
    expect((await list(as(OTHER))).withoutCourse).toEqual([]);
  });

  it('is open to the teachers of the class and the office only', async () => {
    expect((await as(OTHER)('get', url())).status).toBe(403);
    expect((await teacher('get', `/api/high-school/reporting-periods/${final}/classes`).expect(200)).body.data.classes).toEqual([expect.objectContaining({ classId, role: 'final', status: 'open', students: 2 })]);
    expect((await as(OTHER)('get', `/api/high-school/reporting-periods/${final}/classes`).expect(200)).body.data.classes).toEqual([]);
  });
});
