// Inside a school that made itself: what its founder's session says, and the
// Get started page's API (/api/school-setup: the checklist, the school's own
// logo, its sign-up page's QR code). Everyone acts on their own school only.
// Made-up people and schools only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/google/googleSignIn', () => ({
  ...jest.requireActual('../../../services/google/googleSignIn'), verifySignInCode: jest.fn(),
}));

const request = require('supertest');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const supabase = require('../../__mocks__/config/supabaseClient');
const nameCache = require('../../../services/schools/nameCache');
const { verifySignInCode } = require('../../../services/google/googleSignIn');

const FOUNDER = 'founder@example.test';
const PASSWORD = 'test-password-1';
const MAPLE = 'MAPLEGROVE';
const OLD = 'ALHAADIACADEMY'; // a school the owner made: nothing about it may change
const DAY = 24 * 60 * 60 * 1000;
const NEW_FIELDS = ['highSchool', 'schoolBilling', 'schoolSetupOpen', 'schoolSlug', 'schoolTrialEndsAt', 'schoolReportWording'];
const ROUTES = [
  ['get', ''], ['post', '/shared'], ['post', '/dismiss'], ['post', '/reopen'], ['put', '/logo'], ['delete', '/logo'], ['get', '/signup-qr'],
];

describe('Integration: setting up a school from the inside', () => {
  let app, pool, hash, founder;
  let network = 0;
  const env = { ...process.env };

  beforeAll(async () => {
    app = getApp();
    pool = getTestPool();
    hash = await bcrypt.hash(PASSWORD, 4);
  });
  afterAll(() => { if (env.SELF_SERVE_SIGNUP === undefined) delete process.env.SELF_SERVE_SIGNUP; else process.env.SELF_SERVE_SIGNUP = env.SELF_SERVE_SIGNUP; });

  const call = (method, path, token, body) => {
    const req = request(app)[method](path).set('X-Forwarded-For', `198.51.100.${network}`);
    if (token) req.set('Authorization', `Bearer ${token}`);
    return req.send(body);
  };
  const setup = (method, path, token, body) => call(method, `/api/school-setup${path}`, token, body);
  const ok = async (sending) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toMatchObject({ status: 200, body: { status: 'success' } });
    return res.body.data;
  };

  // The founder comes in the way a real one does: Google proves the address, then the school is made.
  beforeEach(async () => {
    process.env.SELF_SERVE_SIGNUP = 'on';
    network += 1;
    supabase._reset();
    verifySignInCode.mockResolvedValue({
      sub: 'google-founder', email: FOUNDER, emailVerified: true, givenName: 'Test', familyName: 'Founder', name: 'Test Founder',
    });
    const { ticket } = await ok(call('post', '/api/public/school-signup/google', null, { code: 'popup-code' }));
    founder = await ok(call('post', '/api/public/school-signup/school', null, {
      ticket, schoolName: 'Maple Grove Academy', linkName: 'maplegrove', grades: ['JK', '1'], sizeBand: 'under_50', acceptTerms: true,
    }));
  });
  afterEach(() => nameCache.clear());

  const addRole = async (school, permissions) => (await pool.query(
    'INSERT INTO staff_roles (school, name, permissions) VALUES ($1, $2, $3) RETURNING role_id',
    [school, `Office: ${permissions.join(', ')}`, permissions])).rows[0].role_id;
  const addUser = async (email, { school = MAPLE, role = 'TEACHER', permissions, archived = false } = {}) => (await pool.query(
    `INSERT INTO users (email, username, password, password_set_at, first_name, last_name, school, role, is_verified, is_verified_school, staff_role_id, is_archived)
     VALUES ($1, 'Test Person', $2, NOW(), 'Test', 'Person', $3, $4, true, true, $5, $6) RETURNING user_id`,
    [email, hash, school, role, permissions ? await addRole(school, permissions) : null, archived])).rows[0].user_id;
  // Sign-ins answer { success, data }, the setup API { status, data }.
  const sessionIn = (res) => {
    expect({ status: res.status, body: res.body }).toMatchObject({ status: 200, body: { success: true } });
    return res.body.data;
  };
  const signIn = async (email) => sessionIn(await call('post', '/api/auth/login', null, { email, password: PASSWORD }));
  const as = async (email, options) => { await addUser(email, options); return (await signIn(email)).token; };
  const me = async (token) => sessionIn(await call('get', '/api/auth/me', token));
  const schoolRow = async (code) => (await pool.query('SELECT * FROM schools WHERE school_code::text = $1', [code])).rows[0];
  const addStudent = async (school, more = {}) => {
    const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school::text = $1 AND is_active', [school]);
    const { rows: [student] } = await pool.query(
      `INSERT INTO students_all (name, school, grade, school_year_id, previous_student_id, deleted_at)
       VALUES ('Test Student', $1, '1', $2, $3, $4) RETURNING student_id`,
      [school, year?.school_year_id ?? null, more.previous ?? null, more.deleted ? new Date() : null]);
    return student.student_id;
  };
  const png = () => sharp({ create: { width: 200, height: 200, channels: 4, background: { r: 10, g: 120, b: 60, alpha: 1 } } }).png().toBuffer();
  const putLogo = async (token, file, options = { filename: 'logo.png', contentType: 'image/png' }) => {
    const req = request(app).put('/api/school-setup/logo').set('X-Forwarded-For', `198.51.100.${network}`).set('Authorization', `Bearer ${token}`);
    return file === undefined ? req : req.attach('logo', file, options);
  };

  describe('the session', () => {
    it("the founder's says where the sign-up page is, when the trial ends and that the checklist is open", async () => {
      expect(founder).toMatchObject({ schoolSlug: 'maplegrove', schoolSetupOpen: true, schoolTrialEndsAt: expect.any(String) });
      const ends = new Date(founder.schoolTrialEndsAt);
      expect(ends.toISOString()).toBe(founder.schoolTrialEndsAt);
      expect((ends - Date.now()) / DAY).toBeGreaterThan(29.9);
      expect((ends - Date.now()) / DAY).toBeLessThan(31.1);

      const facts = Object.fromEntries(NEW_FIELDS.map((f) => [f, founder[f]]));
      expect(await me(founder.token)).toMatchObject(facts);
      // Signing in again, later.
      const again = sessionIn(await call('post', '/api/auth/google', null, { code: 'popup-code', intent: 'login' }));
      expect(again).toMatchObject(facts);
    });

    it('nobody else at the school has a checklist: a teacher, a parent, an office role with every setup permission', async () => {
      await addUser('teacher@example.test');
      await addUser('parent@example.test', { role: 'PARENT' });
      await addUser('office@example.test', { role: 'ADMIN', permissions: ['school_setup', 'users'] });
      for (const email of ['teacher@example.test', 'parent@example.test', 'office@example.test']) {
        const session = await signIn(email);
        expect({ email, open: session.schoolSetupOpen, slug: session.schoolSlug }).toEqual({ email, open: false, slug: 'maplegrove' });
        expect((await me(session.token)).schoolSetupOpen).toBe(false);
      }
      // Another full admin does.
      await addUser('second.admin@example.test', { role: 'ADMIN' });
      expect((await signIn('second.admin@example.test')).schoolSetupOpen).toBe(true);
    });

    it('an existing school gains these fields and nothing else', async () => {
      await addUser('admin.old@example.test', { school: OLD, role: 'ADMIN' });
      const session = await signIn('admin.old@example.test');
      expect(session).toMatchObject({ schoolSlug: 'alhaadiacademy', schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null, schoolReportWording: 'islamic' });
      // A school made today starts neutral.
      expect(founder.schoolReportWording).toBe('neutral');
      expect(Object.keys(session).filter((k) => !NEW_FIELDS.includes(k)).sort()).toEqual([
        'accessRole', 'activeSchoolYear', 'activeTerm', 'avatar', 'baseRole', 'createdAt', 'email', 'fullName', 'hasPassword', 'isFullAdmin',
        'isPlatformOwner', 'isTeachingStaff', 'isVerified', 'isVerifiedSchool', 'lastModifiedAt', 'permissions', 'photoUrl', 'role', 'roles',
        'school', 'schoolLogoUrl', 'schoolName', 'schoolYears', 'teachesClasses', 'token', 'userId', 'username',
      ]);
      expect(await me(session.token)).toMatchObject({ schoolSlug: 'alhaadiacademy', schoolTrialEndsAt: null, schoolSetupOpen: false });
    });
  });

  describe('the checklist', () => {
    it('starts with nothing done, and follows what the school does', async () => {
      const { token } = founder;
      expect(await ok(setup('get', '', token))).toEqual({
        school: {
          code: MAPLE, name: 'Maple Grove Academy', linkName: 'maplegrove', signupUrl: 'http://localhost:3000/signup/maplegrove',
          logoUrl: null, origin: 'self_serve', trialEndsAt: founder.schoolTrialEndsAt, listed: false,
        },
        steps: { password: false, students: 0, staff: 0, shared: false, logo: false },
        open: true,
        features: { listImport: false },
      });

      await addStudent(MAPLE);
      await addUser('teacher@example.test');
      expect((await ok(setup('get', '', token))).steps).toEqual({ password: false, students: 1, staff: 1, shared: false, logo: false });

      await ok(setup('post', '/shared', token));
      expect((await putLogo(token, await png())).status).toBe(200);
      await pool.query('UPDATE users SET password_set_at = NOW() WHERE user_id = $1', [founder.userId]);
      const done = await ok(setup('get', '', token));
      expect(done.steps).toEqual({ password: true, students: 1, staff: 1, shared: true, logo: true });
      expect(done.school.logoUrl).toMatch(/\/MAPLEGROVE\/brand\/logo\.webp\?v=\d+$/);
    });

    it('"Invite your staff" is about staff: families and students who sign up leave it as it is', async () => {
      const staff = async () => (await ok(setup('get', '', founder.token))).steps.staff;
      await addUser('parent@example.test', { role: 'PARENT' });
      await addUser('student@example.test', { role: 'STUDENT' });
      expect(await staff()).toBe(0);
      await addUser('teacher@example.test');
      await addUser('second.admin@example.test', { role: 'ADMIN' });
      expect(await staff()).toBe(2);
    });

    it('counts only this school, each child once, and nobody deleted or archived', async () => {
      const first = await addStudent(MAPLE);
      await addStudent(MAPLE, { previous: first }); // the same child, next year
      await addStudent(MAPLE, { deleted: true });
      await addStudent(OLD);
      await addUser('left@example.test', { archived: true });
      await addUser('teacher.old@example.test', { school: OLD });
      expect((await ok(setup('get', '', founder.token))).steps).toMatchObject({ students: 1, staff: 0 });
    });

    it('the password is that of the person asking', async () => {
      const second = await as('second.admin@example.test', { role: 'ADMIN' });
      expect((await ok(setup('get', '', second))).steps).toMatchObject({ password: true, staff: 1 });
      expect((await ok(setup('get', '', founder.token))).steps).toMatchObject({ password: false, staff: 1 });
    });

    it('sharing keeps the first time it happened', async () => {
      expect(await ok(setup('post', '/shared', founder.token))).toEqual({ shared: true });
      const { signup_link_shared_at: first } = await schoolRow(MAPLE);
      expect(first).toBeInstanceOf(Date);
      await ok(setup('post', '/shared', founder.token));
      expect((await schoolRow(MAPLE)).signup_link_shared_at).toEqual(first);
    });

    it('is hidden and shown again, for the page and for every admin\'s session', async () => {
      const second = await as('second.admin@example.test', { role: 'ADMIN' });
      expect(await ok(setup('post', '/dismiss', founder.token))).toEqual({ open: false });
      expect((await ok(setup('get', '', second))).open).toBe(false);
      for (const token of [founder.token, second]) expect((await me(token)).schoolSetupOpen).toBe(false);
      await ok(setup('post', '/dismiss', founder.token)); // twice is fine
      expect(await ok(setup('post', '/reopen', second))).toEqual({ open: true });
      expect((await ok(setup('get', '', founder.token))).open).toBe(true);
      expect((await me(founder.token)).schoolSetupOpen).toBe(true);
    });

    it('works whatever school year is picked', async () => {
      const pick = (method, path) => setup(method, path, founder.token).set('X-School-Year', '7d9f1c1e-0000-4000-8000-000000000001');
      for (const [method, path] of [['get', ''], ['post', '/shared'], ['post', '/dismiss'], ['post', '/reopen']]) await ok(pick(method, path));
    });

    it('a school the owner made has its facts and never a checklist', async () => {
      const admin = await as('admin.old@example.test', { school: OLD, role: 'ADMIN' });
      const before = await ok(setup('get', '', admin));
      expect(before).toMatchObject({ school: { code: OLD, origin: 'founder', trialEndsAt: null, listed: false, linkName: 'alhaadiacademy' }, open: false });
      expect(await ok(setup('post', '/reopen', admin))).toEqual({ open: false });
      expect((await me(admin)).schoolSetupOpen).toBe(false);
    });
  });

  describe('the logo', () => {
    it("is stored in the school's own folder, shown at once, and removed", async () => {
      const set = await putLogo(founder.token, await png());
      expect(set.status).toBe(200);
      expect(set.body).toEqual({
        status: 'success',
        data: {
          logoUrl: expect.stringMatching(/\/school-assets\/MAPLEGROVE\/brand\/logo\.webp\?v=\d+$/),
          emailLogoUrl: expect.stringMatching(/\/school-assets\/MAPLEGROVE\/brand\/logo-email\.png\?v=\d+$/),
          reportCardLogo: true,
        },
      });
      expect(supabase._mockStorage.upload.mock.calls.map(([path]) => path).sort())
        .toEqual(['MAPLEGROVE/brand/logo-email.png', 'MAPLEGROVE/brand/logo.webp', 'MAPLEGROVE/logo.png']);
      expect((await me(founder.token)).schoolLogoUrl).toBe(set.body.data.logoUrl);

      expect(await ok(setup('delete', '/logo', founder.token))).toEqual({ logoUrl: null });
      expect(await schoolRow(MAPLE)).toMatchObject({ logo_path: null, logo_email_path: null });
      expect((await ok(setup('get', '', founder.token))).steps.logo).toBe(false);
      expect((await me(founder.token)).schoolLogoUrl).toBeNull();

      const { rows: log } = await pool.query("SELECT school::text, action, actor_user_id FROM audit_log WHERE action LIKE 'school.logo%' ORDER BY ts");
      expect(log).toEqual(['school.logo_set', 'school.logo_remove'].map((action) => ({ school: MAPLE, action, actor_user_id: founder.userId })));
    });

    it('refuses anything that is not a picture, or no file, and stores nothing', async () => {
      const text = Buffer.from('this is only text, long enough to look at');
      for (const [file, options] of [
        [text, { filename: 'logo.txt', contentType: 'text/plain' }],
        [text, { filename: 'logo.png', contentType: 'image/png' }],
        [undefined],
      ]) {
        const res = await putLogo(founder.token, file, options);
        expect({ status: res.status, body: res.body }).toMatchObject({ status: 400, body: { status: 'failed', message: expect.any(String) } });
      }
      expect(supabase._mockStorage.upload).not.toHaveBeenCalled();
      expect((await schoolRow(MAPLE)).logo_path).toBeNull();
    });

    it('says so plainly when the storage fails, and keeps the logo there was', async () => {
      supabase._mockStorage.upload.mockResolvedValue({ data: null, error: { message: 'bucket down' } });
      const res = await putLogo(founder.token, await png());
      expect({ status: res.status, body: res.body }).toEqual({
        status: 500, body: { status: 'failed', code: 'SERVER_ERROR', message: 'Could not save the logo. Try again.' },
      });
      expect((await schoolRow(MAPLE)).logo_path).toBeNull();
    });
  });

  it("the QR code opens the school's own sign-up page", async () => {
    const qr = await ok(setup('get', '/signup-qr', founder.token));
    expect(qr).toEqual({ svg: expect.stringMatching(/^<svg/), url: 'http://localhost:3000/signup/maplegrove' });
  });

  it("What's New goes to every school: this one's admin can't write it, an owner-made school's still can", async () => {
    const note = { title: 'Hello', body: 'Text', version: '1.0.0', category: 'feature', targetRoles: ['admin', 'teacher', 'parent'] };
    const old = await as('admin.old@example.test', { school: OLD, role: 'ADMIN' });
    const written = await call('post', '/api/patch-notes/create', old, note);
    expect(written.status).toBe(201);
    const id = written.body.data.patchNoteId;
    for (const [method, path, body] of [['get', '/all'], ['post', '/create', note], ['patch', `/${id}`, { title: 'Changed' }], ['delete', `/${id}`], ['post', `/${id}/image`]]) {
      expect((await call(method, `/api/patch-notes${path}`, founder.token, body)).status).toBe(403);
    }
    expect((await ok(call('get', '/api/patch-notes', founder.token))).map((n) => n.title)).toEqual(['Hello']);
  });

  describe('who may, and for which school', () => {
    const refused = (res) => ({ status: res.status, status2: res.body.status, code: res.body.code });
    const DENIED = { status: 403, status2: 'failed', code: 'PERMISSION_DENIED' };

    it('a teacher and a parent: none of it', async () => {
      const teacher = await as('teacher@example.test');
      const parent = await as('parent@example.test', { role: 'PARENT' });
      const before = await schoolRow(MAPLE);
      for (const token of [teacher, parent]) {
        for (const [method, path] of ROUTES) expect(refused(await setup(method, path, token))).toEqual(DENIED);
        expect(refused(await putLogo(token, await png()))).toEqual(DENIED);
      }
      expect(supabase._mockStorage.upload).not.toHaveBeenCalled();
      expect(await schoolRow(MAPLE)).toEqual(before);
      expect((await setup('get', '')).status).toBe(401);
    });

    it('someone who only manages users: the QR code; someone with school setup: all of it', async () => {
      const users = await as('users.office@example.test', { role: 'ADMIN', permissions: ['users'] });
      const other = await as('bells.office@example.test', { role: 'ADMIN', permissions: ['bells'] });
      for (const [method, path] of ROUTES.filter(([, p]) => p !== '/signup-qr')) {
        expect(refused(await setup(method, path, users))).toEqual(DENIED);
      }
      expect((await ok(setup('get', '/signup-qr', users))).url).toMatch(/\/signup\/maplegrove$/);
      expect(refused(await setup('get', '/signup-qr', other))).toEqual(DENIED);

      const office = await as('setup.office@example.test', { role: 'TEACHER', permissions: ['school_setup'] });
      expect((await putLogo(office, await png())).status).toBe(200);
      for (const [method, path] of ROUTES.filter(([m]) => m !== 'put')) await ok(setup(method, path, office));
    });

    it("an admin reaches only their own school, whatever they send", async () => {
      const admin = await as('admin.old@example.test', { school: OLD, role: 'ADMIN' });
      const before = await schoolRow(MAPLE);
      const names = { school: MAPLE, code: MAPLE, schoolCode: MAPLE };
      const query = `?${new URLSearchParams(names)}`;
      expect((await ok(setup('get', query, admin))).school.code).toBe(OLD);
      expect((await ok(setup('get', `/signup-qr${query}`, admin))).url).toMatch(/\/signup\/alhaadiacademy$/);
      for (const path of ['/shared', '/dismiss', '/reopen']) await ok(setup('post', `${path}${query}`, admin, names));
      const logo = await request(app).put(`/api/school-setup/logo${query}`).set('Authorization', `Bearer ${admin}`)
        .field('school', MAPLE).attach('logo', await png(), { filename: 'logo.png', contentType: 'image/png' });
      expect(logo.status).toBe(200);
      expect(supabase._mockStorage.upload.mock.calls.every(([path]) => path.startsWith(`${OLD}/`))).toBe(true);
      await ok(setup('delete', `/logo${query}`, admin, names));
      expect(await schoolRow(MAPLE)).toEqual(before);
      // Nor with a token that names a school the account isn't at.
      const forged = jwt.sign({ ...jwt.decode(admin), school: MAPLE }, process.env.JWT_SECRET);
      expect((await setup('get', '', forged)).status).toBe(401);
    });
  });
});
