// Courses for Grades 9 to 12 (/api/high-school/courses), and what a class of
// one does to its gradebook and to its students' course records. Made-up
// people and schools only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const { authenticatedRequest, getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';

describe('Integration: high school courses', () => {
  let pool, yearId, schoolId, sem1, sem2;
  beforeAll(() => { getApp(); pool = getTestPool(); });

  const admin = (method, url, body) => authenticatedRequest(method, url).send(body);
  const one = async (sql, params) => (await pool.query(sql, params)).rows[0];
  const all = async (sql, params) => (await pool.query(sql, params)).rows;
  const grantCredits = (from = '2020-01-01') => pool.query('INSERT INTO school_credit_authority (school, granted_on) VALUES ($1, $2)', [SCHOOL, from]);
  const course = async (body) => (await admin('post', '/api/high-school/courses', body).expect(201)).body.data;
  const klass = (body) => admin('post', '/api/classes', { grade: '9', subject: 'Math', teacherName: 'Test Teacher', teacherId: TEACHER, termId: sem1, termName: 'Semester 1', ...body });
  const student = async (grade, name = `Test Student ${grade}`) => (await admin('post', '/api/students', { name, grade }).expect(201)).body.data.studentId;
  const enrol = (classId, studentId) => admin('post', `/api/classes/${classId}/students`, { studentId });
  const parts = (classId) => all('SELECT course_part, name, weight_points::float AS weight FROM assessments WHERE class_id = $1 AND course_part IS NOT NULL ORDER BY sort_order', [classId]);

  beforeEach(async () => {
    ({ school_year_id: yearId } = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]));
    ({ school_id: schoolId } = await one('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]));
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'teacher@example.test', 'Test Teacher', '!', 'Test', 'Teacher', $2, 'TEACHER', true, true)`, [TEACHER, SCHOOL]);
    const term = (name, from, to, on) => one(
      `INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id)
       VALUES ($1, $2, $3, $4, $5, '2026-2027', $6, $7) RETURNING term_id`, [SCHOOL, schoolId, name, from, to, on, yearId]);
    ({ term_id: sem1 } = await term('Semester 1', '2026-09-01', '2027-01-31', true));
    ({ term_id: sem2 } = await term('Semester 2', '2027-02-01', '2027-06-30', false));
    await pool.query(`INSERT INTO school_secondary_settings (school, enabled, top_grade) VALUES ($1, true, '12')`, [SCHOOL]);
  });

  describe('the list', () => {
    it('takes a Ministry course by its code alone, once credits are confirmed', async () => {
      const refused = await admin('post', '/api/high-school/courses', { code: 'MTH1W' });
      expect(refused.status).toBe(403);
      expect(refused.body.code).toBe('NO_CREDIT_AUTHORITY');
      await grantCredits();
      const made = await course({ code: 'mth1w' });
      expect(made).toMatchObject({ code: 'MTH1W', title: 'Mathematics, Grade 9', grade: '9', isMinistry: true, creditValue: 1, ministryRecipe: true, classes: 0, taken: false });
      expect((await admin('post', '/api/high-school/courses', { code: 'MTH1W' })).body.code).toBe('CODE_TAKEN');
    });

    it("keeps a school's own course free of credit", async () => {
      const made = await course({ code: 'ISL9', title: 'Islamic Studies', grade: '9', creditValue: 1 });
      expect(made).toMatchObject({ isMinistry: false, creditValue: 0, ministryRecipe: null });
      await expect(pool.query('UPDATE courses SET credit_value = 1 WHERE course_id = $1', [made.courseId])).rejects.toThrow(/courses_credit_value_check/);
    });

    it('finds Ministry courses only for a school that can grant credits', async () => {
      expect((await admin('get', '/api/high-school/courses/catalogue?q=mth').expect(200)).body.data).toEqual({ allowed: false, courses: [] });
      await grantCredits();
      const { body } = await admin('get', '/api/high-school/courses/catalogue?q=advanced%20functions').expect(200);
      expect(body.data.courses[0]).toMatchObject({ code: 'MHF4U', added: false });
    });

    it('changes, archives and deletes, and keeps what classes have used', async () => {
      const made = await course({ code: 'ISL9', title: 'Islamic Studies', grade: '9' });
      const url = `/api/high-school/courses/${made.courseId}`;
      expect((await admin('patch', url, { title: 'Islamic Studies 9', code: 'ISL9A' }).expect(200)).body.data).toMatchObject({ code: 'ISL9A', title: 'Islamic Studies 9' });
      await klass({ courseId: made.courseId }).expect(201);
      expect((await admin('patch', url, { code: 'OTHER' })).body.code).toBe('COURSE_IN_USE');
      expect((await admin('delete', url)).body.code).toBe('COURSE_IN_USE');
      expect((await admin('put', `${url}/archived`, { archived: true }).expect(200)).body.data.archived).toBe(true);
      expect((await klass({ courseId: made.courseId })).body.code).toBe('COURSE_ARCHIVED');
      const spare = await course({ code: 'SPARE', title: 'Spare', grade: '10' });
      await admin('delete', `/api/high-school/courses/${spare.courseId}`).expect(200);
      const log = await all("SELECT action FROM audit_log WHERE entity_type = 'course' ORDER BY ts");
      expect(log.map((l) => l.action)).toEqual(expect.arrayContaining(['high_school.course_add', 'high_school.course_change', 'high_school.course_archive', 'high_school.course_delete']));
    });

    it("is never another school's", async () => {
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground') ON CONFLICT DO NOTHING");
      const other = await one(`INSERT INTO courses (school, code, title, grade, subject_area, recipe) VALUES ('PLAYGROUND', 'X9', 'X', '9', 'other', '{"classwork":100}') RETURNING course_id`);
      expect((await admin('get', '/api/high-school/courses')).body.data.courses).toEqual([]);
      expect((await admin('patch', `/api/high-school/courses/${other.course_id}`, { title: 'Y' })).status).toBe(404);
      expect((await klass({ courseId: other.course_id })).status).toBe(404);
    });
  });

  describe('a class of a course', () => {
    let math, classId;
    beforeEach(async () => {
      await grantCredits();
      math = await course({ code: 'MTH1W' });
      classId = (await klass({ courseId: math.courseId, grade: '12' }).expect(201)).body.data.classId;
    });

    it("has the course's grade and mark recipe, and starts empty", async () => {
      await student('9');
      const { body } = await admin('get', `/api/classes/${classId}`).expect(200);
      expect(body.data).toMatchObject({ grade: '9', course: { code: 'MTH1W', span: 'semester', creditValue: 1 } });
      expect(await parts(classId)).toEqual([
        { course_part: 'classwork', name: 'Classwork', weight: 65 }, { course_part: 'exam', name: 'Final exam', weight: 20 }, { course_part: 'attendance', name: 'Attendance and participation', weight: 15 }]);
      expect(await all("SELECT a.name FROM assessments a JOIN assessments p ON p.assessment_id = a.parent_assessment_id WHERE p.class_id = $1 AND p.course_part = 'exam'", [classId]))
        .toEqual([{ name: 'EQAO Grade 9 mathematics assessment' }]);
      expect(await one('SELECT COUNT(*)::int AS n FROM class_students WHERE class_id = $1', [classId])).toEqual({ n: 0 });
    });

    it('puts new work under Classwork and keeps the recipe whole', async () => {
      const work = await admin('post', '/api/assessments', { classId, name: 'Quiz 1', maxScore: 10 }).expect(201);
      const classwork = await one("SELECT assessment_id FROM assessments WHERE class_id = $1 AND course_part = 'classwork'", [classId]);
      expect(work.body.data.parentAssessmentId).toBe(classwork.assessment_id);
      const category = await admin('post', '/api/assessments', { classId, name: 'Projects', isParent: true });
      expect([category.status, category.body.code]).toEqual([409, 'COURSE_RULE']);
      const reweigh = await admin('patch', `/api/assessments/${classwork.assessment_id}`, { weightPoints: 90 });
      expect([reweigh.status, reweigh.body.message]).toEqual([409, 'How much Classwork counts is set by the course.']);
      const gone = await admin('delete', `/api/assessments/${classwork.assessment_id}`);
      expect([gone.status, gone.body.message]).toEqual([409, "Classwork is part of this course's mark and can't be deleted."]);
      await admin('delete', `/api/assessments/${work.body.data.assessmentId}`).expect(200);
      await admin('delete', `/api/classes/${classId}`).expect(200);
    });

    it('keeps every weight when Classwork adds, moves or deletes work', async () => {
      const weights = async () => Object.fromEntries((await all('SELECT name, weight_points::float AS w FROM assessments WHERE class_id = $1', [classId])).map((a) => [a.name, a.w]));
      const category = async (part) => (await one('SELECT assessment_id FROM assessments WHERE class_id = $1 AND course_part = $2', [classId, part])).assessment_id;
      const item = (title, categoryId) => admin('post', `/api/classroom/classes/${classId}/items`, { kind: 'assessment', title, status: 'posted', gradebook: { mode: 'category', categoryId, maxScore: 10 } }).expect(201);
      const [work, exam] = [await category('classwork'), await category('exam')];
      await item('Quiz 1', work);
      await item('Quiz 2', work);
      const before = await weights();
      expect(before).toMatchObject({ Classwork: 65, 'Final exam': 20, 'Quiz 1': 10, 'Quiz 2': 10 });

      const quiz = await one("SELECT assessment_id FROM assessments WHERE class_id = $1 AND name = 'Quiz 1'", [classId]);
      const move = (categoryId) => admin('post', `/api/classroom/classes/${classId}/assessments/${quiz.assessment_id}/move`, { categoryId });
      const moved = (await move(exam).expect(200)).body.data.assessments;
      expect(moved.find((a) => a.name === 'Quiz 1').parentAssessmentId).toBe(exam);
      expect(moved.find((a) => a.name === 'Final exam')).toMatchObject({ coursePart: 'exam', weightPoints: 20 });
      // Out on its own isn't a place in a course: it goes back to Classwork.
      const back = (await move(null).expect(200)).body.data.assessments;
      expect(back.find((a) => a.name === 'Quiz 1').parentAssessmentId).toBe(work);
      expect(await weights()).toEqual(before);

      const own = await admin('post', `/api/classroom/classes/${classId}/categories`, { name: 'Projects', weightPoints: 10 });
      expect([own.status, own.body.message]).toEqual([409, expect.stringMatching(/come from its course/)]);
      expect((await admin('get', `/api/classes/${classId}/assessments`).expect(200)).body.data.filter((a) => a.coursePart).map((a) => a.coursePart).sort()).toEqual(['attendance', 'classwork', 'exam']);
    });

    it("can't move to a grade its course isn't in", async () => {
      const res = await admin('patch', `/api/classes/${classId}`, { grade: '10' });
      expect([res.status, res.body.message]).toEqual([409, 'MTH1W is a Grade 9 course, so its classes are in Grade 9.']);
    });

    it('follows a new recipe, after asking when marks are in', async () => {
      const url = `/api/high-school/courses/${math.courseId}`;
      const recipe = { classwork: 70, exam: 30 };
      const s = await student('9');
      await enrol(classId, s).expect(201);
      const { assessment_id: exam } = await one("SELECT a.assessment_id FROM assessments a JOIN assessments p ON p.assessment_id = a.parent_assessment_id WHERE p.class_id = $1 AND p.course_part = 'attendance'", [classId]);
      await pool.query("INSERT INTO student_assessments (student_id, assessment_id, score, status) VALUES ($1, $2, 90, 'graded')", [s, exam]);
      expect((await admin('patch', url, { recipe })).body.code).toBe('CONFIRM_RECIPE');
      expect((await admin('patch', url, { recipe, confirmed: true })).body.code).toBe('PART_HAS_MARKS');
      await pool.query('DELETE FROM student_assessments');
      expect((await admin('patch', url, { recipe }).expect(200)).body.data).toMatchObject({ classesChanged: 1, ministryRecipe: false });
      expect(await parts(classId)).toEqual([{ course_part: 'classwork', name: 'Classwork', weight: 70 }, { course_part: 'exam', name: 'Final exam', weight: 30 }]);
    });

    it('is copied with its course and without its students', async () => {
      await enrol(classId, await student('9')).expect(201);
      await admin('post', '/api/assessments', { classId, name: 'Quiz 1', maxScore: 10 }).expect(201);
      const copy = (await admin('post', `/api/classes/${classId}/duplicate`, { grade: '9', subject: 'Math', teacherName: 'Test Teacher', teacherId: TEACHER, termId: sem2, termName: 'Semester 2' }).expect(201)).body.data;
      expect(copy.studentsCopied).toBe(0);
      expect(await parts(copy.classId)).toEqual(await parts(classId));
      expect((await admin('get', `/api/classes/${copy.classId}`)).body.data.course.code).toBe('MTH1W');
    });

    it('takes, changes and drops its course when edited', async () => {
      const plain = (await klass({ grade: '9', subject: 'Art', autoEnroll: false }).expect(201)).body.data.classId;
      await admin('post', '/api/assessments', { classId: plain, name: 'Sketch', maxScore: 10 }).expect(201);
      await admin('patch', `/api/classes/${plain}`, { courseId: math.courseId }).expect(200);
      expect((await parts(plain)).length).toBe(3);
      expect(await one("SELECT p.course_part FROM assessments a JOIN assessments p ON p.assessment_id = a.parent_assessment_id WHERE a.name = 'Sketch'")).toEqual({ course_part: 'classwork' });
      await admin('patch', `/api/classes/${plain}`, { courseId: null }).expect(200);
      expect(await parts(plain)).toEqual([]);
      expect((await admin('get', `/api/classes/${plain}`)).body.data.course).toBeNull();
    });
  });

  it('a class that runs all year moves with the term that is on', async () => {
    const isl = await course({ code: 'ISL9', title: 'Islamic Studies', grade: '9' });
    const full = (await klass({ courseId: isl.courseId, courseSpan: 'full_year' }).expect(201)).body.data.classId;
    const half = (await klass({ courseId: isl.courseId }).expect(201)).body.data.classId;
    await pool.query('UPDATE terms SET is_active = FALSE WHERE term_id = $1', [sem1]);
    await pool.query('UPDATE terms SET is_active = TRUE WHERE term_id = $1', [sem2]);
    const term = (id) => one('SELECT term_name FROM classes WHERE class_id = $1', [id]);
    expect(await term(full)).toEqual({ term_name: 'Semester 2' });
    expect(await term(half)).toEqual({ term_name: 'Semester 1' });
  });

  describe('the record of who took what', () => {
    let isl, classId, s;
    const attempts = () => all('SELECT status, code, title, is_ministry, credit_value::float AS credit, started_on::text, ended_on::text FROM course_attempts ORDER BY created_at');
    beforeEach(async () => {
      isl = await course({ code: 'ISL9', title: 'Islamic Studies', grade: '9' });
      classId = (await klass({ courseId: isl.courseId }).expect(201)).body.data.classId;
      s = await student('9');
      await enrol(classId, s).expect(201);
    });

    it('starts when a student joins, and a slip put right the same day leaves nothing', async () => {
      expect(await attempts()).toEqual([expect.objectContaining({ status: 'enrolled', code: 'ISL9', is_ministry: false, credit: 0, ended_on: null })]);
      expect(await one('SELECT grade9_year IS NOT NULL AS known, legal_last_name FROM secondary_records')).toEqual({ known: true, legal_last_name: null });
      await admin('delete', `/api/classes/${classId}/students/${s}`).expect(200);
      expect(await attempts()).toEqual([]);
    });

    it('ends, but stays, when a student leaves later, and goes on if they come back', async () => {
      await pool.query("UPDATE course_attempts SET started_on = '2026-09-08'");
      await admin('delete', `/api/classes/${classId}/students/${s}`).expect(200);
      expect(await attempts()).toEqual([expect.objectContaining({ status: 'left', started_on: '2026-09-08', ended_on: expect.any(String) })]);
      await enrol(classId, s).expect(201);
      expect(await attempts()).toEqual([expect.objectContaining({ status: 'enrolled', started_on: '2026-09-08', ended_on: null })]);
    });

    it('follows a student into the next year as one record', async () => {
      const { student_id: next } = await one(`INSERT INTO students_all (name, grade, school, school_year_id, previous_student_id) SELECT name, '10', school, school_year_id, student_id FROM students_all WHERE student_id = $1 RETURNING student_id`, [s]);
      const ten = await course({ code: 'ISL10', title: 'Islamic Studies 10', grade: '10' });
      await enrol((await klass({ courseId: ten.courseId }).expect(201)).body.data.classId, next).expect(201);
      expect(await one('SELECT COUNT(DISTINCT record_id)::int AS records, COUNT(*)::int AS courses FROM course_attempts')).toEqual({ records: 1, courses: 2 });
    });

    it('can\'t lose or quietly change a locked mark', async () => {
      await pool.query("UPDATE course_attempts SET status = 'completed', mark = 81, locked_at = NOW()");
      await expect(pool.query('UPDATE course_attempts SET mark = 91')).rejects.toThrow('This mark is locked. Give a reason to correct it.');
      await expect(pool.query('DELETE FROM course_attempts')).rejects.toThrow("A locked mark can't be deleted.");
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SELECT set_config('schoolmule.change_reason', 'Typed 81 for 91', TRUE)");
        await client.query('UPDATE course_attempts SET mark = 91');
        await client.query('COMMIT');
      } finally { client.release(); }
      expect(await one('SELECT entity, before, after, reason FROM secondary_revisions')).toEqual({ entity: 'attempt', before: { mark: 81 }, after: { mark: 91 }, reason: 'Typed 81 for 91' });
      await expect(pool.query('DELETE FROM secondary_revisions')).rejects.toThrow('permanent record');
      await admin('delete', `/api/classes/${classId}/students/${s}`).expect(200);
      expect(await attempts()).toEqual([expect.objectContaining({ status: 'completed' })]);
    });
  });

  it('a class without a course works as it always has', async () => {
    const plain = (await klass({ subject: 'Art', grade: '9' }).expect(201)).body.data.classId;
    expect((await admin('post', '/api/assessments', { classId: plain, name: 'Tests', isParent: true, weightPoints: 50 })).status).toBe(201);
    await enrol(plain, await student('9')).expect(201);
    expect(await one('SELECT (SELECT COUNT(*)::int FROM course_attempts) AS attempts, (SELECT COUNT(*)::int FROM secondary_records) AS records')).toEqual({ attempts: 0, records: 0 });
  });
});
