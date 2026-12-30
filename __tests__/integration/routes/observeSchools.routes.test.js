// Observe → Schools, the public /signup directory, accepting an invitation and
// Settings → password. Synthetic schools and people only.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null });
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
process.env.EMAIL_DELIVER_RESERVED_DOMAINS = 'true';

const request = require('supertest');
const bcrypt = require('bcrypt');
const jwt = require('jsonwebtoken');
const sharp = require('sharp');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const supabase = require('../../__mocks__/config/supabaseClient');
const nameCache = require('../../../services/schools/nameCache');
const { getSchoolName } = require('../../../utils/schoolUtils');

const OWNER_ID = '550e8400-e29b-41d4-a716-446655440100';
const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440101';
const owner = { userId: OWNER_ID, email: 'owner@test.com', role: 'ADMIN', school: 'ALHAADIACADEMY' };
const schoolAdmin = { userId: ADMIN_ID, email: 'school.admin@test.com', role: 'ADMIN', school: 'ALHAADIACADEMY' };
const as = (token, method, url) => authenticatedRequest(method, url, token);

const pngLogo = () => sharp({ create: { width: 300, height: 200, channels: 4, background: { r: 10, g: 120, b: 60, alpha: 1 } } })
  .extend({ top: 40, bottom: 40, left: 40, right: 40, background: { r: 255, g: 255, b: 255, alpha: 1 } })
  .png().toBuffer();

describe('Integration: schools onboarding', () => {
  let app, pool;
  beforeAll(() => {
    app = getApp();
    pool = getTestPool();
    process.env.PLATFORM_OWNER_EMAILS = 'owner@test.com';
    process.env.OBSERVE_DISABLED = 'true';
  });
  afterAll(() => { delete process.env.PLATFORM_OWNER_EMAILS; });

  beforeEach(async () => {
    mockSend.mockClear();
    supabase._reset();
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, password_set_at)
       VALUES ($1, 'owner@test.com', 'Own Er', 'hashed', 'Own', 'Er', 'ALHAADIACADEMY', 'ADMIN', true, true, NOW()),
              ($2, 'school.admin@test.com', 'Sch Admin', 'hashed', 'Sch', 'Admin', 'ALHAADIACADEMY', 'ADMIN', true, true, NOW())`,
      [OWNER_ID, ADMIN_ID],
    );
    await pool.query(`UPDATE schools SET signup_listed = true, signup_position = 1 WHERE school_code = 'ALHAADIACADEMY'`);
  });

  const createSchool = (body) => as(owner, 'post', '/api/observe/schools').send(body);

  describe('gate', () => {
    it('a school admin cannot reach Observe → Schools', async () => {
      expect((await as(schoolAdmin, 'get', '/api/observe/schools')).status).toBe(403);
      expect((await as(schoolAdmin, 'post', '/api/observe/schools').send({ name: 'Sneaky School' })).status).toBe(403);
    });
  });

  describe('create', () => {
    it('makes the school, its current year and two terms, and lists it on signup after Al Haadi', async () => {
      const res = await createSchool({ name: 'Testwood Islamic School', position: 2 });
      expect(res.status).toBe(201);
      expect(res.body.data.school).toMatchObject({
        code: 'TESTWOODISLAMICSCHOOL', name: 'Testwood Islamic School', showOnSignup: true, position: 2, canDelete: true,
      });

      expect(res.body.data.school).toMatchObject({
        origin: 'founder', status: 'active', suspendedAt: null, suspendedReason: null,
        trialEndsAt: null, sizeBand: null, gradesOffered: null, founderEmail: null,
      });

      const { rows: [school] } = await pool.query(`SELECT school_id, slug FROM schools WHERE school_code = 'TESTWOODISLAMICSCHOOL'`);
      expect(school.slug).toBe('testwood-islamic-school');
      const { rows: years } = await pool.query(`SELECT label, is_active FROM school_years WHERE school_id = $1 AND is_active`, [school.school_id]);
      expect(years).toHaveLength(1);
      const { rows: terms } = await pool.query(
        `SELECT t.name, t.start_date::text AS start, t.end_date::text AS "end" FROM terms t
         JOIN school_years y ON y.school_year_id = t.school_year_id
         WHERE t.school_id = $1 AND y.is_active ORDER BY t.start_date`, [school.school_id],
      );
      expect(terms.map((t) => t.name)).toEqual(['Term 1', 'Term 2']);
      expect(terms[0].start.slice(5)).toBe('09-02');
      expect(terms[1].end.slice(5)).toBe('06-30');

      const dir = await request(app).get('/api/public/schools');
      expect(dir.status).toBe(200);
      expect(dir.body.data.map((s) => s.code)).toEqual(['ALHAADIACADEMY', 'TESTWOODISLAMICSCHOOL']);
      expect(dir.body.data[1]).toEqual({
        code: 'TESTWOODISLAMICSCHOOL', slug: 'testwoodislamicschool', name: 'Testwood Islamic School', logoUrl: null, position: 2,
      });
    });

    it('refuses a duplicate, a bad name and a bad admin email before making anything', async () => {
      expect((await createSchool({ name: 'Testwood Islamic School' })).status).toBe(201);
      const dup = await createSchool({ name: 'Testwood  Islamic School' });
      expect(dup.status).toBe(409);
      expect(dup.body.code).toBe('CODE_TAKEN');
      expect((await createSchool({ name: '!' })).status).toBe(400);
      const bad = await createSchool({ name: 'Other Test School', admins: [{ firstName: 'A', lastName: 'B', email: 'nope' }] });
      expect(bad.status).toBe(400);
      expect((await pool.query(`SELECT 1 FROM schools WHERE school_code::text = 'OTHERTESTSCHOOL'`)).rows).toHaveLength(0);
    });

    it('invites several administrators, each with the co-branded email from the school', async () => {
      const res = await createSchool({
        name: 'Testwood Islamic School',
        admins: [
          { honorific: 'Mrs.', firstName: 'Pat', lastName: 'Principal', email: 'Principal@Testwood.example' },
          { firstName: 'Val', lastName: 'Vice', email: 'vice@testwood.example' },
        ],
      });
      expect(res.status).toBe(201);
      expect(res.body.data.invites).toEqual([
        expect.objectContaining({ email: 'principal@testwood.example', inviteSent: true }),
        expect.objectContaining({ email: 'vice@testwood.example', inviteSent: true }),
      ]);

      const { rows: [u] } = await pool.query(`SELECT role, password, school::text, password_set_at FROM users WHERE email = 'principal@testwood.example'`);
      expect(u).toEqual({ role: 'ADMIN', password: '!', school: 'TESTWOODISLAMICSCHOOL', password_set_at: null });

      expect(mockSend).toHaveBeenCalledTimes(2);
      expect(mockSend.mock.calls.map(([m]) => m.to)).toEqual(['principal@testwood.example', 'vice@testwood.example']);
      for (const [mail] of mockSend.mock.calls) {
        expect(mail.subject).toBe("You're invited to join Testwood Islamic School as an administrator");
        expect(mail.from).toBe('"Testwood Islamic School" <academics@test.com>');
        expect(mail.html).toContain('As an administrator, you can invite your teachers and other administrators!');
        expect(mail.html).not.toContain('first administrator');
        expect(mail.html).toContain('SchoolMule invited you to join');
        expect(mail.html).toMatch(/reset-password\?token=[0-9a-f-]{36}&amp;invite=1/);
      }
    });
  });

  describe('directory order, edit and delete', () => {
    it('moves, hides and renames; renumbers the rest', async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      await createSchool({ name: 'Second Test School' });
      const order = async () => (await request(app).get('/api/public/schools')).body.data.map((s) => `${s.position}:${s.code}`);
      expect(await order()).toEqual(['1:ALHAADIACADEMY', '2:TESTWOODISLAMICSCHOOL', '3:SECONDTESTSCHOOL']);

      expect((await as(owner, 'post', '/api/observe/schools/SECONDTESTSCHOOL/move').send({ direction: 'up' })).status).toBe(200);
      expect(await order()).toEqual(['1:ALHAADIACADEMY', '2:SECONDTESTSCHOOL', '3:TESTWOODISLAMICSCHOOL']);

      const hide = await as(owner, 'patch', '/api/observe/schools/SECONDTESTSCHOOL').send({ showOnSignup: false, name: 'Second Test Academy' });
      expect(hide.status).toBe(200);
      expect(hide.body.data).toMatchObject({ name: 'Second Test Academy', showOnSignup: false, position: null });
      expect(getSchoolName('SECONDTESTSCHOOL')).toBe('Second Test Academy');
      expect(await order()).toEqual(['1:ALHAADIACADEMY', '2:TESTWOODISLAMICSCHOOL']);

      const { rows } = await pool.query(`SELECT action FROM audit_log WHERE school::text = 'SECONDTESTSCHOOL' ORDER BY ts`);
      expect(rows.map((r) => r.action)).toEqual(['school.create', 'school.update']);
    });

    it('deletes only an empty school', async () => {
      await createSchool({ name: 'Testwood Islamic School', admins: [{ firstName: 'Pat', lastName: 'P', email: 'pat@testwood.example' }] });
      const blocked = await as(owner, 'delete', '/api/observe/schools/TESTWOODISLAMICSCHOOL');
      expect(blocked.status).toBe(409);
      expect(blocked.body.code).toBe('NOT_EMPTY');

      const { rows: [pending] } = await pool.query(`SELECT user_id FROM users WHERE email = 'pat@testwood.example'`);
      expect((await as(owner, 'delete', `/api/observe/schools/TESTWOODISLAMICSCHOOL/admins/${pending.user_id}`)).status).toBe(200);
      const gone = await as(owner, 'delete', '/api/observe/schools/TESTWOODISLAMICSCHOOL');
      expect(gone.status).toBe(200);
      expect((await pool.query(`SELECT 1 FROM schools WHERE school_code::text = 'TESTWOODISLAMICSCHOOL'`)).rows).toHaveLength(0);
      expect((await as(owner, 'delete', '/api/observe/schools/ALHAADIACADEMY')).status).toBe(409);
    });
  });

  describe("a school's own admin renames it", () => {
    let schoolId;
    beforeEach(async () => {
      ({ rows: [{ school_id: schoolId }] } = await pool.query("SELECT school_id FROM schools WHERE school_code = 'ALHAADIACADEMY'"));
    });
    afterEach(() => nameCache.clear());
    const rename = (name) => as(schoolAdmin, 'put', `/api/schools/${schoolId}`).send({ name });
    const stored = async () => (await pool.query('SELECT name FROM schools WHERE school_id = $1', [schoolId])).rows[0].name;

    it('the new name is tidied, saved and in the next email at once', async () => {
      const res = await rename('  Maple   Grove Academy ');
      expect(res.status).toBe(200);
      expect(res.body.data.name).toBe('Maple Grove Academy');
      expect(await stored()).toBe('Maple Grove Academy');
      expect(getSchoolName('ALHAADIACADEMY')).toBe('Maple Grove Academy');
    });

    it("refuses a name that is too long, too short, not text, or SchoolMule's", async () => {
      const before = await stored();
      for (const name of ['x'.repeat(300), 'x', '   ', 42, ['Maple Grove']]) {
        const res = await rename(name);
        expect(res.status).toBe(400);
        expect(res.body).toMatchObject({ status: 'failed', code: 'BAD_NAME', message: "Enter the school's name (2 to 120 characters)." });
      }
      const res = await rename('SchoolMule Official');
      expect(res.status).toBe(400);
      expect(res.body).toMatchObject({ status: 'failed', code: 'BAD_NAME', message: "Use your school's own name." });
      const mixed = await rename('M\u0430ple Grove'); // a Cyrillic а
      expect(mixed.status).toBe(400);
      expect(mixed.body).toMatchObject({ code: 'BAD_NAME', message: 'Use one alphabet in each word.' });
      expect(await stored()).toBe(before);
      expect(nameCache.lookup('ALHAADIACADEMY')).toBeUndefined();
    });

    it("refuses another school's name, however it is written; the platform owner may give two schools one name", async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      const before = await stored();
      for (const name of ['Testwood Islamic School', 'TESTWOOD islamic-school!']) {
        const res = await rename(name);
        expect([res.status, res.body]).toEqual([400, { status: 'failed', code: 'BAD_NAME', message: 'A school with this name is already on SchoolMule. Add your city or campus.' }]);
      }
      expect(await stored()).toBe(before);
      expect((await rename('Testwood Islamic School, Ottawa')).status).toBe(200);
      expect((await rename('TESTWOOD Islamic School Ottawa')).status).toBe(200); // its own name, written differently

      const patched = await as(owner, 'patch', '/api/observe/schools/ALHAADIACADEMY').send({ name: 'Testwood Islamic School' });
      expect(patched.status).toBe(200);
      expect((await as(schoolAdmin, 'put', `/api/schools/${schoolId}`).send({ name: 'Testwood Islamic School', phone: '555-0100' })).status).toBe(200);
    });

    it('a school whose name is older than these rules can still save its other details', async () => {
      const old = `The  SchoolMule ${'x'.repeat(120)}`;
      await pool.query('UPDATE schools SET name = $2 WHERE school_id = $1', [schoolId, old]);
      const res = await as(schoolAdmin, 'put', `/api/schools/${schoolId}`).send({ name: old, phone: '555-0100' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ name: old, phone: '555-0100' });
    });
  });

  describe('logo', () => {
    it('stores a web and an email rendition and shows them on signup and in the session', async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      const res = await authenticatedRequest('put', '/api/observe/schools/TESTWOODISLAMICSCHOOL/logo', owner)
        .attach('logo', await pngLogo(), { filename: 'logo.png', contentType: 'image/png' });
      expect(res.status).toBe(200);
      expect(res.body.data.logoUrl).toMatch(/\/storage\/v1\/object\/public\/school-assets\/TESTWOODISLAMICSCHOOL\/brand\/logo\.webp\?v=\d+$/);
      expect(res.body.data.reportCardLogo).toBe(true);

      const uploads = supabase._mockStorage.upload.mock.calls.map(([path, , opts]) => [path, opts.contentType]);
      expect(uploads).toEqual(expect.arrayContaining([
        ['TESTWOODISLAMICSCHOOL/brand/logo.webp', 'image/webp'],
        ['TESTWOODISLAMICSCHOOL/brand/logo-email.png', 'image/png'],
        ['TESTWOODISLAMICSCHOOL/logo.png', 'image/png'],
      ]));
      const webp = supabase._mockStorage.upload.mock.calls.find(([p]) => p.endsWith('logo.webp'))[1];
      expect(await sharp(webp).metadata()).toMatchObject({ width: 512, height: 512, format: 'webp' });

      const dir = await request(app).get('/api/public/schools');
      expect(dir.body.data.find((s) => s.code === 'TESTWOODISLAMICSCHOOL').logoUrl).toBe(res.body.data.logoUrl);

      expect((await as(owner, 'delete', '/api/observe/schools/TESTWOODISLAMICSCHOOL/logo')).status).toBe(200);
      expect((await request(app).get('/api/public/schools')).body.data.find((s) => s.code === 'TESTWOODISLAMICSCHOOL').logoUrl).toBeNull();
    });
  });

  describe('admins', () => {
    it('lists, resends and refuses a taken email', async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      const invite = await as(owner, 'post', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins')
        .send({ firstName: 'Pat', lastName: 'Principal', email: 'pat@testwood.example' });
      expect(invite.status).toBe(201);
      const { userId } = invite.body.data.admin;

      const list = await as(owner, 'get', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins');
      expect(list.body.data).toEqual([expect.objectContaining({ userId, status: 'PENDING', email: 'pat@testwood.example' })]);
      expect(list.body.data[0].inviteExpiresAt).toBeTruthy();

      const { rows: [before] } = await pool.query('SELECT token FROM password_reset_tokens WHERE user_id = $1', [userId]);
      expect((await as(owner, 'post', `/api/observe/schools/TESTWOODISLAMICSCHOOL/admins/${userId}/resend`)).status).toBe(200);
      const { rows: after } = await pool.query('SELECT token FROM password_reset_tokens WHERE user_id = $1', [userId]);
      expect(after).toHaveLength(1);
      expect(after[0].token).not.toBe(before.token);

      const taken = await as(owner, 'post', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins')
        .send({ firstName: 'Sch', lastName: 'Admin', email: 'school.admin@test.com' });
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe('EMAIL_TAKEN');
    });

    it("refuses an address another account holds in other capitals", async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      await pool.query("UPDATE users SET email = 'School.Admin@Test.com' WHERE user_id = $1", [ADMIN_ID]);
      const taken = await as(owner, 'post', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins')
        .send({ firstName: 'Sch', lastName: 'Admin', email: 'school.admin@test.com' });
      expect(taken.status).toBe(409);
      expect(taken.body.code).toBe('EMAIL_TAKEN');
      expect((await pool.query("SELECT 1 FROM users WHERE LOWER(email) = 'school.admin@test.com'")).rows).toHaveLength(1);
    });

    it('withdrawing an invite deletes a bare account, but archives one the school already gave a class (and keeps the class)', async () => {
      await createSchool({ name: 'Testwood Islamic School' });
      const invite = (email) => as(owner, 'post', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins').send({ firstName: 'Pat', lastName: 'Principal', email });
      const bare = (await invite('bare@testwood.example')).body.data.admin.userId;
      const teaching = (await invite('teaching@testwood.example')).body.data.admin.userId;
      const { rows: [year] } = await pool.query("SELECT school_year_id FROM school_years WHERE school = 'TESTWOODISLAMICSCHOOL' AND is_active");
      const { rows: [klass] } = await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('TESTWOODISLAMICSCHOOL', '3', 'Math', 'Pat Principal', $1, $2) RETURNING class_id`,
        [teaching, year.school_year_id]
      );

      expect((await as(owner, 'delete', `/api/observe/schools/TESTWOODISLAMICSCHOOL/admins/${bare}`)).status).toBe(200);
      expect((await pool.query('SELECT 1 FROM users WHERE user_id = $1', [bare])).rows).toHaveLength(0);

      expect((await as(owner, 'delete', `/api/observe/schools/TESTWOODISLAMICSCHOOL/admins/${teaching}`)).status).toBe(200);
      const { rows: [kept] } = await pool.query('SELECT is_archived FROM users WHERE user_id = $1', [teaching]);
      expect(kept.is_archived).toBe(true);
      expect((await pool.query('SELECT 1 FROM classes WHERE class_id = $1', [klass.class_id])).rows).toHaveLength(1);
      expect((await pool.query('SELECT 1 FROM password_reset_tokens WHERE user_id = $1', [teaching])).rows).toHaveLength(0);
    });
  });

  describe('accepting an invitation', () => {
    it('the join page shows the school; setting a password signs them straight in', async () => {
      await createSchool({ name: 'Testwood Islamic School', admins: [{ firstName: 'Pat', lastName: 'Principal', email: 'pat@testwood.example' }] });
      const token = /token=([0-9a-f-]{36})/.exec(mockSend.mock.calls[0][0].html)[1];

      const check = await request(app).get(`/api/auth/validate-reset-token?token=${token}`).set('X-Forwarded-For', '10.9.0.1');
      expect(check.body.data).toEqual({
        passwordRule: 'standard',
        invite: {
          schoolName: 'Testwood Islamic School', schoolCode: 'TESTWOODISLAMICSCHOOL', schoolLogoUrl: null,
          email: 'pat@testwood.example', firstName: 'Pat', role: 'ADMIN',
        },
      });

      const res = await request(app).post('/api/auth/reset-password').set('X-Forwarded-For', '10.9.0.1')
        .send({ token, newPassword: 'long-enough' });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({
        school: 'TESTWOODISLAMICSCHOOL', role: 'ADMIN', schoolName: 'Testwood Islamic School', hasPassword: true,
      });
      expect(jwt.verify(res.body.data.token, process.env.JWT_SECRET)).toMatchObject({ school: 'TESTWOODISLAMICSCHOOL' });

      const admins = await as(owner, 'get', '/api/observe/schools/TESTWOODISLAMICSCHOOL/admins');
      expect(admins.body.data[0].status).toBe('ACTIVE');
    });

    it('a plain password reset still sends them to sign in', async () => {
      const { rows: [t] } = await pool.query(
        `INSERT INTO password_reset_tokens (user_id, expires_at) VALUES ($1, NOW() + interval '1 hour') RETURNING token`, [ADMIN_ID],
      );
      const check = await request(app).get(`/api/auth/validate-reset-token?token=${t.token}`).set('X-Forwarded-For', '10.9.0.2');
      expect(check.body.data).toEqual({ passwordRule: 'standard' });
      const res = await request(app).post('/api/auth/reset-password').set('X-Forwarded-For', '10.9.0.2')
        .send({ token: t.token, newPassword: 'long-enough' });
      expect(res.body).toEqual({ success: true, message: 'Password updated successfully.' });
    });
  });

  describe('Media Library switch', () => {
    const patch = (body, who = owner) => as(who, 'patch', '/api/observe/schools/ALHAADIACADEMY/media-library').send(body);
    const listed = async () => (await as(owner, 'get', '/api/observe/schools')).body.data.find((s) => s.code === 'ALHAADIACADEMY').mediaLibrary;

    it('is off until the owner turns it on, and the change is recorded', async () => {
      expect(await listed()).toMatchObject({ enabled: false, limitBytes: 50 * 1024 ** 3, usedBytes: 0, downloadsThisMonth: 0 });
      const res = await patch({ enabled: true, limitGb: 80 });
      expect(res.status).toBe(200);
      expect(res.body.data).toMatchObject({ enabled: true, limitBytes: 80 * 1024 ** 3 });
      expect((await patch({ enabled: false })).body.data).toMatchObject({ enabled: false, limitBytes: 80 * 1024 ** 3 });
      const { rows } = await pool.query("SELECT count(*)::int AS n FROM audit_log WHERE action = 'school.media_library'");
      expect(rows[0].n).toBe(2);
    });

    it('refuses anyone else, bad limits, and turning it on without the bucket', async () => {
      expect([403, 404]).toContain((await patch({ enabled: true }, schoolAdmin)).status);
      for (const body of [{ limitGb: 0 }, { limitGb: '50' }, { enabled: 'yes' }]) expect((await patch(body)).status).toBe(400);
      supabase.storage.getBucket.mockResolvedValue({ data: null, error: { message: 'Bucket not found', statusCode: '404' } });
      const res = await patch({ enabled: true });
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('NO_BUCKET');
      expect((await listed()).enabled).toBe(false);
    });
  });

  describe('Settings → password', () => {
    const put = (body, claims = {}) => authenticatedRequest('put', `/api/users/${ADMIN_ID}/password`, { ...schoolAdmin, ...claims }).send(body);

    it('someone who joined with Google sets a password without a current one, right after signing in', async () => {
      await pool.query(`UPDATE users SET password = 'unusable', password_set_at = NULL, google_sub = 'g-1' WHERE user_id = $1`, [ADMIN_ID]);
      const me = await as(schoolAdmin, 'get', '/api/auth/me');
      expect(me.body.data.hasPassword).toBe(false);

      const res = await put({ newPassword: 'long-enough' });
      expect(res.status).toBe(200);
      expect(res.body.data).toEqual({ hasPassword: true });
      const { rows: [u] } = await pool.query('SELECT password, password_set_at FROM users WHERE user_id = $1', [ADMIN_ID]);
      expect(await bcrypt.compare('long-enough', u.password)).toBe(true);
      expect(u.password_set_at).not.toBeNull();
    });

    it('needs a fresh sign-in to set a first password', async () => {
      await pool.query(`UPDATE users SET password_set_at = NULL WHERE user_id = $1`, [ADMIN_ID]);
      // A token reissued since (view switch) still carries the old sign-in time.
      const res = await put({ newPassword: 'long-enough' }, { authAt: Math.floor(Date.now() / 1000) - 2 * 3600 });
      expect(res.status).toBe(403);
      expect(res.body.code).toBe('REAUTH_REQUIRED');
    });

    it('someone with a password must give it', async () => {
      await pool.query('UPDATE users SET password = $1, password_set_at = NOW() WHERE user_id = $2', [await bcrypt.hash('current-one', 10), ADMIN_ID]);
      expect((await put({ newPassword: 'long-enough' })).body.code).toBe('CURRENT_PASSWORD_REQUIRED');
      expect((await put({ oldPassword: 'wrong-one', newPassword: 'long-enough' })).body.code).toBe('CURRENT_PASSWORD_WRONG');
      expect((await put({ oldPassword: 'current-one', newPassword: '12345' })).body.code).toBe('PASSWORD_TOO_SHORT');
      expect((await put({ oldPassword: 'current-one', newPassword: 'long-enough' })).status).toBe(200);
    });
  });
});
