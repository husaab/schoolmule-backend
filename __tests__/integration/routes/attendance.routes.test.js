jest.mock('resend', () => ({
  Resend: jest.fn(() => ({
    emails: { send: jest.fn().mockResolvedValue({}) },
  })),
}));

const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const TEST_USER_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER_USER_ID = '550e8400-e29b-41d4-a716-446655440001';

describe('Integration: Attendance Routes', () => {
  let app, pool;

  beforeAll(() => {
    app = getApp();
    pool = getTestPool();
  });

  beforeEach(async () => {
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)`,
      [TEST_USER_ID, 'admin@test.com', 'Admin User', 'hashed', 'Admin', 'User', 'ALHAADIACADEMY', 'ADMIN']
    );
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)`,
      [TEACHER_USER_ID, 'teacher@test.com', 'Teacher One', 'hashed', 'Teacher', 'One', 'ALHAADIACADEMY', 'TEACHER']
    );
  });

  // Helper to seed students
  const seedStudents = async () => {
    const { rows: s1 } = await pool.query(
      `INSERT INTO students (name, school, grade) VALUES ('Alice', 'ALHAADIACADEMY', '5') RETURNING student_id`
    );
    const { rows: s2 } = await pool.query(
      `INSERT INTO students (name, school, grade) VALUES ('Bob', 'ALHAADIACADEMY', '5') RETURNING student_id`
    );
    return [s1[0].student_id, s2[0].student_id];
  };

  // Helper to seed a class
  const seedClass = async () => {
    const { rows: termRows } = await pool.query(
      `INSERT INTO terms (school, name, start_date, end_date, academic_year, is_active)
       VALUES ('ALHAADIACADEMY', 'Term 1', '2025-09-01', '2025-12-20', '2025-2026', true) RETURNING term_id`
    );
    const { rows } = await pool.query(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name)
       VALUES ('ALHAADIACADEMY', '5', 'Math', 'Teacher One', $1, $2, 'Term 1') RETURNING class_id`,
      [TEACHER_USER_ID, termRows[0].term_id]
    );
    return rows[0].class_id;
  };

  describe('POST /api/attendance/general', () => {
    it('submits general attendance for multiple students', async () => {
      const [studentId1, studentId2] = await seedStudents();

      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({
          attendanceDate: '2025-10-15',
          school: 'ALHAADIACADEMY',
          entries: [
            { studentId: studentId1, status: 'PRESENT' },
            { studentId: studentId2, status: 'ABSENT' },
          ],
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');

      const dbResult = await pool.query(
        'SELECT * FROM general_attendance WHERE attendance_date = $1',
        ['2025-10-15']
      );
      expect(dbResult.rows).toHaveLength(2);
    });

    it('removes a cleared mark and keeps the rest of the day', async () => {
      const [studentId1, studentId2] = await seedStudents();
      await pool.query(
        `INSERT INTO general_attendance (student_id, attendance_date, status, school)
         VALUES ($1, '2025-10-15', 'PRESENT', 'ALHAADIACADEMY'),
                ($2, '2025-10-15', 'ABSENT', 'ALHAADIACADEMY'),
                ($2, '2025-10-16', 'ABSENT', 'ALHAADIACADEMY')`,
        [studentId1, studentId2]
      );

      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({
          attendanceDate: '2025-10-15',
          entries: [{ studentId: studentId1, status: 'LATE' }],
          cleared: [studentId2],
        });

      expect(res.status).toBe(200);
      const { rows } = await pool.query(
        `SELECT student_id, attendance_date::text AS day, status FROM general_attendance ORDER BY attendance_date, status`
      );
      expect(rows).toEqual([
        { student_id: studentId1, day: '2025-10-15', status: 'LATE' },
        { student_id: studentId2, day: '2025-10-16', status: 'ABSENT' },
      ]);
    });

    it('clears marks with no entries at all', async () => {
      const [studentId1] = await seedStudents();
      await pool.query(
        `INSERT INTO general_attendance (student_id, attendance_date, status, school)
         VALUES ($1, '2025-10-15', 'PRESENT', 'ALHAADIACADEMY')`,
        [studentId1]
      );

      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({ attendanceDate: '2025-10-15', entries: [], cleared: [studentId1] });

      expect(res.status).toBe(200);
      const { rows } = await pool.query('SELECT 1 FROM general_attendance');
      expect(rows).toHaveLength(0);
    });

    it('keeps a mark that is both cleared and recorded in one save', async () => {
      const [studentId1] = await seedStudents();
      await pool.query(
        `INSERT INTO general_attendance (student_id, attendance_date, status, school)
         VALUES ($1, '2025-10-15', 'PRESENT', 'ALHAADIACADEMY')`,
        [studentId1]
      );

      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({
          attendanceDate: '2025-10-15',
          entries: [{ studentId: studentId1, status: 'ABSENT' }],
          cleared: [studentId1],
        });

      expect(res.status).toBe(200);
      const { rows } = await pool.query('SELECT status FROM general_attendance');
      expect(rows).toEqual([{ status: 'ABSENT' }]);
    });

    it('returns 400 when required fields are missing', async () => {
      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({ attendanceDate: '2025-10-15' });

      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
    });

    it('returns 400 when entries is not an array', async () => {
      const res = await authenticatedRequest('post', '/api/attendance/general')
        .send({
          attendanceDate: '2025-10-15',
          school: 'ALHAADIACADEMY',
          entries: 'not an array',
        });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/attendance/general?date=&school=', () => {
    it('returns general attendance for a date and school', async () => {
      const [studentId1, studentId2] = await seedStudents();

      await pool.query(
        `INSERT INTO general_attendance (student_id, attendance_date, status, school)
         VALUES ($1, '2025-10-15', 'PRESENT', 'ALHAADIACADEMY'),
                ($2, '2025-10-15', 'ABSENT', 'ALHAADIACADEMY')`,
        [studentId1, studentId2]
      );

      const res = await authenticatedRequest('get', '/api/attendance/general?date=2025-10-15&school=ALHAADIACADEMY');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(2);
      expect(res.body.data[0]).toHaveProperty('studentId');
      expect(res.body.data[0]).toHaveProperty('status');
    });

    it('returns 400 when date is missing', async () => {
      const res = await authenticatedRequest('get', '/api/attendance/general?school=ALHAADIACADEMY');

      expect(res.status).toBe(400);
    });

    // The school is always the caller's own (RBAC): no ?school= needed.
    it("uses the caller's school when no school is given", async () => {
      const res = await authenticatedRequest('get', '/api/attendance/general?date=2025-10-15');

      expect(res.status).toBe(200);
    });

    it('returns empty array for a date with no attendance', async () => {
      const res = await authenticatedRequest('get', '/api/attendance/general?date=2025-01-01&school=ALHAADIACADEMY');

      expect(res.status).toBe(200);
      expect(res.body.data).toHaveLength(0);
    });
  });

  describe('POST /api/attendance/class', () => {
    it('submits class attendance for multiple students', async () => {
      const classId = await seedClass();
      const [studentId1, studentId2] = await seedStudents();

      // Enroll students
      await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2), ($1, $3)', [classId, studentId1, studentId2]);

      const res = await authenticatedRequest('post', '/api/attendance/class')
        .send({
          classId,
          attendanceDate: '2025-10-15',
          entries: [
            { studentId: studentId1, status: 'PRESENT' },
            { studentId: studentId2, status: 'LATE' },
          ],
        });

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');

      const dbResult = await pool.query(
        'SELECT * FROM class_attendance WHERE class_id = $1 AND attendance_date = $2',
        [classId, '2025-10-15']
      );
      expect(dbResult.rows).toHaveLength(2);
    });

    it('removes a cleared mark from that class only', async () => {
      const classId = await seedClass();
      const [studentId1, studentId2] = await seedStudents();
      await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2), ($1, $3)', [classId, studentId1, studentId2]);
      const { rows: other } = await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name)
         SELECT school, grade, 'Science', teacher_name, teacher_id, term_id, term_name FROM classes WHERE class_id = $1
         RETURNING class_id`,
        [classId]
      );
      const otherClassId = other[0].class_id;
      await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [otherClassId, studentId2]);
      await pool.query(
        `INSERT INTO class_attendance (class_id, student_id, attendance_date, status)
         VALUES ($1, $3, '2025-10-15', 'PRESENT'),
                ($1, $4, '2025-10-15', 'ABSENT'),
                ($2, $4, '2025-10-15', 'ABSENT')`,
        [classId, otherClassId, studentId1, studentId2]
      );

      const res = await authenticatedRequest('post', '/api/attendance/class')
        .send({
          classId,
          attendanceDate: '2025-10-15',
          entries: [{ studentId: studentId1, status: 'LATE' }],
          cleared: [studentId2],
        });

      expect(res.status).toBe(200);
      const { rows } = await pool.query(
        'SELECT class_id, student_id, status FROM class_attendance ORDER BY status'
      );
      expect(rows).toEqual([
        { class_id: otherClassId, student_id: studentId2, status: 'ABSENT' },
        { class_id: classId, student_id: studentId1, status: 'LATE' },
      ]);
    });

    // The class is looked up first (class access): an unknown class is a 404.
    it('returns 404 for a class that does not exist', async () => {
      const res = await authenticatedRequest('post', '/api/attendance/class')
        .send({ classId: '00000000-0000-0000-0000-000000000000' });

      expect(res.status).toBe(404);
    });

    it('returns 400 without a classId', async () => {
      const res = await authenticatedRequest('post', '/api/attendance/class').send({ attendanceDate: '2025-10-15', entries: [] });

      expect(res.status).toBe(400);
    });
  });

  describe('GET /api/attendance/class/:classId?date=', () => {
    it('returns class attendance for a date', async () => {
      const classId = await seedClass();
      const [studentId1] = await seedStudents();

      await pool.query(
        `INSERT INTO class_attendance (class_id, student_id, attendance_date, status)
         VALUES ($1, $2, '2025-10-15', 'PRESENT')`,
        [classId, studentId1]
      );

      const res = await authenticatedRequest('get', `/api/attendance/class/${classId}?date=2025-10-15`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].studentId).toBe(studentId1);
      expect(res.body.data[0].status).toBe('PRESENT');
    });

    it('returns 400 when date is missing', async () => {
      const classId = await seedClass();

      const res = await authenticatedRequest('get', `/api/attendance/class/${classId}`);

      expect(res.status).toBe(400);
    });
  });

  // A save on General Attendance reaches the student's classes that day
  // (queries/attendance.queries.js, class_attendance_general_sync_migration.sql).
  describe('General attendance reaches the classes', () => {
    const DAY = '2025-10-15';
    let alice, bob, math, science;

    const addClass = async (subject, { termId = null, yearId = null, archived = false } = {}) => {
      const { rows } = await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, school_year_id, archived_at)
         VALUES ('ALHAADIACADEMY', '5', $1, 'Teacher One', $2, $3, $4, CASE WHEN $5 THEN NOW() END) RETURNING class_id`,
        [subject, TEACHER_USER_ID, termId, yearId, archived]
      );
      return rows[0].class_id;
    };
    const enroll = (classId, ...studentIds) =>
      Promise.all(studentIds.map((id) => pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [classId, id])));
    const saveGeneral = (body) => authenticatedRequest('post', '/api/attendance/general').send({ attendanceDate: DAY, entries: [], ...body });
    const saveClass = (classId, body) => authenticatedRequest('post', '/api/attendance/class').send({ classId, attendanceDate: DAY, entries: [], ...body });
    /** One class row, as { status, from_general, teacher_status }, or undefined. */
    const rowOf = async (classId, studentId) =>
      (await pool.query(
        `SELECT status, from_general, teacher_status FROM class_attendance WHERE class_id = $1 AND student_id = $2 AND attendance_date = $3`,
        [classId, studentId, DAY]
      )).rows[0];

    beforeEach(async () => {
      [alice, bob] = await seedStudents();
      math = await seedClass();
      const { rows } = await pool.query('SELECT term_id FROM classes WHERE class_id = $1', [math]);
      science = await addClass('Science', { termId: rows[0].term_id });
      await enroll(math, alice, bob);
      await enroll(science, alice);
    });

    it("copies a general mark into every class the student is in that day", async () => {
      const res = await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });

      expect(res.status).toBe(200);
      expect(await rowOf(math, alice)).toEqual({ status: 'ABSENT', from_general: true, teacher_status: null });
      expect(await rowOf(science, alice)).toEqual({ status: 'ABSENT', from_general: true, teacher_status: null });
      expect(await rowOf(math, bob)).toBeUndefined();
    });

    it('leaves out classes whose term does not cover the day, archived classes and classes with no term or year', async () => {
      const { rows: later } = await pool.query(
        `INSERT INTO terms (school, name, start_date, end_date, academic_year) VALUES ('ALHAADIACADEMY', 'Term 2', '2026-01-05', '2026-03-31', '2025-2026') RETURNING term_id`
      );
      const { rows: year } = await pool.query(`SELECT school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active`);
      const nextTerm = await addClass('Art', { termId: later[0].term_id });
      const archived = await addClass('Music', { yearId: year[0].school_year_id, archived: true });
      const loose = await addClass('Gym');
      const yearOnly = await addClass('French', { yearId: year[0].school_year_id });
      await enroll(nextTerm, alice);
      await enroll(archived, alice);
      await enroll(loose, alice);
      await enroll(yearOnly, alice);

      await saveGeneral({ entries: [{ studentId: alice, status: 'LATE' }] });

      expect(await rowOf(nextTerm, alice)).toBeUndefined();
      expect(await rowOf(archived, alice)).toBeUndefined();
      expect(await rowOf(loose, alice)).toBeUndefined();
      // No term, but its school year covers the day.
      expect(await rowOf(yearOnly, alice)).toMatchObject({ status: 'LATE', from_general: true });
    });

    it("goes over the teacher's mark and brings it back when the general mark is cleared", async () => {
      await saveClass(math, { entries: [{ studentId: alice, status: 'PRESENT' }] });

      await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });
      expect(await rowOf(math, alice)).toEqual({ status: 'ABSENT', from_general: true, teacher_status: 'PRESENT' });
      const read = await authenticatedRequest('get', `/api/attendance/class/${math}?date=${DAY}`);
      expect(read.body.data).toEqual([{ studentId: alice, status: 'ABSENT', source: 'general', reasonId: null, note: null }]);

      await saveGeneral({ cleared: [alice] });
      expect(await rowOf(math, alice)).toEqual({ status: 'PRESENT', from_general: false, teacher_status: null });
      // A class the teacher never marked goes back to unmarked.
      expect(await rowOf(science, alice)).toBeUndefined();
      const after = await authenticatedRequest('get', `/api/attendance/class/${math}?date=${DAY}`);
      expect(after.body.data).toEqual([{ studentId: alice, status: 'PRESENT', source: 'class', reasonId: null, note: null }]);
    });

    it('lets a later teacher save win in that class until General Attendance saves the student again', async () => {
      await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });
      await saveClass(math, { entries: [{ studentId: alice, status: 'LATE' }] });

      expect(await rowOf(math, alice)).toEqual({ status: 'LATE', from_general: false, teacher_status: null });
      expect(await rowOf(science, alice)).toMatchObject({ status: 'ABSENT', from_general: true });

      await saveGeneral({ entries: [{ studentId: alice, status: 'PRESENT' }] });
      expect(await rowOf(math, alice)).toEqual({ status: 'PRESENT', from_general: true, teacher_status: 'LATE' });

      await saveGeneral({ cleared: [alice] });
      expect(await rowOf(math, alice)).toEqual({ status: 'LATE', from_general: false, teacher_status: null });
    });

    it('keeps the first teacher mark underneath when General Attendance changes its mark twice', async () => {
      await saveClass(math, { entries: [{ studentId: alice, status: 'PRESENT' }] });
      await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });
      await saveGeneral({ entries: [{ studentId: alice, status: 'LATE' }] });

      expect(await rowOf(math, alice)).toEqual({ status: 'LATE', from_general: true, teacher_status: 'PRESENT' });
    });

    it("lets a teacher clear a copied mark in their class without touching the general mark", async () => {
      await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });
      await saveClass(math, { cleared: [alice] });

      expect(await rowOf(math, alice)).toBeUndefined();
      expect(await rowOf(science, alice)).toMatchObject({ status: 'ABSENT', from_general: true });
      const { rows } = await pool.query('SELECT status FROM general_attendance WHERE student_id = $1', [alice]);
      expect(rows).toEqual([{ status: 'ABSENT' }]);
    });

    it('takes the last mark when a save lists a student twice', async () => {
      const res = await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }, { studentId: alice, status: 'LATE' }] });

      expect(res.status).toBe(200);
      expect(await rowOf(math, alice)).toMatchObject({ status: 'LATE', from_general: true });
    });

    it('says where each mark came from over a range of days', async () => {
      await saveGeneral({ entries: [{ studentId: alice, status: 'ABSENT' }] });
      await saveClass(math, { entries: [{ studentId: bob, status: 'PRESENT' }] });

      const res = await authenticatedRequest('get', `/api/attendance/class/${math}/range?from=${DAY}&to=${DAY}`);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(expect.arrayContaining([
        { studentId: alice, date: DAY, status: 'ABSENT', source: 'general', reasonId: null, note: null },
        { studentId: bob, date: DAY, status: 'PRESENT', source: 'class', reasonId: null, note: null },
      ]));
    });

    // scripts/backfillGeneralIntoClasses.js: days saved before marks reached classes.
    it('copies days saved earlier into the classes, once', async () => {
      const attendanceQueries = require('../../../queries/attendance.queries');
      await pool.query(
        `INSERT INTO general_attendance (student_id, attendance_date, status, school)
         VALUES ($1, $3, 'ABSENT', 'ALHAADIACADEMY'), ($2, $3, 'PRESENT', 'ALHAADIACADEMY'),
                ($1, '2026-02-02', 'ABSENT', 'ALHAADIACADEMY')`,
        [alice, bob, DAY]
      );
      await pool.query(
        `INSERT INTO class_attendance (class_id, student_id, attendance_date, status)
         VALUES ($1, $2, $4, 'PRESENT'), ($1, $3, $4, 'PRESENT')`,
        [math, alice, bob, DAY]
      );

      const { rows } = await pool.query(attendanceQueries.copyGeneralIntoClasses, ['ALHAADIACADEMY', '2025-09-01', '2025-12-31']);

      // Alice: Math replaced (teacher had Present), Science added. Bob: Math already Present.
      expect(rows.map((r) => r.outcome).sort()).toEqual(['added', 'matched', 'replaced']);
      expect(await rowOf(math, alice)).toEqual({ status: 'ABSENT', from_general: true, teacher_status: 'PRESENT' });
      expect(await rowOf(science, alice)).toEqual({ status: 'ABSENT', from_general: true, teacher_status: null });
      expect(await rowOf(math, bob)).toEqual({ status: 'PRESENT', from_general: true, teacher_status: 'PRESENT' });

      const again = await pool.query(attendanceQueries.copyGeneralIntoClasses, ['ALHAADIACADEMY', '2025-09-01', '2025-12-31']);
      expect(again.rows).toHaveLength(0);

      // A general mark changed since: the earlier copy is brought up to date, the teacher's mark still underneath.
      await pool.query(`UPDATE general_attendance SET status = 'LATE' WHERE student_id = $1 AND attendance_date = $2`, [alice, DAY]);
      const changed = await pool.query(attendanceQueries.copyGeneralIntoClasses, ['ALHAADIACADEMY', '2025-09-01', '2025-12-31']);
      expect(changed.rows.map((r) => r.outcome)).toEqual(['recopied', 'recopied']);
      expect(await rowOf(math, alice)).toEqual({ status: 'LATE', from_general: true, teacher_status: 'PRESENT' });
    });
  });

  describe('Authentication', () => {
    it('returns 401 when no token is provided', async () => {
      const res = await request(app).get('/api/attendance/general?date=2025-10-15&school=ALHAADIACADEMY');

      expect(res.status).toBe(401);
    });
  });
});
