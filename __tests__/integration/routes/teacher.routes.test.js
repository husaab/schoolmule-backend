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
const TEACHER2_USER_ID = '550e8400-e29b-41d4-a716-446655440002';

describe('Integration: Teacher Routes', () => {
  let app, pool;

  beforeAll(() => {
    app = getApp();
    pool = getTestPool();
  });

  beforeEach(async () => {
    // Seed admin user
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)`,
      [TEST_USER_ID, 'admin@test.com', 'Admin User', 'hashed', 'Admin', 'User', 'ALHAADIACADEMY', 'ADMIN']
    );
    // Seed teachers
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)`,
      [TEACHER_USER_ID, 'teacher1@test.com', 'Teacher One', 'hashed', 'Jane', 'Smith', 'ALHAADIACADEMY', 'TEACHER']
    );
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, true, true)`,
      [TEACHER2_USER_ID, 'teacher2@test.com', 'Teacher Two', 'hashed', 'John', 'Doe', 'ALHAADIACADEMY', 'TEACHER']
    );
  });

  describe('GET /api/teachers?school=', () => {
    it('returns all teachers for a school', async () => {
      const res = await authenticatedRequest('get', '/api/teachers?school=ALHAADIACADEMY');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      // Teaching staff only: the seeded admin doesn't have "Also teaches" on
      expect(res.body.data.length).toBeGreaterThanOrEqual(2);
      expect(res.body.data[0]).toHaveProperty('userId');
      expect(res.body.data[0]).toHaveProperty('fullName');
      expect(res.body.data[0]).toHaveProperty('email');
    });

    it('leaves archived teachers out of the picker', async () => {
      await pool.query(`UPDATE users SET is_archived = true WHERE user_id = $1`, [TEACHER2_USER_ID]);

      const res = await authenticatedRequest('get', '/api/teachers?school=ALHAADIACADEMY');

      expect(res.status).toBe(200);
      const ids = res.body.data.map((t) => t.userId);
      expect(ids).toContain(TEACHER_USER_ID);
      expect(ids).not.toContain(TEACHER2_USER_ID);
    });

    it('lists an admin with "Also teaches" on as a teacher, and leaves other admins out', async () => {
      const TEACHING_ADMIN_ID = '550e8400-e29b-41d4-a716-446655440009';
      await pool.query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, also_teaches)
         VALUES ($1, 'principal@test.com', 'Pat Principal', 'hashed', 'Pat', 'Principal', 'ALHAADIACADEMY', 'ADMIN', true, true, true)`,
        [TEACHING_ADMIN_ID]
      );

      const res = await authenticatedRequest('get', '/api/teachers');

      expect(res.status).toBe(200);
      const byId = Object.fromEntries(res.body.data.map((t) => [t.userId, t]));
      expect(byId[TEACHING_ADMIN_ID]).toMatchObject({ fullName: 'Pat Principal', role: 'ADMIN' });
      expect(byId[TEACHER_USER_ID]).toMatchObject({ role: 'TEACHER' });
      // The caller is an admin without "Also teaches": not a teacher.
      expect(byId[TEST_USER_ID]).toBeUndefined();

      const one = await authenticatedRequest('get', `/api/teachers/${TEACHING_ADMIN_ID}`);
      expect(one.status).toBe(200);
      expect(one.body.data.role).toBe('ADMIN');
      expect((await authenticatedRequest('get', `/api/teachers/${TEST_USER_ID}`)).status).toBe(404);
    });

    it('uses the JWT school even without a query param', async () => {
      const res = await authenticatedRequest('get', '/api/teachers');

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.length).toBeGreaterThanOrEqual(2);
    });

    it('ignores a mismatched ?school= query param and uses the JWT school', async () => {
      // The two seeded teachers are ALHAADIACADEMY; the JWT's school always
      // wins now, so a different ?school= value in the query string has no effect.
      const res = await authenticatedRequest('get', '/api/teachers?school=PLAYGROUND');

      expect(res.status).toBe(200);
      expect(res.body.data.length).toBeGreaterThanOrEqual(2);
    });
  });

  describe('GET /api/teachers/:id', () => {
    it('returns a teacher by ID', async () => {
      const res = await authenticatedRequest('get', `/api/teachers/${TEACHER_USER_ID}`);

      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.userId).toBe(TEACHER_USER_ID);
      expect(res.body.data.fullName).toBe('Jane Smith');
      expect(res.body.data.email).toBe('teacher1@test.com');
    });

    it('returns 404 for non-existent teacher', async () => {
      const res = await authenticatedRequest('get', '/api/teachers/00000000-0000-0000-0000-000000000000');

      expect(res.status).toBe(404);
    });
  });

  describe('Authentication', () => {
    it('returns 401 when no token is provided', async () => {
      const res = await request(app).get('/api/teachers?school=ALHAADIACADEMY');

      expect(res.status).toBe(401);
    });
  });
});
