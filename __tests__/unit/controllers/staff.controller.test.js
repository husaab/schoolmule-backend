jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, TEST_SCHOOL } = require('../../helpers/mockAuth');
const { mockQueryResponse, mockQueryError } = require('../../helpers/mockDb');
const { buildStaffRow } = require('../../helpers/factories');
const { v4: uuidv4 } = require('uuid');

const app = getApp();

function authGet(url) {
  const token = mockAdminUser();
  return request(app).get(url).set('Authorization', `Bearer ${token}`);
}
function authPost(url) {
  const token = mockAdminUser();
  return request(app).post(url).set('Authorization', `Bearer ${token}`);
}
function authPatch(url) {
  const token = mockAdminUser();
  return request(app).patch(url).set('Authorization', `Bearer ${token}`);
}
function authDelete(url) {
  const token = mockAdminUser();
  return request(app).delete(url).set('Authorization', `Bearer ${token}`);
}

describe('Staff Controller', () => {
  // ── getStaffBySchool ──────────────────────────────────────────────
  describe('GET /api/staff', () => {
    it('should return 200 with staff members', async () => {
      const row = buildStaffRow();
      mockQueryResponse([row]);
      const res = await authGet(`/api/staff?school=${TEST_SCHOOL}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].staffId).toBe(row.staff_id);
      expect(res.body.data[0].fullName).toBe(row.full_name);
    });

    it('should return 200 with empty array when no staff', async () => {
      mockQueryResponse([]);
      const res = await authGet(`/api/staff?school=${TEST_SCHOOL}`);
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    it("reads the caller's school, never the query's", async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/staff?school=PLAYGROUND');
      expect(res.status).toBe(200);
      const db = require('../../__mocks__/config/database');
      expect(db.query.mock.calls.find(([sql]) => /FROM staff/i.test(sql))[1]).toEqual([TEST_SCHOOL]);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet(`/api/staff?school=${TEST_SCHOOL}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getStaffById ──────────────────────────────────────────────
  describe('GET /api/staff/:staffId', () => {
    it('should return 200 with staff data', async () => {
      const row = buildStaffRow();
      mockQueryResponse([row]);
      const res = await authGet(`/api/staff/${row.staff_id}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.staffId).toBe(row.staff_id);
      expect(res.body.data.staffRole).toBe(row.staff_role);
    });

    it('should return 404 when staff member not found', async () => {
      mockQueryResponse([]);
      const res = await authGet(`/api/staff/${uuidv4()}`);
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet(`/api/staff/${uuidv4()}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── createStaff ──────────────────────────────────────────────
  describe('POST /api/staff', () => {
    it('should return 201 on successful creation', async () => {
      const row = buildStaffRow();
      mockQueryResponse([{ staff_id: row.staff_id }]); // insert
      mockQueryResponse([row]); // the entry as the directory shows it
      const res = await authPost('/api/staff').send({
        school: TEST_SCHOOL,
        fullName: 'Jane Doe',
        staffRole: 'Vice Principal',
        teachingAssignments: 'Grade 5 Math',
        homeroomGrade: 5,
        email: 'jane@school.com',
        phone: '555-0200',
        preferredContact: 'email',
        phoneContactHours: '9am-3pm',
        emailContactHours: '8am-5pm',
      });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('success');
      expect(res.body.data.staffId).toBe(row.staff_id);
      const db = require('../../__mocks__/config/database');
      const insert = db.query.mock.calls.find(([sql]) => /INSERT INTO staff/i.test(sql))[1];
      // "Grade 5 Math" text becomes a one-item list; no account link.
      expect(insert[3]).toBe(JSON.stringify(['Grade 5 Math']));
      expect(insert.at(-1)).toBeNull();
    });

    it('should return 400 when required fields are missing', async () => {
      const res = await authPost('/api/staff').send({ school: TEST_SCHOOL });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
      expect(res.body.message).toMatch(/fullName/);
    });

    it("creates in the caller's school whatever the body says", async () => {
      mockQueryResponse([{ staff_id: 's1' }]);
      mockQueryResponse([{ staff_id: 's1', school: TEST_SCHOOL, full_name: 'Jane', staff_role: 'Teacher' }]);
      const res = await authPost('/api/staff').send({ fullName: 'Jane', staffRole: 'Teacher', school: 'PLAYGROUND' });
      expect(res.status).toBe(201);
      const db = require('../../__mocks__/config/database');
      expect(db.query.mock.calls.find(([sql]) => /INSERT INTO staff/i.test(sql))[1][0]).toBe(TEST_SCHOOL);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('insert failed');
      const res = await authPost('/api/staff').send({
        school: TEST_SCHOOL,
        fullName: 'Jane Doe',
        staffRole: 'Vice Principal',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── updateStaff ──────────────────────────────────────────────
  describe('PATCH /api/staff/:staffId', () => {
    const db = require('../../__mocks__/config/database');
    // The edit runs in a transaction on db._mockClient: lock the row, update it.
    const inTxn = (row) => db._mockClient.query.mockImplementation(async (sql) => {
      if (/FOR UPDATE/i.test(sql)) return { rows: row ? [row] : [] };
      if (/UPDATE staff/i.test(sql)) return { rows: [{ staff_id: row.staff_id }] };
      return { rows: [] };
    });
    const updateParams = () => db._mockClient.query.mock.calls.find(([sql]) => /^\s*UPDATE staff/i.test(sql))[1];

    it('should return 200 on successful update', async () => {
      const row = buildStaffRow({ full_name: 'Old Name', user_id: null });
      inTxn(row);
      mockQueryResponse([{ ...row, full_name: 'Updated Name', staff_role: 'Principal' }]);
      const res = await authPatch(`/api/staff/${row.staff_id}`).send({
        school: TEST_SCHOOL,
        fullName: 'Updated Name',
        staffRole: 'Principal',
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.fullName).toBe('Updated Name');
      // Fields the body leaves out keep their value; '' would clear one.
      expect(updateParams().slice(2, 4)).toEqual(['Updated Name', 'Principal']);
      expect(updateParams()[7]).toBe(row.phone);
    });

    it('clears a field sent as an empty string', async () => {
      const row = buildStaffRow({ user_id: null });
      inTxn(row);
      mockQueryResponse([{ ...row, phone: null }]);
      const res = await authPatch(`/api/staff/${row.staff_id}`).send({ phone: '' });
      expect(res.status).toBe(200);
      expect(updateParams()[7]).toBeNull();
    });

    it("only ever updates a row of the caller's school", async () => {
      inTxn(null);
      const id = uuidv4();
      const res = await authPatch(`/api/staff/${id}`).send({ fullName: 'Updated', school: 'PLAYGROUND' });
      expect(res.status).toBe(404);
      expect(db._mockClient.query.mock.calls.find(([sql]) => /FOR UPDATE/i.test(sql))[1]).toEqual([id, TEST_SCHOOL]);
    });

    it('should return 404 when staff not found', async () => {
      inTxn(null);
      const res = await authPatch(`/api/staff/${uuidv4()}`).send({
        school: TEST_SCHOOL,
        fullName: 'Updated',
      });
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      db._mockClient.query.mockRejectedValue(new Error('update failed'));
      const res = await authPatch(`/api/staff/${uuidv4()}`).send({
        school: TEST_SCHOOL,
        fullName: 'Updated',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── deleteStaff ──────────────────────────────────────────────
  describe('DELETE /api/staff/:staffId', () => {
    it('should return 200 on successful deletion', async () => {
      const row = buildStaffRow();
      mockQueryResponse([row]);
      const res = await authDelete(`/api/staff/${row.staff_id}`).send({
        school: TEST_SCHOOL,
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.message).toMatch(/deleted/i);
    });

    it("only ever deletes a row of the caller's school", async () => {
      mockQueryResponse([]);
      const res = await authDelete(`/api/staff/${uuidv4()}`).send({ school: 'PLAYGROUND' });
      expect(res.status).toBe(404);
      const db = require('../../__mocks__/config/database');
      expect(db.query.mock.calls.find(([sql]) => /DELETE FROM staff/i.test(sql))[1][1]).toBe(TEST_SCHOOL);
    });

    it('should return 404 when staff not found', async () => {
      mockQueryResponse([]);
      const res = await authDelete(`/api/staff/${uuidv4()}`).send({
        school: TEST_SCHOOL,
      });
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('delete failed');
      const res = await authDelete(`/api/staff/${uuidv4()}`).send({
        school: TEST_SCHOOL,
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });
});
