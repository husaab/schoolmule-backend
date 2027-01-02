jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, TEST_SCHOOL } = require('../../helpers/mockAuth');
const { mockQueryResponse, mockQueryError, mockPgError } = require('../../helpers/mockDb');
const { buildSchoolRow } = require('../../helpers/factories');
const { v4: uuidv4 } = require('uuid');
const db = require('../../__mocks__/config/database');
const nameCache = require('../../../services/schools/nameCache');

const app = getApp();

function authGet(url) {
  const token = mockAdminUser();
  return request(app).get(url).set('Authorization', `Bearer ${token}`);
}
function authPost(url) {
  const token = mockAdminUser();
  return request(app).post(url).set('Authorization', `Bearer ${token}`);
}
function authPut(url) {
  const token = mockAdminUser();
  return request(app).put(url).set('Authorization', `Bearer ${token}`);
}
function authDelete(url) {
  const token = mockAdminUser();
  return request(app).delete(url).set('Authorization', `Bearer ${token}`);
}

// Listing, creating and deleting schools is the platform owner's job; the
// test admin is made the owner here (restored after).
const ownerBefore = process.env.PLATFORM_OWNER_EMAILS;
beforeAll(() => { process.env.PLATFORM_OWNER_EMAILS = 'admin@test.com'; });
afterAll(() => { process.env.PLATFORM_OWNER_EMAILS = ownerBefore; });

describe('School Controller', () => {
  // ── getAllSchools ──────────────────────────────────────────────
  describe('GET /api/schools', () => {
    it('should return 200 with all schools', async () => {
      const row = buildSchoolRow();
      mockQueryResponse([row]);
      const res = await authGet('/api/schools');
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data).toHaveLength(1);
      expect(res.body.data[0].schoolId).toBe(row.school_id);
      expect(res.body.data[0].schoolCode).toBe(row.school_code);
    });

    it('should return 200 with empty array when no schools', async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/schools');
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual([]);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet('/api/schools');
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getSchoolByCode ──────────────────────────────────────────────
  describe('GET /api/schools/:code', () => {
    it('should return 200 with school data', async () => {
      const row = buildSchoolRow({ school_code: TEST_SCHOOL });
      mockQueryResponse([row]);
      const res = await authGet(`/api/schools/${TEST_SCHOOL}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.schoolCode).toBe(TEST_SCHOOL);
    });

    it('should return 404 when school not found', async () => {
      mockQueryResponse([]);
      const res = await authGet('/api/schools/NONEXISTENT');
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet(`/api/schools/${TEST_SCHOOL}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── getSchoolById ──────────────────────────────────────────────
  describe('GET /api/schools/id/:id', () => {
    it('should return 200 with school data', async () => {
      const row = buildSchoolRow();
      mockQueryResponse([row]);
      const res = await authGet(`/api/schools/id/${row.school_id}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.schoolId).toBe(row.school_id);
    });

    it('should return 404 when school not found', async () => {
      mockQueryResponse([]);
      const res = await authGet(`/api/schools/id/${uuidv4()}`);
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('DB error');
      const res = await authGet(`/api/schools/id/${uuidv4()}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── createSchool ──────────────────────────────────────────────
  describe('POST /api/schools', () => {
    it('should return 201 on successful creation', async () => {
      const row = buildSchoolRow({ school_code: 'NEWSCHOOL', name: 'New School' });
      mockQueryResponse([row]);
      const res = await authPost('/api/schools').send({
        schoolCode: 'NEWSCHOOL',
        name: 'New School',
        address: '456 School Ave',
        phone: '555-1234',
        email: 'info@newschool.com',
        timezone: 'America/Toronto',
      });
      expect(res.status).toBe(201);
      expect(res.body.status).toBe('success');
      expect(res.body.data.schoolCode).toBe('NEWSCHOOL');
      expect(nameCache.lookup('NEWSCHOOL')).toBe('New School');
    });

    it('should return 400 when schoolCode is missing', async () => {
      const res = await authPost('/api/schools').send({ name: 'Test' });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
      expect(res.body.message).toMatch(/school code/i);
    });

    it('should return 400 when name is missing', async () => {
      const res = await authPost('/api/schools').send({ schoolCode: 'TEST' });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
      expect(res.body.message).toMatch(/name/i);
    });

    it('should return 409 on duplicate school code', async () => {
      mockPgError('23505', 'unique constraint violation');
      const res = await authPost('/api/schools').send({
        schoolCode: TEST_SCHOOL,
        name: 'Duplicate School',
      });
      expect(res.status).toBe(409);
      expect(res.body.status).toBe('failed');
      expect(res.body.message).toMatch(/already exists/i);
    });

    it('should return 500 on database error', async () => {
      mockQueryError('insert failed');
      const res = await authPost('/api/schools').send({
        schoolCode: 'NEWSCHOOL',
        name: 'New School',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── updateSchool ──────────────────────────────────────────────
  describe('PUT /api/schools/:id', () => {
    it('should return 200 on successful update', async () => {
      const row = buildSchoolRow({ name: 'Updated School' });
      mockQueryResponse([row]); // own-school lookup
      mockQueryResponse([row]);
      const res = await authPut(`/api/schools/${row.school_id}`).send({
        name: 'Updated School',
        address: '789 Updated Ave',
      });
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.name).toBe('Updated School');
    });

    it('should return 400 when name is missing', async () => {
      const res = await authPut(`/api/schools/${uuidv4()}`).send({
        address: '789 Updated Ave',
      });
      expect(res.status).toBe(400);
      expect(res.body.status).toBe('failed');
    });

    it('should return 404 when school not found', async () => {
      mockQueryResponse([]);
      const res = await authPut(`/api/schools/${uuidv4()}`).send({
        name: 'Test School',
      });
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('update failed');
      const res = await authPut(`/api/schools/${uuidv4()}`).send({
        name: 'Test School',
      });
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });

  // ── deleteSchool ──────────────────────────────────────────────
  describe('DELETE /api/schools/:id', () => {
    it('should return 200 on successful deletion', async () => {
      const row = buildSchoolRow();
      nameCache.set(row.school_code, row.name);
      mockQueryResponse([row]);
      const res = await authDelete(`/api/schools/${row.school_id}`);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.message).toMatch(/deleted/i);
      expect(nameCache.lookup(row.school_code)).toBeUndefined();
    });

    it('should return 404 when school not found', async () => {
      mockQueryResponse([]);
      const res = await authDelete(`/api/schools/${uuidv4()}`);
      expect(res.status).toBe(404);
      expect(res.body.status).toBe('failed');
    });

    it('should return 500 on database error', async () => {
      mockQueryError('delete failed');
      const res = await authDelete(`/api/schools/${uuidv4()}`);
      expect(res.status).toBe(500);
      expect(res.body.status).toBe('failed');
    });
  });
});

// ── sender identity fields ──────────────────────────────────────
describe('school sender settings', () => {
  it('exposes the From addresses parents see and the reply-to list', async () => {
    const row = buildSchoolRow({
      school_code: 'ALHAADIACADEMY', name: 'Al Haadi Academy', slug: 'al-haadi-academy',
      email_sending_domain: null, email_reply_to: ['admin@school.example'],
    });
    mockQueryResponse([row]);
    const res = await authGet('/api/schools/ALHAADIACADEMY');
    expect(res.status).toBe(200);
    expect(res.body.data.emailSendingDomain).toBeNull();
    expect(res.body.data.emailReplyTo).toEqual(['admin@school.example']);
    // MAIL_DOMAIN is test.com in unit tests
    expect(res.body.data.emailAddresses).toEqual({ academics: 'academics@test.com', messages: 'messages@test.com' });
  });

  it('uses role addresses on a verified school domain', async () => {
    const row = buildSchoolRow({ school_code: 'ALHAADIACADEMY', email_sending_domain: 'alhaadiacademy.ca', email_reply_to: [] });
    mockQueryResponse([row]);
    const res = await authGet('/api/schools/ALHAADIACADEMY');
    expect(res.body.data.emailAddresses).toEqual({ academics: 'academics@alhaadiacademy.ca', messages: 'messages@alhaadiacademy.ca' });
  });

  it('PUT accepts a comma-separated reply-to list, lowercased and deduped', async () => {
    const row = buildSchoolRow({ email_reply_to: ['a@x.ca', 'b@x.ca'] });
    mockQueryResponse([row]); // own-school lookup
    mockQueryResponse([row]);
    const res = await authPut(`/api/schools/${row.school_id}`).send({ name: row.name, emailReplyTo: 'A@x.ca, b@x.ca,a@x.ca' });
    expect(res.status).toBe(200);
    const params = db.query.mock.calls.at(-1)[1];
    expect(params[7]).toEqual(['a@x.ca', 'b@x.ca']);
    expect(params[8]).toBe(row.school_id);
  });

  it('PUT leaves the reply-to list alone when it is not sent', async () => {
    const row = buildSchoolRow();
    mockQueryResponse([row]); // own-school lookup
    mockQueryResponse([row]);
    await authPut(`/api/schools/${row.school_id}`).send({ name: row.name });
    expect(db.query.mock.calls.at(-1)[1][7]).toBeNull();
  });

  it('PUT rejects an entry with no @ and a non-list body instead of silently clearing the list', async () => {
    let res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S', emailReplyTo: 'foo' });
    expect(res.status).toBe(400);
    res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S', emailReplyTo: { nope: true } });
    expect(res.status).toBe(400);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('exposes the principal and board report cards print', async () => {
    mockQueryResponse([buildSchoolRow({ principal_name: 'Principal Sample', board_name: 'Private' })]);
    let res = await authGet('/api/schools/ALHAADIACADEMY');
    expect(res.body.data).toMatchObject({ principalName: 'Principal Sample', boardName: 'Private' });
    mockQueryResponse([buildSchoolRow()]);
    res = await authGet('/api/schools/ALHAADIACADEMY');
    expect(res.body.data).toMatchObject({ principalName: '', boardName: '' });
  });

  it('PUT saves the principal and board, trimmed; leaving them out keeps them; null clears', async () => {
    const row = buildSchoolRow();
    mockQueryResponse([row]); // own-school lookup
    mockQueryResponse([row]);
    await authPut(`/api/schools/${row.school_id}`).send({ name: row.name, principalName: '  Principal Sample ', boardName: 'Private' });
    expect(db.query.mock.calls.at(-1)[1].slice(8)).toEqual([row.school_id, 'Principal Sample', 'Private', null]);

    mockQueryResponse([row]);
    mockQueryResponse([row]);
    await authPut(`/api/schools/${row.school_id}`).send({ name: row.name });
    expect(db.query.mock.calls.at(-1)[1].slice(9)).toEqual([null, null, null]);

    mockQueryResponse([row]);
    mockQueryResponse([row]);
    await authPut(`/api/schools/${row.school_id}`).send({ name: row.name, principalName: null, boardName: '' });
    expect(db.query.mock.calls.at(-1)[1].slice(9)).toEqual(['', '', null]);
  });

  it('PUT saves the report wording, leaves it alone when left out, and refuses any other word', async () => {
    const row = buildSchoolRow({ report_wording: 'islamic' });
    mockQueryResponse([row]);
    mockQueryResponse([row]);
    const res = await authPut(`/api/schools/${row.school_id}`).send({ name: row.name, reportWording: 'islamic' });
    expect(res.body.data.reportWording).toBe('islamic');
    expect(db.query.mock.calls.at(-1)[1].at(-1)).toBe('islamic');

    for (const reportWording of ['catholic', '', null, 1]) {
      const bad = await authPut(`/api/schools/${row.school_id}`).send({ name: row.name, reportWording });
      expect(bad.status).toBe(400);
    }
  });

  it('PUT rejects a principal or board that is not text or too long', async () => {
    let res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S', principalName: 42 });
    expect(res.status).toBe(400);
    res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S', boardName: 'x'.repeat(121) });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/Board/);
    expect(db.query).not.toHaveBeenCalled();
  });

  it('PUT rejects a malformed reply-to address', async () => {
    const res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S', emailReplyTo: ['ok@x.ca', 'nope@'] });
    expect(res.status).toBe(400);
    expect(res.body.message).toMatch(/nope@/);
    expect(db.query).not.toHaveBeenCalled();
  });
});

describe('RBAC on /api/schools', () => {
  const { giveRole } = require('../../helpers/mockAccess');
  const { TEST_ADMIN_USER_ID } = require('../../helpers/mockAuth');

  it('keeps school-wide routes for the platform owner', async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'someone-else@test.com';
    try {
      expect((await authGet('/api/schools')).status).toBe(403);
      expect((await authPost('/api/schools').send({ schoolCode: 'X', name: 'X' })).status).toBe(403);
      expect((await authDelete(`/api/schools/${uuidv4()}`)).status).toBe(403);
    } finally {
      process.env.PLATFORM_OWNER_EMAILS = 'admin@test.com';
    }
  });

  it("never shows staff another school's record", async () => {
    process.env.PLATFORM_OWNER_EMAILS = '';
    try {
      const res = await authGet('/api/schools/PLAYGROUND');
      expect(res.status).toBe(404);
      mockQueryResponse([buildSchoolRow({ school_code: 'PLAYGROUND' })]);
      expect((await authGet(`/api/schools/id/${uuidv4()}`)).status).toBe(404);
      mockQueryResponse([buildSchoolRow({ school_code: 'PLAYGROUND' })]);
      const put = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'Taken over' });
      expect(put.status).toBe(404);
      expect(db.query.mock.calls.some(([sql]) => /UPDATE schools/.test(sql))).toBe(false);
    } finally {
      process.env.PLATFORM_OWNER_EMAILS = 'admin@test.com';
    }
  });

  it("never shows another school's record to a second account holding the owner's address in other capitals", async () => {
    const token = mockAdminUser({ userId: uuidv4(), email: 'ADMIN@test.com' });
    db.query.mockOwnerAccountResponseOnce({ rows: [{ holds: false }] });
    mockQueryResponse([buildSchoolRow({ school_code: 'PLAYGROUND' })]);
    const res = await request(app).get('/api/schools/PLAYGROUND').set('Authorization', `Bearer ${token}`);
    expect(res.status).toBe(404);
  });

  it('needs school setup to edit the school', async () => {
    giveRole(TEST_ADMIN_USER_ID, ['scheduling']);
    const res = await authPut(`/api/schools/${uuidv4()}`).send({ name: 'S' });
    expect(res.status).toBe(403);
  });
});
