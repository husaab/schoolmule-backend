jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, mockTeacherUser, TEST_ADMIN_USER_ID, TEST_TEACHER_USER_ID, TEST_SCHOOL } = require('../../helpers/mockAuth');
const { mockQueryResponse, mockQueryError, mockPgError, mockTransactionSequence, mockTransactionError } = require('../../helpers/mockDb');
const { buildUserRow } = require('../../helpers/factories');
const db = require('../../__mocks__/config/database');

const app = getApp();

function authGet(url) {
  const token = mockAdminUser();
  return request(app).get(url).set('Authorization', `Bearer ${token}`);
}
function authPut(url) {
  const token = mockAdminUser();
  return request(app).put(url).set('Authorization', `Bearer ${token}`);
}
function authDelete(url) {
  const token = mockAdminUser();
  return request(app).delete(url).set('Authorization', `Bearer ${token}`);
}

describe('User Controller', () => {
  // ── getAllUser ──────────────────────────────────────────────
  describe('GET /api/users', () => {
    it('should return 200 with all users', async () => {
      const row = buildUserRow();
      mockQueryResponse([row]);
      const res = await authGet('/api/users');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].userId).toBe(row.user_id);
      expect(res.body.data[0].email).toBe(row.email);
      expect(res.body.data[0]).not.toHaveProperty('emailToken');
    });

    it('should return 403 for non-admins', async () => {
      const res = await request(app).get('/api/users').set('Authorization', `Bearer ${mockTeacherUser()}`);
      expect(res.status).toBe(403);
    });

    it('should return 200 with empty array when no users', async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/users');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet('/api/users');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getUsersBySchool ──────────────────────────────────────────────
  describe('GET /api/users/school/:school', () => {
    it('should return 200 with users for the school', async () => {
      const row = buildUserRow({ school: TEST_SCHOOL });
      mockQueryResponse([row]);
      const res = await authGet(`/api/users/school/${TEST_SCHOOL}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].school).toBe(TEST_SCHOOL);
    });

    it('should return 403 for another school', async () => {
      const res = await authGet('/api/users/school/PLAYGROUND');
      expect(res.status).toBe(403);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet(`/api/users/school/${TEST_SCHOOL}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getUserByEmail ──────────────────────────────────────────────
  describe('GET /api/users/email/:email', () => {
    it('should return 200 with user data', async () => {
      const row = buildUserRow({ email: 'found@test.com' });
      mockQueryResponse([row]);
      const res = await authGet('/api/users/email/found@test.com');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.email).toBe('found@test.com');
    });

    it('should return 404 when user not found', async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/users/email/notfound@test.com');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet('/api/users/email/error@test.com');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getUser ──────────────────────────────────────────────
  describe('GET /api/users/:id', () => {
    it('should return 200 with user data', async () => {
      const row = buildUserRow({ user_id: TEST_ADMIN_USER_ID });
      mockQueryResponse([row]);
      const res = await authGet(`/api/users/${TEST_ADMIN_USER_ID}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.userId).toBe(TEST_ADMIN_USER_ID);
    });

    it('should return 404 when user not found', async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/users/00000000-0000-0000-0000-000000000099');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet('/api/users/00000000-0000-0000-0000-000000000099');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── deleteUser ──────────────────────────────────────────────
  describe('DELETE /api/users/:id', () => {
    it('should return 200 on successful deletion', async () => {
      mockQueryResponse([buildUserRow({ user_id: '00000000-0000-0000-0000-000000000001' })]);
      mockQueryResponse([{ count: 0 }]); // leads no classes
      mockQueryResponse([], 1);
      const res = await authDelete('/api/users/00000000-0000-0000-0000-000000000001');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.message).toMatch(/deleted/i);
    });

    it('should return 409 when the user still leads classes', async () => {
      mockQueryResponse([buildUserRow({ user_id: '00000000-0000-0000-0000-000000000001' })]);
      mockQueryResponse([{ count: 3 }]);
      const res = await authDelete('/api/users/00000000-0000-0000-0000-000000000001');
      expect(res.status).toBe(409);
      expect(res.body.message).toMatch(/archive/i);
    });

    it('should return 403 when the user belongs to another school', async () => {
      mockQueryResponse([buildUserRow({ school: 'PLAYGROUND' })]);
      const res = await authDelete('/api/users/00000000-0000-0000-0000-000000000001');
      expect(res.status).toBe(403);
    });

    it('should return 403 for non-admins', async () => {
      mockQueryResponse([buildUserRow()]);
      const res = await request(app)
        .delete('/api/users/00000000-0000-0000-0000-000000000001')
        .set('Authorization', `Bearer ${mockTeacherUser()}`);
      expect(res.status).toBe(403);
    });

    it('should return 404 when user not found', async () => {
      mockQueryResponse([], 0);
      const res = await authDelete('/api/users/00000000-0000-0000-0000-000000000099');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('delete failed');
      const res = await authDelete('/api/users/00000000-0000-0000-0000-000000000099');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── updateUser ──────────────────────────────────────────────
  describe('PUT /api/users/:id', () => {
    it('should return 200 on successful update', async () => {
      mockQueryResponse([buildUserRow({ user_id: '00000000-0000-0000-0000-000000000001' })]);
      mockQueryResponse([], 1);
      const res = await authPut('/api/users/00000000-0000-0000-0000-000000000001').send({
        email: 'updated@test.com',
        username: 'Updated User',
        school: TEST_SCHOOL,
        role: 'TEACHER',
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });

    it('should return 400 when required fields are missing', async () => {
      const res = await authPut('/api/users/00000000-0000-0000-0000-000000000001').send({
        email: 'test@test.com',
      });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
    });

    it('should return 404 when user not found', async () => {
      mockQueryResponse([], 0);
      const res = await authPut('/api/users/00000000-0000-0000-0000-000000000099').send({
        email: 'test@test.com',
        username: 'Test',
        school: TEST_SCHOOL,
        role: 'TEACHER',
      });
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 403 when a non-admin changes their own role', async () => {
      mockQueryResponse([buildUserRow({ user_id: TEST_TEACHER_USER_ID, role: 'TEACHER' })]);
      const res = await request(app)
        .put(`/api/users/${TEST_TEACHER_USER_ID}`)
        .set('Authorization', `Bearer ${mockTeacherUser()}`)
        .send({ email: 'user@test.com', username: 'Test User', school: TEST_SCHOOL, role: 'ADMIN' });
      expect(res.status).toBe(403);
    });

    it('should let a non-admin update their own username', async () => {
      mockQueryResponse([buildUserRow({ user_id: TEST_TEACHER_USER_ID, role: 'TEACHER' })]);
      mockQueryResponse([], 1);
      const res = await request(app)
        .put(`/api/users/${TEST_TEACHER_USER_ID}`)
        .set('Authorization', `Bearer ${mockTeacherUser()}`)
        .send({ email: 'user@test.com', username: 'New Name', school: TEST_SCHOOL, role: 'TEACHER' });
      expect(res.status).toBe(200);
    });

    it('should return 403 when a non-admin edits someone else', async () => {
      mockQueryResponse([buildUserRow()]);
      const res = await request(app)
        .put('/api/users/00000000-0000-0000-0000-000000000001')
        .set('Authorization', `Bearer ${mockTeacherUser()}`)
        .send({ email: 'user@test.com', username: 'Test User', school: TEST_SCHOOL, role: 'TEACHER' });
      expect(res.status).toBe(403);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('update failed');
      const res = await authPut('/api/users/00000000-0000-0000-0000-000000000001').send({
        email: 'test@test.com',
        username: 'Test User',
        school: TEST_SCHOOL,
        role: 'TEACHER',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // users.email is unique only as typed and the platform owner is known by
  // address, so a changed address is refused in any spelling.
  describe('PUT /api/users/:id with a new email', () => {
    const OWNER = 'owner@example.test';
    const TAKEN = { status: 'failed', message: 'An account with this email already exists' };
    const ownerBefore = process.env.PLATFORM_OWNER_EMAILS;
    beforeAll(() => { process.env.PLATFORM_OWNER_EMAILS = OWNER; });
    afterAll(() => {
      if (ownerBefore === undefined) delete process.env.PLATFORM_OWNER_EMAILS;
      else process.env.PLATFORM_OWNER_EMAILS = ownerBefore;
    });

    const updates = () => db.query.mock.calls.filter(([sql]) => /UPDATE users/i.test(sql));
    const row = (email, over = {}) => buildUserRow({ user_id: TEST_TEACHER_USER_ID, role: 'TEACHER', email, ...over });
    const save = (email, { token = mockTeacherUser(), role = 'TEACHER' } = {}) => request(app)
      .put(`/api/users/${TEST_TEACHER_USER_ID}`)
      .set('Authorization', `Bearer ${token}`)
      .send({ email, username: 'Test Teacher', school: TEST_SCHOOL, role });

    it.each([
      ['as it is', OWNER],
      ['in other capitals', 'Owner@Example.test'],
      ['with spaces around it', ' Owner@example.test '],
      ['with a look-alike capital JavaScript lowercases to a plain k', 'KIM@example.test'.replace('K', '\u212a')],
    ])("refuses the platform owner's address %s, writing nothing", async (_how, email) => {
      process.env.PLATFORM_OWNER_EMAILS = `${OWNER}, kim@example.test`;
      mockQueryResponse([row('teacher@example.test')]);
      const res = await save(email);
      process.env.PLATFORM_OWNER_EMAILS = OWNER;
      expect(res.status).toBe(409);
      expect(res.body).toEqual(TAKEN);
      expect(updates()).toHaveLength(0);
    });

    it("refuses another account's address in other capitals with the same answer, writing nothing", async () => {
      mockQueryResponse([row('teacher@example.test')]);
      mockQueryResponse([buildUserRow({ email: 'pat.example@example.test' })]);
      const res = await save('Pat.Example@Example.test');
      expect(res.status).toBe(409);
      expect(res.body).toEqual(TAKEN);
      expect(db.query.mock.calls.some(([sql, params]) => /LOWER\(email\) = LOWER\(\$1\)/.test(sql) && params[0] === 'Pat.Example@Example.test')).toBe(true);
      expect(updates()).toHaveLength(0);
    });

    it("refuses the owner's address when a full admin puts it on someone else's account", async () => {
      mockQueryResponse([row('teacher@example.test')]);
      const res = await save('OWNER@example.test', { token: mockAdminUser() });
      expect(res.status).toBe(409);
      expect(updates()).toHaveLength(0);
    });

    it('saves a fresh address as before', async () => {
      mockQueryResponse([row('teacher@example.test')]);
      mockQueryResponse([]);
      mockQueryResponse([], 1);
      const res = await save('Fresh.Address@example.test');
      expect(res.status).toBe(200);
      expect(updates()).toHaveLength(1);
      expect(updates()[0][1]).toEqual(['Fresh.Address@example.test', 'Test Teacher', 'Test', 'Teacher', TEST_SCHOOL, 'TEACHER', TEST_TEACHER_USER_ID]);
    });

    it("lets someone change the capitals of their own address (only their own row matches)", async () => {
      mockQueryResponse([row('teacher@example.test')]);
      mockQueryResponse([row('teacher@example.test')]);
      const res = await save('Teacher@example.test');
      expect(res.status).toBe(200);
      expect(updates()).toHaveLength(1);
    });

    it('lets the platform owner change the capitals of their own address', async () => {
      const own = row(OWNER);
      mockQueryResponse([own]);
      mockQueryResponse([own]);
      const res = await save('Owner@example.test');
      expect(res.status).toBe(200);
      expect(updates()).toHaveLength(1);
    });

    it.each([
      ['to a fresh address', 'moved@example.test'],
      ['to other capitals', 'Owner@example.test'],
    ])("refuses another full admin moving the owner's account %s", async (_how, email) => {
      mockQueryResponse([row(OWNER)]);
      const res = await save(email, { token: mockAdminUser() });
      expect(res.status).toBe(403);
      expect(updates()).toHaveLength(0);
    });

    it("still lets another full admin save the owner's account with its address unchanged", async () => {
      mockQueryResponse([row(OWNER)]);
      expect((await save(OWNER, { token: mockAdminUser() })).status).toBe(200);
      expect(updates()).toHaveLength(1);
    });

    it('still lets the owner move to another address themselves', async () => {
      mockQueryResponse([row(OWNER)]);
      expect((await save('new.owner@example.test')).status).toBe(200);
      expect(updates()).toHaveLength(1);
    });

    it.each(['TEACHER', 'STUDENT'])('never edits a student login, even for a full admin (role sent: %s)', async (role) => {
      mockQueryResponse([row('pupil@example.test', { role: 'STUDENT' })]);
      const res = await save('pupil@example.test', { token: mockAdminUser(), role });
      expect(res.status).toBe(404);
      expect(updates()).toHaveLength(0);
    });

    it('saves the address without the spaces around it', async () => {
      mockQueryResponse([row('teacher@example.test')]);
      mockQueryResponse([]);
      expect((await save(' \tFresh@example.test ')).status).toBe(200);
      expect(updates()[0][1][0]).toBe('Fresh@example.test');
    });

    it('answers 400 to an address that is not text or is only spaces', async () => {
      for (const email of [['owner@example.test'], { a: 1 }, '   ']) {
        expect((await save(email)).status).toBe(400);
      }
      expect(updates()).toHaveLength(0);
    });

    it('answers the same 409 when another save takes the address first (23505)', async () => {
      mockQueryResponse([row('teacher@example.test')]);
      mockQueryResponse([]);
      mockPgError('23505');
      const res = await save('fresh@example.test');
      expect(res.status).toBe(409);
      expect(res.body).toEqual(TAKEN);
    });

    it('saves a new name on an account whose unchanged address differs from another by capitals only', async () => {
      mockQueryResponse([row('Teacher@example.test')]);
      const res = await save('Teacher@example.test');
      expect(res.status).toBe(200);
      expect(updates()).toHaveLength(1);
    });
  });

  // ── updatePassword ──────────────────────────────────────────────
  describe('PUT /api/users/:id/password', () => {
    it('should return 200 on successful password change', async () => {
      const bcrypt = require('bcrypt');
      const hashedOld = await bcrypt.hash('OldPassword1!', 10);

      // Transaction: BEGIN, SELECT password, UPDATE, COMMIT
      mockTransactionSequence([
        { rows: [{ password: hashedOld }] },
        { rows: [] },
      ]);

      const res = await authPut(`/api/users/${TEST_ADMIN_USER_ID}/password`).send({
        oldPassword: 'OldPassword1!',
        newPassword: 'NewPassword1!',
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
    });

    it('should return 403 when changing someone else\'s password', async () => {
      const res = await authPut('/api/users/00000000-0000-0000-0000-000000000099/password').send({
        oldPassword: 'OldPassword1!',
        newPassword: 'NewPassword1!',
      });
      expect(res.status).toBe(403);
    });

    it('should return 404 when user not found', async () => {
      // Transaction: BEGIN, SELECT password returns empty
      mockTransactionSequence([
        { rows: [] },
      ]);
      const res = await authPut(`/api/users/${TEST_ADMIN_USER_ID}/password`).send({
        oldPassword: 'OldPassword1!',
        newPassword: 'NewPassword1!',
      });
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 400 CURRENT_PASSWORD_WRONG (never 401, which signs the person out) when old password is incorrect', async () => {
      const bcrypt = require('bcrypt');
      const hashedOld = await bcrypt.hash('CorrectPassword1!', 10);

      mockTransactionSequence([
        { rows: [{ password: hashedOld }] },
      ]);

      const res = await authPut(`/api/users/${TEST_ADMIN_USER_ID}/password`).send({
        oldPassword: 'WrongPassword1!',
        newPassword: 'NewPassword1!',
      });
      expect(res.status).toBe(400);
      expect(res.body.code).toBe('CURRENT_PASSWORD_WRONG');
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockTransactionError(0, 'DB error');
      const res = await authPut(`/api/users/${TEST_ADMIN_USER_ID}/password`).send({
        oldPassword: 'OldPassword1!',
        newPassword: 'NewPassword1!',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });
});
