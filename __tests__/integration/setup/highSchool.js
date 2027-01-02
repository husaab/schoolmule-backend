// A small high school in the test database: two semesters with their reporting
// periods, credit authority, a teacher, and courses whose marks can be put in,
// submitted and locked through the API. Made-up people only. Call it in
// beforeEach, after the database was reset.
const { authenticatedRequest } = require('./integrationApp');
const { getTestPool } = require('./setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';
const SKILLS = { responsibility: 'G', organization: 'G', independentWork: 'S', collaboration: 'E', initiative: 'G', selfRegulation: 'N' };

async function highSchool({ credits = true } = {}) {
  const pool = getTestPool();
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const admin = (method, url, body) => authenticatedRequest(method, url).send(body);
  const teacher = (method, url, body) => authenticatedRequest(method, url, { userId: TEACHER, email: 'teacher1@example.test', username: 'Test Teacher', role: 'TEACHER', school: SCHOOL }).send(body);

  const { school_year_id: yearId } = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
  const { school_id: schoolId } = await one('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]);
  await pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, honorific, school, role, is_verified, is_verified_school)
     VALUES ($1, 'teacher1@example.test', 'Test Teacher', '!', 'Test', 'Teacher', 'Ms.', $2, 'TEACHER', true, true)`, [TEACHER, SCHOOL]);
  const term = async (name, from, to, on) => (await one(
    `INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id)
     VALUES ($1, $2, $3, $4, $5, '2026-2027', $6, $7) RETURNING term_id`, [SCHOOL, schoolId, name, from, to, on, yearId])).term_id;
  const terms = { sem1: await term('Semester 1', '2026-09-01', '2027-01-31', true), sem2: await term('Semester 2', '2027-02-01', '2027-06-30', false) };
  await pool.query(`INSERT INTO school_secondary_settings (school, enabled, top_grade) VALUES ($1, true, '12')`, [SCHOOL]);
  if (credits) await pool.query("INSERT INTO school_credit_authority (school, granted_on) VALUES ($1, '2020-01-01')", [SCHOOL]);
  await admin('post', '/api/high-school/reporting-periods/from-terms').expect(201);
  const { body: { data: { periods } } } = await admin('get', '/api/high-school/reporting-periods').expect(200);
  const period = Object.fromEntries(periods.map((p) => [p.name, p.periodId]));

  /** A course of the school's with a class in it, and something to mark. */
  async function course(body, { termId = terms.sem1, span } = {}) {
    const { body: { data: made } } = await admin('post', '/api/high-school/courses', typeof body === 'string' ? { code: body } : body).expect(201);
    const res = await admin('post', '/api/classes', { courseId: made.courseId, grade: made.grade, subject: made.title, teacherName: 'Test Teacher', teacherId: TEACHER, termId, termName: 'Semester 1', ...(span && { courseSpan: span }) });
    if (res.status !== 201) throw new Error(JSON.stringify(res.body));
    const { classId } = res.body.data;
    await admin('post', '/api/assessments', { classId, name: 'Essay', maxScore: 100 }).expect(201);
    return classId;
  }
  const student = async (name, grade = '9') => (await admin('post', '/api/students', { name, grade }).expect(201)).body.data.studentId;
  const enroll = (classId, studentId) => admin('post', `/api/classes/${classId}/students`, { studentId }).expect(201);
  const attempt = (classId, studentId) => one('SELECT attempt_id, status, mark, credit_earned::float AS credit FROM course_attempts WHERE class_id = $1 AND student_id = $2', [classId, studentId]);
  /** Types, submits and locks a class's marks: { studentId: mark }. */
  async function lock(classId, periodName, marks, entry = {}) {
    const url = `/api/high-school/classes/${classId}/marks/${period[periodName]}`;
    for (const studentId of Object.keys(marks)) {
      await pool.query(
        `INSERT INTO student_assessments (student_id, assessment_id, score, status)
         SELECT $1, a.assessment_id, 80, 'graded' FROM assessments a WHERE a.class_id = $2 AND NOT a.is_parent ON CONFLICT (student_id, assessment_id) DO NOTHING`, [studentId, classId]);
    }
    const students = await Promise.all(Object.entries(marks).map(async ([s, mark]) => ({ attemptId: (await attempt(classId, s)).attempt_id, mark, skills: SKILLS, comment: 'Works with care.', ...entry })));
    await teacher('put', url, { students }).expect(200);
    const handedIn = await teacher('post', `${url}/submit`);
    if (handedIn.status !== 200) throw new Error(JSON.stringify(handedIn.body));
    await admin('post', `${url}/lock`).expect(200);
  }
  return { pool, one, admin, teacher, yearId, terms, period, course, student, enroll, attempt, lock };
}

module.exports = { highSchool, SCHOOL, TEACHER, SKILLS };
