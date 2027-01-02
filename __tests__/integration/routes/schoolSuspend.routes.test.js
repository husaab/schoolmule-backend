// Suspending a school from Observe: nobody at it can sign in or go on using it,
// it leaves the public directory, and resuming puts everything back. A school
// that isn't suspended notices nothing. Made-up people and schools only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/google/googleSignIn', () => ({
  ...jest.requireActual('../../../services/google/googleSignIn'), verifySignInCode: jest.fn(),
}));

jest.mock('../../../services/apple/appleSignIn', () => ({
  ...jest.requireActual('../../../services/apple/appleSignIn'), verifyIdentityToken: jest.fn(),
}));

const request = require('supertest');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { verifySignInCode } = require('../../../services/google/googleSignIn');
const { verifyIdentityToken } = require('../../../services/apple/appleSignIn');
const { setSchoolStatus } = require('../../../services/schools/schools');

const OWNER = 'owner@example.test';
const PASSWORD = 'test-password-1';
const PAUSED = { code: 'SCHOOL_SUSPENDED', message: "This school's account is paused. Contact SchoolMule to restore it." };
// PLAYGROUND is the school being suspended, ALHAADIACADEMY the one that must not notice.
const SUSPENDED = 'PLAYGROUND';
const OTHER = 'ALHAADIACADEMY';

describe('Integration: suspending a school', () => {
  let app, pool, hash;
  let network = 0;
  const owners = process.env.PLATFORM_OWNER_EMAILS;

  beforeAll(async () => {
    app = getApp();
    pool = getTestPool();
    hash = await bcrypt.hash(PASSWORD, 4);
  });
  afterAll(() => { if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners; });

  const addUser = async (email, school, role = 'ADMIN') => (await pool.query(
    `INSERT INTO users (email, username, password, password_set_at, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'Test Person', $2, NOW(), 'Test', 'Person', $3, $4, true, true) RETURNING user_id`, [email, hash, school, role])).rows[0].user_id;

  beforeEach(async () => {
    process.env.PLATFORM_OWNER_EMAILS = OWNER;
    network += 1;
    mockSend.mockClear();
    await pool.query(`INSERT INTO schools (school_code, name, signup_listed, signup_position) VALUES ($1, 'Maple Grove Academy', true, 2)`, [SUSPENDED]);
    await pool.query('UPDATE schools SET signup_listed = true, signup_position = 1 WHERE school_code = $1', [OTHER]);
    await addUser(OWNER, OTHER);
    await addUser('admin@example.test', SUSPENDED);
    await addUser('teacher@example.test', SUSPENDED, 'TEACHER');
    await addUser('parent@example.test', SUSPENDED, 'PARENT');
    await addUser('admin.other@example.test', OTHER);
  });

  const call = (method, path, token, body) => {
    const req = request(app)[method](path).set('X-Forwarded-For', `198.51.100.${network}`);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };
  const signIn = (email) => call('post', '/api/auth/login', null, { email, password: PASSWORD });
  const tokenFor = async (email) => {
    const res = await signIn(email);
    expect(res.status).toBe(200);
    return res.body.data.token;
  };
  const suspend = (token, code = SUSPENDED, body = { reason: 'Not a real school' }) => call('post', `/api/observe/schools/${code}/suspend`, token, body);
  const resume = (token, code = SUSPENDED) => call('post', `/api/observe/schools/${code}/resume`, token);
  const answerOf = (res) => ({ status: res.status, code: res.body.code, message: res.body.message });
  const directory = async () => (await call('get', '/api/public/schools')).body.data.map((s) => s.code);

  it('stops every sign-in at the school, and the other school signs in as before', async () => {
    const before = await signIn('admin.other@example.test');
    await suspend(await tokenFor(OWNER));

    for (const email of ['admin@example.test', 'teacher@example.test', 'parent@example.test']) {
      expect(answerOf(await signIn(email))).toEqual({ status: 403, ...PAUSED });
    }
    verifySignInCode.mockResolvedValue({ sub: 'google-1', email: 'admin@example.test', emailVerified: true, givenName: 'Test', familyName: 'Person' });
    expect(answerOf(await call('post', '/api/auth/google', null, { code: 'popup-code', intent: 'login' }))).toEqual({ status: 403, ...PAUSED });
    // A wrong password says nothing about the school.
    expect((await call('post', '/api/auth/login', null, { email: 'admin@example.test', password: 'wrong' })).status).toBe(401);

    const after = await signIn('admin.other@example.test');
    expect(after.status).toBe(200);
    const { token: _a, ...was } = before.body.data;
    const { token: _b, ...is } = after.body.data;
    expect(is).toEqual(was);
  });

  it("stops an account there that holds the owner's address in other capitals", async () => {
    // Saved before the address was guarded; the owner's own account is older.
    const twin = await addUser('Owner@Example.test', SUSPENDED);
    await pool.query("UPDATE users SET created_at = NOW() + interval '1 minute' WHERE user_id = $1", [twin]);
    const token = (await signIn('Owner@Example.test')).body.data.token;
    await suspend(await tokenFor(OWNER));
    expect(answerOf(await signIn('Owner@Example.test'))).toEqual({ status: 403, ...PAUSED });
    expect(answerOf(await call('get', '/api/profile', token))).toEqual({ status: 403, ...PAUSED });
    expect(answerOf(await call('get', '/api/auth/me', token))).toEqual({ status: 403, ...PAUSED });
    // The owner's own account, at a school of its own that is suspended, still gets in.
    await suspend(await tokenFor(OWNER), OTHER);
    expect((await signIn(OWNER)).status).toBe(200);
  });

  it('stops sessions that were already open, on their next request', async () => {
    const owner = await tokenFor(OWNER);
    const [admin, teacher, parent, other] = await Promise.all(
      ['admin@example.test', 'teacher@example.test', 'parent@example.test', 'admin.other@example.test'].map(tokenFor));
    // Asked once first, so each account's access is in the cache when the school is suspended.
    for (const token of [admin, teacher, parent, other]) expect((await call('get', '/api/profile', token)).status).toBe(200);
    const asked = async () => Promise.all(['/api/auth/me', '/api/profile', '/api/admin/roles'].map(async (path) => {
      const { status, body } = await call('get', path, other);
      return { path, status, body };
    }));
    const before = await asked();
    expect(before.map((r) => r.status)).toEqual([200, 200, 200]);

    expect((await suspend(owner)).status).toBe(200);
    for (const token of [admin, teacher, parent]) {
      expect(answerOf(await call('get', '/api/profile', token))).toEqual({ status: 403, ...PAUSED });
      expect(answerOf(await call('get', '/api/auth/me', token))).toEqual({ status: 403, ...PAUSED });
    }
    // The routes that check the token themselves, ahead of the rest.
    for (const [method, path, body] of [
      ['post', '/api/auth/view', { view: 'ADMIN' }],
      ['post', '/api/auth/apple/connect', { identityToken: 'x', nonce: 'y' }],
      ['get', '/api/auth/pending-approvals'],
      ['post', '/api/email/ticket', { subject: 'Hi', description: 'Hello' }],
      ['delete', '/api/auth/delete-user', {}],
    ]) expect([path, answerOf(await call(method, path, admin, body))]).toEqual([path, { status: 403, ...PAUSED }]);
    expect(mockSend).not.toHaveBeenCalled();
    expect((await pool.query("SELECT is_archived FROM users WHERE email = 'admin@example.test'")).rows).toEqual([{ is_archived: false }]);

    expect(await asked()).toEqual(before);

    expect((await resume(owner)).status).toBe(200);
    for (const token of [admin, teacher, parent]) expect((await call('get', '/api/profile', token)).status).toBe(200);
    expect((await call('get', '/api/auth/me', admin)).status).toBe(200);
    expect((await signIn('admin@example.test')).status).toBe(200);
  });

  it('takes no new accounts, by any way of signing up, and sends nothing; the other school still does', async () => {
    await suspend(await tokenFor(OWNER));
    mockSend.mockClear();
    const google = (n) => verifySignInCode.mockResolvedValue({ sub: `google-${n}`, email: `new${n}@example.test`, emailVerified: true, givenName: 'New', familyName: 'Person' });
    const apple = (n) => verifyIdentityToken.mockResolvedValue({ sub: `apple-${n}`, email: `new${n}@example.test`, emailVerified: true, privateEmail: false });
    const WAYS = {
      password: (school, n) => call('post', '/api/auth/register', null, { username: 'New Person', email: `new${n}@example.test`, password: PASSWORD, school, role: 'PARENT' }),
      google: (school, n) => { google(n); return call('post', '/api/auth/google', null, { code: 'popup-code', intent: 'signup', school, role: 'PARENT' }); },
      apple: (school, n) => { apple(n); return call('post', '/api/auth/apple', null, { identityToken: 'x', nonce: 'y', intent: 'signup', school, role: 'PARENT' }); },
    };
    const people = async () => (await pool.query("SELECT email, school::text AS school FROM users WHERE email LIKE 'new%' ORDER BY email")).rows;
    for (const [n, way] of Object.keys(WAYS).entries()) expect([way, answerOf(await WAYS[way](SUSPENDED, n))]).toEqual([way, { status: 403, ...PAUSED }]);
    expect(await people()).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();

    for (const [n, way] of Object.keys(WAYS).entries()) expect([way, (await WAYS[way](OTHER, n)).status]).toEqual([way, 200]);
    expect(await people()).toEqual([0, 1, 2].map((n) => ({ email: `new${n}@example.test`, school: OTHER })));
    expect(mockSend).toHaveBeenCalled();
  });

  it('takes the school off the public directory until it is resumed', async () => {
    const owner = await tokenFor(OWNER);
    expect(await directory()).toEqual([OTHER, SUSPENDED]);
    await suspend(owner);
    expect(await directory()).toEqual([OTHER]);
    await resume(owner);
    expect(await directory()).toEqual([OTHER, SUSPENDED]);
  });

  it("takes its public forms and shop down until it is resumed; the other school's stay up", async () => {
    const owner = await tokenFor(OWNER);
    for (const [school, slug, author] of [[SUSPENDED, 'maple-grove', 'admin@example.test'], [OTHER, 'birch-hill', 'admin.other@example.test']]) {
      await pool.query('UPDATE schools SET slug = $2 WHERE school_code = $1', [school, slug]);
      await pool.query(
        `INSERT INTO registration_forms (school, title, slug, status, created_by) SELECT $1, 'Open house', 'open-house', 'published', user_id FROM users WHERE email = $2`,
        [school, author]);
    }
    const PAGES = ['/api/registration/public/SLUG/open-house', '/api/shop/public/SLUG'];
    const pagesOf = (slug) => Promise.all(PAGES.map(async (path) => {
      const { status, body } = await call('get', path.replace('SLUG', slug));
      return { status, body };
    }));
    const [held, other] = [await pagesOf('maple-grove'), await pagesOf('birch-hill')];
    expect([...held, ...other].map((r) => r.status)).toEqual([200, 200, 200, 200]);

    await suspend(owner);
    expect((await pagesOf('maple-grove')).map((r) => r.status)).toEqual([404, 404]);
    const upload = await call('post', '/api/registration/public/maple-grove/open-house/uploads', null, { fieldId: 'x', fileName: 'a.pdf', sizeBytes: 1, mimeType: 'application/pdf' });
    expect(upload.status).toBe(404);
    expect(await pagesOf('birch-hill')).toEqual(other);

    await resume(owner);
    expect(await pagesOf('maple-grove')).toEqual(held);
  });

  it("never locks the platform owner out, even when their own school is suspended", async () => {
    const owner = await tokenFor(OWNER);
    expect((await suspend(owner, OTHER)).status).toBe(200);
    expect(answerOf(await signIn('admin.other@example.test'))).toEqual({ status: 403, ...PAUSED });

    const again = await tokenFor(OWNER);
    const list = await call('get', '/api/observe/schools', again);
    expect(list.status).toBe(200);
    expect(list.body.data.find((s) => s.code === OTHER).status).toBe('suspended');
    expect((await call('get', '/api/auth/me', again)).status).toBe(200);
    expect((await call('post', '/api/auth/view', again, { view: 'ADMIN' })).status).toBe(200);

    // Someone looking at the site as the owner is not the owner.
    const { iat: _iat, exp: _exp, ...claims } = jwt.decode(again);
    const preview = jwt.sign({ ...claims, impersonator: { userId: claims.userId } }, process.env.JWT_SECRET, { expiresIn: '1h' });
    for (const path of ['/api/profile', '/api/auth/me']) expect([path, answerOf(await call('get', path, preview))]).toEqual([path, { status: 403, ...PAUSED }]);

    expect((await resume(again, OTHER)).status).toBe(200);
  });

  describe('Observe', () => {
    const audits = async () => (await pool.query(
      'SELECT action, summary, changes, actor_user_id FROM audit_log WHERE school::text = $1 ORDER BY ts', [SUSPENDED])).rows;

    it("is the owner's alone", async () => {
      const admin = await tokenFor('admin.other@example.test');
      expect((await suspend(admin)).status).toBe(403);
      expect((await resume(admin)).status).toBe(403);
      expect((await call('get', '/api/observe/schools/signups', admin)).status).toBe(403);
      expect((await pool.query('SELECT status FROM schools WHERE school_code = $1', [SUSPENDED])).rows).toEqual([{ status: 'active' }]);
    });

    it('keeps the reason and the time, takes a new reason without losing the time, and writes each to the audit log', async () => {
      const owner = await tokenFor(OWNER);
      const first = await suspend(owner, SUSPENDED, { reason: '  Not a real school ' });
      expect(first.status).toBe(200);
      expect(first.body.data).toMatchObject({ code: SUSPENDED, status: 'suspended', suspendedReason: 'Not a real school', suspendedAt: expect.any(String) });

      const edited = await suspend(owner, SUSPENDED, { reason: 'Sends spam' });
      expect(edited.status).toBe(200);
      expect(edited.body.data).toMatchObject({ status: 'suspended', suspendedReason: 'Sends spam', suspendedAt: first.body.data.suspendedAt });

      // Pressed again without a word about the reason: it is kept. An empty one clears it.
      expect((await suspend(owner, SUSPENDED, {})).body.data.suspendedReason).toBe('Sends spam');
      expect((await suspend(owner, SUSPENDED, { reason: '' })).body.data.suspendedReason).toBeNull();

      const back = await resume(owner);
      expect(back.status).toBe(200);
      expect(back.body.data).toMatchObject({ status: 'active', suspendedReason: null, suspendedAt: null });
      expect((await resume(owner)).status).toBe(200); // already active: nothing to do, nothing to record

      const rows = await audits();
      expect(rows.map((r) => r.action)).toEqual(['school.suspend', 'school.suspend_reason', 'school.suspend_reason', 'school.resume']);
      expect(rows[0].changes).toEqual([{ key: 'status', label: 'Status', before: 'active', after: 'suspended' }]);
      expect(rows[3].changes).toEqual([{ key: 'status', label: 'Status', before: 'suspended', after: 'active' }]);
      // The owner's note is for the owner: this log belongs to the school.
      expect(JSON.stringify(rows)).not.toMatch(/real school|spam/);
    });

    it('needs no reason, refuses one that is not text, and 404s an unknown school', async () => {
      const owner = await tokenFor(OWNER);
      const bare = await suspend(owner, SUSPENDED, {});
      expect([bare.status, bare.body.data.suspendedReason]).toEqual([200, null]);
      const odd = await suspend(owner, SUSPENDED, { reason: { a: 1 } });
      expect([odd.status, odd.body.code]).toEqual([400, 'BAD_INPUT']);
      expect([(await suspend(owner, 'NOSUCHSCHOOL')).status, (await resume(owner, 'NOSUCHSCHOOL')).status]).toEqual([404, 404]);
    });

    it('lists the sign-ups with where each one got to', async () => {
      const add = (email, ago, fields = {}) => {
        const row = { email, full_name: 'Test Founder', method: 'code', ...fields };
        const keys = Object.keys(row);
        return pool.query(
          `INSERT INTO school_signups (${keys.join(', ')}, created_at) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}, NOW() - $${keys.length + 1}::interval)`,
          [...Object.values(row), ago]);
      };
      const now = new Date();
      await add('sent@example.test', '1 minute');
      await add('known@example.test', '2 minutes', { has_account: true });
      await add('proven@example.test', '3 minutes', { verified_at: now, method: 'google' });
      await add('made@example.test', '4 minutes', { verified_at: now, completed_at: now, school_code: 'MAPLEGROVE' });
      await add('old@example.test', '8 days', { verified_at: now, completed_at: now, school_code: 'OLDSCHOOL' });

      const owner = await tokenFor(OWNER);
      const res = await call('get', '/api/observe/schools/signups', owner);
      expect(res.status).toBe(200);
      expect(res.body.status).toBe('success');
      expect(res.body.data.counts).toEqual({ last7Days: { started: 4, proven: 2, created: 1 } });
      expect(res.body.data.recent.map((r) => [r.email, r.method, r.state, r.schoolCode])).toEqual([
        ['sent@example.test', 'code', 'code_sent', null],
        ['known@example.test', 'code', 'has_account', null],
        ['proven@example.test', 'google', 'proven', null],
        ['made@example.test', 'code', 'created', 'MAPLEGROVE'],
        ['old@example.test', 'code', 'created', 'OLDSCHOOL'],
      ]);
      expect(Object.keys(res.body.data.recent[0]).sort()).toEqual(['cameFrom', 'createdAt', 'email', 'fullName', 'heardFrom', 'method', 'schoolCode', 'state']);

      for (let i = 0; i < 30; i += 1) await add(`more${i}@example.test`, '10 seconds');
      expect((await call('get', '/api/observe/schools/signups', owner)).body.data.recent).toHaveLength(30);
    });
  });

  it('takes effect wherever the status is changed from, at once on this server', async () => {
    const admin = await tokenFor('admin@example.test');
    expect((await call('get', '/api/profile', admin)).status).toBe(200);
    await setSchoolStatus(SUSPENDED, { status: 'suspended' });
    expect((await call('get', '/api/profile', admin)).status).toBe(403);
    expect((await signIn('admin@example.test')).status).toBe(403);
  });
});
