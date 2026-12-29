// A platform owner is known by address (PLATFORM_OWNER_EMAILS), so no school
// admin may move a listed address onto an account they can open. This walks
// the longest way round found in review: free the owner's address, give it to
// a student login, sign in with that student's QR card, turn the login into a
// teacher, and let /me reissue the session. Synthetic identities only.

const mockSend = jest.fn();
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: (...args) => mockSend(...args) } })),
}));

// Chromium is out of scope: only the QR payload on the card matters here.
jest.mock('puppeteer', () => ({
  launch: jest.fn(async () => ({
    newPage: async () => ({ setJavaScriptEnabled: async () => {}, setRequestInterception: async () => {}, on: () => {}, setContent: async () => {}, pdf: async () => Buffer.from('%PDF-1.4 cards'), close: async () => {} }),
    close: async () => {},
  })),
}));

const request = require('supertest');
const QRCode = require('qrcode');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const OWNER = 'owner@example.test';
const OWNER_ID = '550e8400-e29b-41d4-a716-446655440070';
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440071';
const STUDENT_USER = '550e8400-e29b-41d4-a716-446655440072';
const SCHOOL = 'ALHAADIACADEMY';
const asAdmin = { userId: ADMIN_ID, username: 'Test Admin', email: 'admin@example.test', role: 'ADMIN' };

describe("Integration: the platform owner's address stays on the owner's account", () => {
  let app, pool, yearId, studentId;
  const ownerBefore = process.env.PLATFORM_OWNER_EMAILS;

  beforeAll(() => { app = getApp(); pool = getTestPool(); process.env.PLATFORM_OWNER_EMAILS = OWNER; });
  afterAll(() => {
    if (ownerBefore === undefined) delete process.env.PLATFORM_OWNER_EMAILS;
    else process.env.PLATFORM_OWNER_EMAILS = ownerBefore;
  });

  const user = (id, email, first, last, role) => pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, $3, 'hashed', $4, $5, $6, $7, true, true)`, [id, email, `${first} ${last}`, first, last, SCHOOL, role]);
  const student = async (name, email) => (await pool.query(
    `INSERT INTO students (name, grade, school, school_year_id, student_email) VALUES ($1, '2', $2, $3, $4) RETURNING student_id`,
    [name, SCHOOL, yearId, email])).rows[0].student_id;
  const holders = async () => (await pool.query('SELECT user_id FROM users WHERE LOWER(email) = $1', [OWNER])).rows.map((r) => r.user_id);
  const setAddress = (id, email) => pool.query('UPDATE users SET email = $2 WHERE user_id = $1', [id, email]);

  const editUser = (id, body) => authenticatedRequest('put', `/api/users/${id}`, asAdmin).send({ username: 'Test Person', school: SCHOOL, ...body });
  const setStudentEmail = (email) => authenticatedRequest('patch', `/api/admin/student-accounts/${studentId}`, asAdmin).send({ studentEmail: email });
  const invite = (id) => authenticatedRequest('post', '/api/admin/student-accounts/invite', asAdmin).send({ studentIds: [id], consentConfirmed: true });
  const withToken = (url, token) => request(app).get(url).set('Authorization', `Bearer ${token}`);
  // Prints the student's card and scans it, as the admin could.
  const signInWithCard = async () => {
    const spy = jest.spyOn(QRCode, 'toDataURL');
    try {
      await authenticatedRequest('post', '/api/admin/student-accounts/cards.pdf', asAdmin).send({ studentIds: [studentId] });
      return await request(app).post('/api/auth/student-qr').send({ token: spy.mock.calls[0][0] });
    } finally {
      spy.mockRestore();
    }
  };

  beforeEach(async () => {
    mockSend.mockReset();
    mockSend.mockResolvedValue({ data: { id: 'email-1' } });
    yearId = (await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active LIMIT 1', [SCHOOL])).rows[0].school_year_id;
    await user(OWNER_ID, OWNER, 'Test', 'Owner', 'ADMIN');
    await user(ADMIN_ID, asAdmin.email, 'Test', 'Admin', 'ADMIN');
    await user(STUDENT_USER, 'pupil@example.test', 'Test', 'Pupil', 'STUDENT');
    studentId = await student('Test Pupil', 'pupil@example.test');
    await pool.query(
      `INSERT INTO student_accounts (user_id, school, consent_by, consent_at, consent_notice_version, created_by)
       VALUES ($1, $2, $3, NOW(), '2026-10', $3)`, [STUDENT_USER, SCHOOL, ADMIN_ID]);
    await pool.query(
      `INSERT INTO student_account_links (user_id, student_id, school_year_id, linked_by) VALUES ($1, $2, $3, $4)`,
      [STUDENT_USER, studentId, yearId, ADMIN_ID]);
    await pool.query('INSERT INTO school_classroom_settings (school, enabled) VALUES ($1, TRUE)', [SCHOOL]);
  });

  // Each step is refused; the database is then set to what it would have left
  // behind, so the next step is tried as if this one had worked.
  it('refuses every step of the way round through a student login', async () => {
    // 1. Free the address by moving the owner's account off it.
    const moved = await editUser(OWNER_ID, { email: 'moved@example.test', role: 'ADMIN' });
    expect(moved.status).toBe(403);
    expect(await holders()).toEqual([OWNER_ID]);
    await setAddress(OWNER_ID, 'moved@example.test');

    // 2. Give the free address to a student login.
    const given = await setStudentEmail('Owner@Example.test');
    expect(given.status).toBe(409);
    expect(given.body).toMatchObject({ code: 'EMAIL_IN_USE', message: 'Already used by another SchoolMule account.' });
    expect(await holders()).toEqual([]);
    await setAddress(STUDENT_USER, OWNER);

    // 3. A student's own card still signs them in, as a student.
    const card = await signInWithCard();
    expect(card.status).toBe(200);
    expect(card.body.data.role).toBe('STUDENT');
    const { token } = card.body.data;

    // 4. Turn the student login into a teacher, leaving the address as it is.
    const turned = await editUser(STUDENT_USER, { email: OWNER, role: 'TEACHER' });
    expect(turned.status).toBe(404);
    expect((await pool.query('SELECT role FROM users WHERE user_id = $1', [STUDENT_USER])).rows[0].role).toBe('STUDENT');

    // 5. So the session check has no staff session to hand out, and Observe stays shut.
    const me = await withToken('/api/auth/me', token);
    expect(me.body.data.role).toBe('STUDENT');
    expect(me.body.data.token).toBeUndefined();
    expect((await withToken('/api/observe/overview', token)).status).toBe(403);
  });

  it("skips a student invite to a listed address no account holds, and creates nothing", async () => {
    await setAddress(OWNER_ID, 'moved@example.test');
    const second = await student('Second Pupil', 'OWNER@example.test');
    const res = await invite(second);
    expect(res.status).toBe(200);
    expect(res.body.data.results[0]).toMatchObject({ outcome: 'skipped', reason: 'email_in_use', message: 'Already used by another SchoolMule account.' });
    expect(await holders()).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('still lets the owner change their own address', async () => {
    const res = await authenticatedRequest('put', `/api/users/${OWNER_ID}`, { userId: OWNER_ID, username: 'Test Owner', email: OWNER, role: 'ADMIN' })
      .send({ username: 'Test Owner', school: SCHOOL, role: 'ADMIN', email: 'new.owner@example.test' });
    expect(res.status).toBe(200);
    expect(await holders()).toEqual([]);
  });
});
