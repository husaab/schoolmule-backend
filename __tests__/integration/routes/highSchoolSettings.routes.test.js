// Grades 9 to 12 (/api/high-school): a school switches them on itself, and a
// school that hasn't keeps JK to Grade 8 exactly as it was. The right to grant
// credits is SchoolMule's to confirm. Made-up people and schools only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const { authenticatedRequest, getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const OWNER_EMAIL = 'owner@example.test';
const TEACHER = '550e8400-e29b-41d4-a716-446655440010';

describe('Integration: high school grades', () => {
  let pool, yearId, termId;
  const env = process.env.PLATFORM_OWNER_EMAILS;
  beforeAll(() => { process.env.PLATFORM_OWNER_EMAILS = OWNER_EMAIL; getApp(); pool = getTestPool(); });
  afterAll(() => { if (env === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = env; });

  const admin = (method, url, body) => authenticatedRequest(method, url).send(body);
  const owner = (method, url, body) => authenticatedRequest(method, url, { userId: '550e8400-e29b-41d4-a716-446655440099', email: OWNER_EMAIL, username: 'Owner' }).send(body);
  const turnOn = (topGrade = '12', more = {}) => admin('put', '/api/high-school/settings', { enabled: true, topGrade, ...more }).expect(200);

  beforeEach(async () => {
    mockSend.mockClear();
    ({ rows: [{ school_year_id: yearId }] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]));
    const { rows: [{ school_id: schoolId }] } = await pool.query('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]);
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'teacher@example.test', 'Test Teacher', '!', 'Test', 'Teacher', $2, 'TEACHER', true, true)`, [TEACHER, SCHOOL]);
    ({ rows: [{ term_id: termId }] } = await pool.query(
      `INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id)
       VALUES ($1, $2, 'Semester 1', '2026-09-01', '2027-01-31', '2026-2027', true, $3) RETURNING term_id`, [SCHOOL, schoolId, yearId]));
  });

  const student = (grade) => admin('post', '/api/students', { name: `Test Student ${grade}`, grade });
  const klass = (grade) => admin('post', '/api/classes', { grade, subject: 'Science', teacherName: 'Test Teacher', teacherId: TEACHER, termId, termName: 'Semester 1', autoEnroll: false });

  describe('a school that never touched the switch', () => {
    it('reads as off, and refuses a Grade 9 student or class with the setting to change', async () => {
      const { body } = await admin('get', '/api/high-school/settings').expect(200);
      expect(body.data).toMatchObject({ enabled: false, topGrade: null, credits: { granted: false, requestedAt: null, periods: [] } });
      for (const res of [await student('9'), await klass('9')]) {
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ code: 'GRADE_NOT_OFFERED', message: expect.stringMatching(/School Settings/) });
      }
      await student('8').expect(201);
      await klass('8').expect(201);
    });

    it('still graduates Grade 8 at the end of the year', async () => {
      await student('8').expect(201);
      const { body } = await admin('get', `/api/school-years/rollover/preview?sourceYearId=${yearId}`);
      expect(body.data.students).toEqual([expect.objectContaining({ grade: '8', proposedGrade: null, isGraduating: true })]);
      expect(body.data.grades).toEqual(['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8']);
    });
  });

  it('lets the school take students and classes up to its highest grade, and no further', async () => {
    await turnOn('10');
    await student('9').expect(201);
    await klass('10').expect(201);
    const over = await student('11');
    expect(over.status).toBe(400);
    expect(over.body.message).toMatch(/up to Grade 10/);
    const { rows: [s] } = await pool.query("SELECT student_id FROM students WHERE grade = '9'");
    expect((await admin('patch', `/api/students/${s.student_id}`, { grade: '12' })).status).toBe(400);
    await admin('patch', `/api/students/${s.student_id}`, { grade: '10' }).expect(200);
  });

  it('moves Grade 8 up to 9 at the end of the year, and graduates the top grade', async () => {
    await turnOn('12');
    for (const g of ['8', '11', '12']) await student(g).expect(201);
    const { body } = await admin('get', `/api/school-years/rollover/preview?sourceYearId=${yearId}`);
    const next = Object.fromEntries(body.data.students.map((s) => [s.grade, [s.proposedGrade, s.isGraduating]]));
    expect(next).toEqual({ 8: ['9', false], 11: ['12', false], 12: [null, true] });
  });

  it('refuses to turn off, or lower the highest grade, while students are up there', async () => {
    await turnOn('12');
    await student('11').expect(201);
    await klass('12').expect(201);
    const off = await admin('put', '/api/high-school/settings', { enabled: false });
    expect(off.status).toBe(409);
    expect(off.body.message).toBe('You have 1 student and 1 class in high school grades this year. Move or remove them first.');
    const lower = await admin('put', '/api/high-school/settings', { enabled: true, topGrade: '11' });
    expect(lower.status).toBe(409);
    expect(lower.body.message).toMatch(/1 class above Grade 11/);
    await pool.query('DELETE FROM classes');
    await admin('put', '/api/high-school/settings', { enabled: true, topGrade: '11' }).expect(200);
  });

  it('checks the details, writes the history, and is for school setup only', async () => {
    for (const bad of [{ enabled: true, topGrade: '13' }, { enabled: true, ministrySchoolNumber: '12' }, { enabled: true, boardNumber: 'nope' }]) {
      expect((await admin('put', '/api/high-school/settings', bad)).status).toBe(400);
    }
    const { body } = await turnOn('12', { ministrySchoolNumber: '123456', boardNumber: 'b12345' });
    expect(body.data).toMatchObject({ enabled: true, topGrade: '12', ministrySchoolNumber: '123456', boardNumber: 'B12345' });
    const { rows } = await pool.query("SELECT summary FROM audit_log WHERE action = 'high_school.settings'");
    expect(rows).toEqual([{ summary: 'High school grades turned on' }]);
    const teacher = { userId: TEACHER, email: 'teacher@example.test', role: 'TEACHER' };
    expect((await authenticatedRequest('get', '/api/high-school/settings', teacher)).status).toBe(403);
    expect((await authenticatedRequest('put', '/api/high-school/settings', teacher).send({ enabled: false })).status).toBe(403);
  });

  it('tells the session, so every screen offers the right grades', async () => {
    const before = await admin('get', '/api/auth/me').expect(200);
    expect(JSON.stringify(before.body)).toContain('"highSchool":null');
    await turnOn('11');
    const after = await admin('get', '/api/auth/me').expect(200);
    expect(JSON.stringify(after.body)).toContain('"highSchool":{"topGrade":"11","credits":false}');
  });

  describe('the right to grant credits', () => {
    const view = async () => (await admin('get', '/api/high-school/settings')).body.data.credits;
    const path = `/api/observe/schools/${SCHOOL}/credit-authority`;

    it('is asked for by the school and confirmed by SchoolMule only', async () => {
      expect((await admin('post', '/api/high-school/credit-request')).status).toBe(409);
      await turnOn('12');
      const early = await admin('post', '/api/high-school/credit-request');
      expect(early.body).toMatchObject({ code: 'NO_SCHOOL_NUMBER' });
      await turnOn('12', { ministrySchoolNumber: '123456' });
      await admin('post', '/api/high-school/credit-request').expect(200);
      expect(await view()).toMatchObject({ granted: false, requestedAt: expect.any(String) });

      expect((await admin('post', path, { grantedOn: '2026-09-01' })).status).toBe(403);
      await owner('post', path, { grantedOn: '2026-09-01' }).expect(201);
      expect(await view()).toEqual({ granted: true, requestedAt: null, periods: [{ grantedOn: '2026-09-01', endedOn: null }] });
      await pool.query("UPDATE schools SET board_name = 'Example Board' WHERE school_code = $1", [SCHOOL]);
      const { body } = await owner('get', '/api/observe/schools').expect(200);
      expect(body.data.find((s) => s.code === SCHOOL).highSchool).toMatchObject({ enabled: true, topGrade: '12', ministrySchoolNumber: '123456', boardName: 'Example Board' });
    });

    it('can end, is kept, and never overlaps', async () => {
      await turnOn('12');
      const { body } = await owner('post', path, { grantedOn: '2024-09-01' }).expect(201);
      const [{ authorityId }] = body.data.periods;
      expect((await owner('post', path, { grantedOn: '2025-09-01' })).status).toBe(409);
      expect((await owner('patch', `${path}/${authorityId}`, { endedOn: '2024-08-01' })).status).toBe(400);
      await owner('patch', `${path}/${authorityId}`, { endedOn: '2025-06-30' }).expect(200);
      expect(await view()).toEqual({ granted: false, requestedAt: null, periods: [{ grantedOn: '2024-09-01', endedOn: '2025-06-30' }] });
      await owner('post', path, { grantedOn: '2026-01-01' }).expect(201);
      expect((await view()).granted).toBe(true);
    });

    it('means nothing while high school is off', async () => {
      expect((await owner('post', path, { grantedOn: '2026-09-01' })).status).toBe(409);
    });
  });
});
