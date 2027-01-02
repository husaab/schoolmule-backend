jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const standing = require('../../../services/schools/standing');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';
const TEACHER_ID = '550e8400-e29b-41d4-a716-446655440001';
const PARENT_ID = '550e8400-e29b-41d4-a716-446655440002';
const OTHER_SCHOOL_ID = '550e8400-e29b-41d4-a716-446655440009';

const insertUser = (pool, [id, email, first, last, school, role]) =>
  pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, $2, $3, 'hashed', $4, $5, $6, $7, true, true)`,
    [id, email, `${first} ${last}`, first, last, school, role]
  );

describe('Integration: Admin Users Routes', () => {
  let pool, yearId;

  beforeAll(() => {
    getApp();
    pool = getTestPool();
  });

  beforeEach(async () => {
    await pool.query(`INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground') ON CONFLICT DO NOTHING`);
    await insertUser(pool, [ADMIN_ID, 'admin@test.com', 'Admin', 'User', 'ALHAADIACADEMY', 'ADMIN']);
    await insertUser(pool, [TEACHER_ID, 'teacher@test.com', 'Tina', 'Teacher', 'ALHAADIACADEMY', 'TEACHER']);
    await insertUser(pool, [PARENT_ID, 'parent@test.com', 'Paul', 'Parent', 'ALHAADIACADEMY', 'PARENT']);
    await insertUser(pool, [OTHER_SCHOOL_ID, 'other@test.com', 'Olly', 'Other', 'PLAYGROUND', 'TEACHER']);

    const { rows } = await pool.query(
      `SELECT school_year_id FROM school_years WHERE school = 'ALHAADIACADEMY' AND is_active`
    );
    yearId = rows[0].school_year_id;
  });

  describe('GET /api/admin/users', () => {
    it('lists only users in the admin\'s school', async () => {
      const res = await authenticatedRequest('get', '/api/admin/users');

      expect(res.status).toBe(200);
      const emails = res.body.data.map((u) => u.email);
      expect(emails).toEqual(expect.arrayContaining(['admin@test.com', 'teacher@test.com', 'parent@test.com']));
      expect(emails).not.toContain('other@test.com');
      expect(res.body.data[0]).not.toHaveProperty('emailToken');
      expect(res.body.data[0]).toHaveProperty('isVerifiedSchool');
    });

    it('someone who signed in without ever choosing a password (a founder with a code) is not a pending invite', async () => {
      await pool.query("UPDATE users SET password = '!' WHERE user_id IN ($1, $2)", [TEACHER_ID, PARENT_ID]);
      await pool.query('UPDATE users SET last_login_at = NOW() WHERE user_id = $1', [TEACHER_ID]);

      const res = await authenticatedRequest('get', '/api/admin/users');

      const pending = Object.fromEntries(res.body.data.map((u) => [u.email, u.invitePending]));
      expect(pending).toMatchObject({ 'admin@test.com': false, 'teacher@test.com': false, 'parent@test.com': true });
      // Nor is there an invite to send them again: it would cancel the link they have.
      expect((await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/resend-invite`)).status).toBe(400);
    });

    it('carries each person\'s avatar (null = neutral)', async () => {
      const spec = { style: 'beard', skin: 3, bg: 1 };
      await pool.query(`UPDATE users SET avatar = $2::jsonb WHERE user_id = $1`, [TEACHER_ID, JSON.stringify(spec)]);

      const res = await authenticatedRequest('get', '/api/admin/users');

      const byEmail = Object.fromEntries(res.body.data.map((u) => [u.email, u.avatar]));
      expect(byEmail['teacher@test.com']).toEqual(spec);
      expect(byEmail['parent@test.com']).toBeNull();
      expect(res.body.data[0]).not.toHaveProperty('photoPath');
    });

    it("carries each person's uploaded photo as a signed URL, never the stored path", async () => {
      await pool.query(`UPDATE users SET photo_path = 'ALHAADIACADEMY/tina/p.png' WHERE user_id = $1`, [TEACHER_ID]);

      const list = await authenticatedRequest('get', '/api/admin/users');
      const byEmail = Object.fromEntries(list.body.data.map((u) => [u.email, u.photoUrl]));
      expect(byEmail['teacher@test.com']).toBe('https://mock-signed-url.com/ALHAADIACADEMY/tina/p.png');
      expect(byEmail['parent@test.com']).toBeNull();

      const one = await authenticatedRequest('get', `/api/admin/users/${TEACHER_ID}`);
      expect(one.body.data.photoUrl).toBe('https://mock-signed-url.com/ALHAADIACADEMY/tina/p.png');
      expect(JSON.stringify(list.body)).not.toContain('"photoPath"');
    });

    it('leaves student logins out (they are managed on Student accounts)', async () => {
      await insertUser(pool, ['550e8400-e29b-41d4-a716-446655440010', 'amal.haddad@example.com', 'Amal', 'Haddad', 'ALHAADIACADEMY', 'STUDENT']);

      const res = await authenticatedRequest('get', '/api/admin/users');

      expect(res.status).toBe(200);
      const emails = res.body.data.map((u) => u.email);
      expect(emails).toContain('teacher@test.com');
      expect(emails).not.toContain('amal.haddad@example.com');
    });

    it('rejects non-admins', async () => {
      const res = await authenticatedRequest('get', '/api/admin/users', { userId: TEACHER_ID, role: 'TEACHER' });
      expect(res.status).toBe(403);
    });
  });

  describe('GET /api/admin/users/:id', () => {
    it('returns classes, homeroom and staff profile for a teacher', async () => {
      await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('ALHAADIACADEMY', '3', 'Math', 'Tina Teacher', $1, $2)`,
        [TEACHER_ID, yearId]
      );
      await pool.query(
        `INSERT INTO students (name, school, grade, homeroom_teacher_id, school_year_id)
         VALUES ('Sam Student', 'ALHAADIACADEMY', '3', $1, $2), ('Sue Student', 'ALHAADIACADEMY', '3', $1, $2)`,
        [TEACHER_ID, yearId]
      );
      await pool.query(
        `INSERT INTO staff (school, full_name, staff_role, email, phone)
         VALUES ('ALHAADIACADEMY', 'Tina Teacher', 'Grade 3 Teacher', 'TEACHER@test.com', '555-0100')`
      );

      const res = await authenticatedRequest('get', `/api/admin/users/${TEACHER_ID}`);

      expect(res.status).toBe(200);
      expect(res.body.data.classes).toEqual([
        expect.objectContaining({ grade: '3', subject: 'Math', isLead: true }),
      ]);
      expect(res.body.data.homeroom).toEqual([{ grade: '3', studentCount: 2 }]);
      expect(res.body.data.staffProfile).toEqual(expect.objectContaining({ phone: '555-0100' }));
    });

    it('returns linked children for a parent', async () => {
      const { rows } = await pool.query(
        `INSERT INTO students (name, school, grade, school_year_id)
         VALUES ('Kid One', 'ALHAADIACADEMY', '2', $1) RETURNING student_id`,
        [yearId]
      );
      await pool.query(
        `INSERT INTO parent_students (student_id, parent_id, relation, school) VALUES ($1, $2, 'Father', 'ALHAADIACADEMY')`,
        [rows[0].student_id, PARENT_ID]
      );

      const res = await authenticatedRequest('get', `/api/admin/users/${PARENT_ID}`);

      expect(res.status).toBe(200);
      expect(res.body.data.children).toEqual([
        expect.objectContaining({ name: 'Kid One', relation: 'Father' }),
      ]);
    });

    it('404s for a user in another school', async () => {
      const res = await authenticatedRequest('get', `/api/admin/users/${OTHER_SCHOOL_ID}`);
      expect(res.status).toBe(404);
    });

    it('404s for a malformed id', async () => {
      const res = await authenticatedRequest('get', '/api/admin/users/not-a-uuid');
      expect(res.status).toBe(404);
    });
  });

  describe('POST /api/admin/users', () => {
    it('creates a pre-approved account with a pending invite token', async () => {
      const res = await authenticatedRequest('post', '/api/admin/users').send({
        firstName: 'New', lastName: 'Hire', email: 'New.Hire@Test.com', role: 'TEACHER',
      });

      expect(res.status).toBe(201);
      expect(res.body.data).toEqual(expect.objectContaining({
        email: 'new.hire@test.com', school: 'ALHAADIACADEMY', invitePending: true, inviteSent: true,
      }));

      const { rows } = await pool.query(
        `SELECT u.is_verified_school, u.password,
                (SELECT expires_at > NOW() + interval '6 days' FROM password_reset_tokens t WHERE t.user_id = u.user_id) AS long_lived
         FROM users u WHERE u.email = 'new.hire@test.com'`
      );
      expect(rows[0]).toEqual({ is_verified_school: true, password: '!', long_lived: true });
    });

    it('409s on a duplicate email', async () => {
      const res = await authenticatedRequest('post', '/api/admin/users').send({
        firstName: 'Dup', lastName: 'User', email: 'teacher@test.com', role: 'TEACHER',
      });
      expect(res.status).toBe(409);
    });

    it('400s on an invalid role', async () => {
      const res = await authenticatedRequest('post', '/api/admin/users').send({
        firstName: 'A', lastName: 'B', email: 'a@b.com', role: 'SUPERUSER',
      });
      expect(res.status).toBe(400);
    });
  });

  describe('POST /api/admin/users/:id/resend-invite', () => {
    it('replaces the invite token for a pending user', async () => {
      await pool.query(`UPDATE users SET password = '!' WHERE user_id = $1`, [TEACHER_ID]);
      await pool.query(`INSERT INTO password_reset_tokens (user_id, expires_at) VALUES ($1, NOW())`, [TEACHER_ID]);

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/resend-invite`);

      expect(res.status).toBe(200);
      const { rows } = await pool.query(`SELECT expires_at > NOW() AS valid FROM password_reset_tokens WHERE user_id = $1`, [TEACHER_ID]);
      expect(rows).toEqual([{ valid: true }]);
    });

    it('400s once the user has set a password, or has signed in without one', async () => {
      const again = async () => { const { status, body } = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/resend-invite`); return [status, body.message]; };
      expect(await again()).toEqual([400, 'This user has already set a password']);
      // With Google or a code: there is no password to speak of.
      await pool.query("UPDATE users SET password = '!', last_login_at = NOW() WHERE user_id = $1", [TEACHER_ID]);
      expect(await again()).toEqual([400, 'This person has already signed in.']);
    });
  });

  describe('the daily limit on invites, for a self-made school on a trial', () => {
    const TRIAL_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440020', email: 'admin@maple.example.test', school: 'PLAYGROUND', role: 'ADMIN' };
    const FULL = { status: 429, body: { status: 'failed', code: 'INVITES_FULL', message: "You've reached today's limit for invites. You can invite more people tomorrow." } };
    const cap = process.env.SELF_SERVE_DAILY_INVITES;

    beforeEach(async () => {
      process.env.SELF_SERVE_DAILY_INVITES = '1';
      await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + interval '20 days' WHERE school_code = 'PLAYGROUND'");
    });
    afterEach(() => { if (cap === undefined) delete process.env.SELF_SERVE_DAILY_INVITES; else process.env.SELF_SERVE_DAILY_INVITES = cap; });

    const invite = (n, admin) => authenticatedRequest('post', '/api/admin/users', admin)
      .send({ firstName: 'Test', lastName: 'Teacher', email: `teacher${n}@maple.example.test`, role: 'TEACHER' });
    const answerOf = ({ status, body }) => ({ status, body });
    const accounts = async () => (await pool.query("SELECT count(*)::int AS n FROM users WHERE email LIKE 'teacher%@maple.example.test'")).rows[0].n;

    it('refuses the next one, new or sent again, without making or changing anything, until tomorrow', async () => {
      const first = await invite(1, TRIAL_ADMIN);
      expect(first.status).toBe(201);
      const link = async () => (await pool.query('SELECT token FROM password_reset_tokens WHERE user_id = $1', [first.body.data.userId])).rows;
      const before = await link();

      expect(answerOf(await invite(2, TRIAL_ADMIN))).toEqual(FULL);
      expect(answerOf(await authenticatedRequest('post', `/api/admin/users/${first.body.data.userId}/resend-invite`, TRIAL_ADMIN))).toEqual(FULL);
      expect(await accounts()).toBe(1);
      expect(await link()).toEqual(before); // the link they have still works

      await pool.query('UPDATE school_email_daily SET day = day - 1');
      expect((await authenticatedRequest('post', `/api/admin/users/${first.body.data.userId}/resend-invite`, TRIAL_ADMIN)).status).toBe(200);
      expect(answerOf(await invite(2, TRIAL_ADMIN))).toEqual(FULL); // sending again counted too
    });

    it('holds for several at once', async () => {
      await authenticatedRequest('get', '/api/admin/users', TRIAL_ADMIN); // makes the admin's account
      const all = await Promise.all([1, 2, 3, 4].map((n) => invite(n, TRIAL_ADMIN)));
      expect(all.map((r) => r.status).sort()).toEqual([201, 429, 429, 429]);
      expect(await accounts()).toBe(1);
    });

    it('a request that is refused for another reason uses none up', async () => {
      const bad = await authenticatedRequest('post', '/api/admin/users', TRIAL_ADMIN).send({ firstName: 'Test', lastName: 'Teacher', email: 'nope', role: 'TEACHER' });
      expect(bad.status).toBe(400);
      // An address another account has, in other capitals.
      await pool.query("UPDATE users SET email = 'Parent@Test.com' WHERE user_id = $1", [PARENT_ID]);
      const taken = await authenticatedRequest('post', '/api/admin/users', TRIAL_ADMIN).send({ firstName: 'Test', lastName: 'Teacher', email: 'parent@test.com', role: 'TEACHER' });
      expect(taken.status).toBe(409);
      expect((await invite(1, TRIAL_ADMIN)).status).toBe(201);
    });

    it('allows none at zero, and is not there for a school whose trial was cleared', async () => {
      process.env.SELF_SERVE_DAILY_INVITES = '0';
      expect(answerOf(await invite(1, TRIAL_ADMIN))).toEqual(FULL);
      await pool.query("UPDATE schools SET trial_ends_at = NULL WHERE school_code = 'PLAYGROUND'");
      standing.refresh('PLAYGROUND');
      expect((await invite(1, TRIAL_ADMIN)).status).toBe(201);
    });

    it('never limits or counts a founder school', async () => {
      for (const n of [1, 2, 3]) expect((await invite(n)).status).toBe(201);
      expect((await pool.query('SELECT 1 FROM school_email_daily')).rows).toHaveLength(0);
    });
  });

  describe('PATCH /api/admin/users/:id', () => {
    it('updates name, role and access', async () => {
      const res = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Admin', role: 'ADMIN', isVerifiedSchool: false,
      });

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(expect.objectContaining({
        username: 'Tina Admin', role: 'ADMIN', isVerifiedSchool: false,
      }));
    });

    describe('"Also teaches" (admins who teach)', () => {
      const asAdmin = { firstName: 'Tina', lastName: 'Teacher', role: 'ADMIN', isVerifiedSchool: true };
      const stored = async () =>
        (await pool.query(`SELECT also_teaches FROM users WHERE user_id = $1`, [TEACHER_ID])).rows[0].also_teaches;

      it('keeps a teacher teaching when they are made an admin, and clears it when they go back', async () => {
        const promoted = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send(asAdmin);
        expect(promoted.status).toBe(200);
        expect(promoted.body.data).toEqual(expect.objectContaining({ role: 'ADMIN', alsoTeaches: true, isTeachingStaff: true }));
        expect(await stored()).toBe(true);

        const back = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, role: 'TEACHER' });
        expect(back.body.data).toEqual(expect.objectContaining({ role: 'TEACHER', alsoTeaches: false, isTeachingStaff: true }));
        expect(await stored()).toBe(false);
      });

      it('turns on and off for an admin, and a form that does not send it keeps it', async () => {
        await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: false });
        expect(await stored()).toBe(false);

        const on = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: true });
        expect(on.body.data.alsoTeaches).toBe(true);
        await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send(asAdmin);
        expect(await stored()).toBe(true);

        const off = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: false });
        expect(off.status).toBe(200);
        expect(off.body.data).toEqual(expect.objectContaining({ alsoTeaches: false, isTeachingStaff: false }));
      });

      it('is never stored for a teacher or parent, and rejects a non-boolean', async () => {
        await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`)
          .send({ firstName: 'Tina', lastName: 'Teacher', role: 'TEACHER', isVerifiedSchool: true, alsoTeaches: true });
        expect(await stored()).toBe(false);
        const bad = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: 'yes' });
        expect(bad.status).toBe(400);
      });

      it('409s turning it off while they still lead, co-teach or homeroom this year', async () => {
        await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send(asAdmin);
        const { rows: [cls] } = await pool.query(
          `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
           VALUES ('ALHAADIACADEMY', '4', 'Science', 'Someone Else', $1, $2) RETURNING class_id`,
          [ADMIN_ID, yearId]
        );
        await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [cls.class_id, TEACHER_ID]);

        const res = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: false });

        expect(res.status).toBe(409);
        expect(res.body.message).toMatch(/still teach/);
        expect(res.body.data.blockers.classes).toEqual([expect.objectContaining({ subject: 'Science', isLead: false })]);
        expect(await stored()).toBe(true);
        // Promoting a teacher who teaches while saying "doesn't teach" is held back the same way.
        await pool.query(`UPDATE users SET role = 'TEACHER', also_teaches = FALSE WHERE user_id = $1`, [TEACHER_ID]);
        const promote = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: false });
        expect(promote.status).toBe(409);
        // An archived class isn't taught any more: it doesn't hold the switch on.
        await pool.query(`UPDATE classes SET archived_at = NOW() WHERE class_id = $1`, [cls.class_id]);
        const office = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...asAdmin, alsoTeaches: false });
        expect(office.status).toBe(200);
        expect(await stored()).toBe(false);
      });

      it('can be set on invite, for admins only', async () => {
        const admin = await authenticatedRequest('post', '/api/admin/users').send({
          firstName: 'Pat', lastName: 'Principal', email: 'pat.principal@example.com', role: 'ADMIN', alsoTeaches: true,
        });
        expect(admin.status).toBe(201);
        expect(admin.body.data).toEqual(expect.objectContaining({ alsoTeaches: true, isTeachingStaff: true }));

        const teacher = await authenticatedRequest('post', '/api/admin/users').send({
          firstName: 'Tom', lastName: 'Teach', email: 'tom.teach@example.com', role: 'TEACHER', alsoTeaches: true,
        });
        const { rows } = await pool.query(`SELECT also_teaches FROM users WHERE user_id = $1`, [teacher.body.data.userId]);
        expect(rows[0].also_teaches).toBe(false);
      });
    });

    it('takes a phone number on invite too', async () => {
      const res = await authenticatedRequest('post', '/api/admin/users').send({
        firstName: 'Rana', lastName: 'Phone', email: 'rana.phone@example.com', role: 'TEACHER', phone: '416-555-0177',
      });
      expect(res.status).toBe(201);
      expect(res.body.data.phone).toBe('416-555-0177');
    });

    it('saves, keeps and clears a phone number', async () => {
      const base = { firstName: 'Tina', lastName: 'Teacher', role: 'TEACHER', isVerifiedSchool: true };
      const set = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...base, phone: '(905) 555-0142' });
      expect(set.status).toBe(200);
      expect(set.body.data.phone).toBe('(905) 555-0142');
      // A form that doesn't send it keeps it.
      const kept = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send(base);
      expect(kept.body.data.phone).toBe('(905) 555-0142');
      const detail = await authenticatedRequest('get', `/api/admin/users/${TEACHER_ID}`);
      expect(detail.body.data.phone).toBe('(905) 555-0142');
      expect((await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...base, phone: '12' })).status).toBe(400);
      const cleared = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({ ...base, phone: null });
      expect(cleared.body.data.phone).toBeNull();
    });

    it('saves and clears a staff title shown to parents', async () => {
      const set = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Admin', role: 'ADMIN', isVerifiedSchool: true, staffTitle: '  Vice Principal ',
      });
      expect(set.status).toBe(200);
      expect(set.body.data.staffTitle).toBe('Vice Principal');

      const cleared = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Admin', role: 'ADMIN', isVerifiedSchool: true, staffTitle: '',
      });
      expect(cleared.body.data.staffTitle).toBeNull();

      const tooLong = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Admin', role: 'ADMIN', isVerifiedSchool: true, staffTitle: 'x'.repeat(61),
      });
      expect(tooLong.status).toBe(400);
    });

    it('keeps a staff title for admins only', async () => {
      await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Admin', role: 'ADMIN', isVerifiedSchool: true, staffTitle: 'Vice Principal',
      });

      const demoted = await authenticatedRequest('patch', `/api/admin/users/${TEACHER_ID}`).send({
        firstName: 'Tina', lastName: 'Teacher', role: 'TEACHER', isVerifiedSchool: true, staffTitle: 'Vice Principal',
      });
      expect(demoted.status).toBe(200);
      expect(demoted.body.data.role).toBe('TEACHER');
      expect(demoted.body.data.staffTitle).toBeNull();
    });

    it('stops an admin demoting themselves', async () => {
      const res = await authenticatedRequest('patch', `/api/admin/users/${ADMIN_ID}`).send({
        firstName: 'Admin', lastName: 'User', role: 'TEACHER', isVerifiedSchool: true,
      });
      expect(res.status).toBe(400);
    });

    it('404s for a user in another school', async () => {
      const res = await authenticatedRequest('patch', `/api/admin/users/${OTHER_SCHOOL_ID}`).send({
        firstName: 'Olly', lastName: 'Other', role: 'ADMIN', isVerifiedSchool: true,
      });
      expect(res.status).toBe(404);

      const { rows } = await pool.query(`SELECT role FROM users WHERE user_id = $1`, [OTHER_SCHOOL_ID]);
      expect(rows[0].role).toBe('TEACHER');
    });
  });

  describe('POST /api/admin/users/:id/archive', () => {
    it('archives a user: hidden flag set, school access revoked, invite tokens gone', async () => {
      await pool.query(`INSERT INTO password_reset_tokens (user_id, expires_at) VALUES ($1, NOW() + interval '1 day')`, [TEACHER_ID]);

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/archive`);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(expect.objectContaining({ isArchived: true, isVerifiedSchool: false }));
      expect(res.body.data.archivedAt).toBeTruthy();

      const { rows } = await pool.query(`SELECT is_archived, archived_by FROM users WHERE user_id = $1`, [TEACHER_ID]);
      expect(rows[0]).toEqual({ is_archived: true, archived_by: ADMIN_ID });
      const tokens = await pool.query(`SELECT 1 FROM password_reset_tokens WHERE user_id = $1`, [TEACHER_ID]);
      expect(tokens.rows).toHaveLength(0);

      // Still listed, flagged, and sorted after active users.
      const list = await authenticatedRequest('get', '/api/admin/users');
      const archived = list.body.data.find((u) => u.userId === TEACHER_ID);
      expect(archived.isArchived).toBe(true);
      expect(list.body.data[list.body.data.length - 1].userId).toBe(TEACHER_ID);
    });

    it('409s with the blockers while they lead a class or homeroom this year', async () => {
      await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('ALHAADIACADEMY', '3', 'Math', 'Tina Teacher', $1, $2)`,
        [TEACHER_ID, yearId]
      );
      await pool.query(
        `INSERT INTO students (name, school, grade, homeroom_teacher_id, school_year_id)
         VALUES ('Sam Student', 'ALHAADIACADEMY', '3', $1, $2)`,
        [TEACHER_ID, yearId]
      );

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/archive`);

      expect(res.status).toBe(409);
      expect(res.body.data.blockers.classes).toEqual([expect.objectContaining({ grade: '3', subject: 'Math' })]);
      expect(res.body.data.blockers.homeroomStudents).toBe(1);

      const details = await authenticatedRequest('get', `/api/admin/users/${TEACHER_ID}`);
      expect(details.body.data.archiveBlockers.classes).toHaveLength(1);
      expect(details.body.data.archiveBlockers.homeroomStudents).toBe(1);

      const { rows } = await pool.query(`SELECT is_archived FROM users WHERE user_id = $1`, [TEACHER_ID]);
      expect(rows[0].is_archived).toBe(false);
    });

    it('ignores classes from other school years', async () => {
      const { rows } = await pool.query(
        `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
         SELECT 'ALHAADIACADEMY', school_id, '2019-2020', DATE '2019-09-01', DATE '2020-06-30', FALSE
         FROM schools WHERE school_code = 'ALHAADIACADEMY' RETURNING school_year_id`
      );
      await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('ALHAADIACADEMY', '3', 'Math', 'Tina Teacher', $1, $2)`,
        [TEACHER_ID, rows[0].school_year_id]
      );

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/archive`);
      expect(res.status).toBe(200);
    });

    it('judges blockers against the active year even when another year is selected', async () => {
      await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('ALHAADIACADEMY', '3', 'Math', 'Tina Teacher', $1, $2)`,
        [TEACHER_ID, yearId]
      );
      const { rows } = await pool.query(
        `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
         SELECT 'ALHAADIACADEMY', school_id, '2019-2020', DATE '2019-09-01', DATE '2020-06-30', FALSE
         FROM schools WHERE school_code = 'ALHAADIACADEMY' RETURNING school_year_id`
      );

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/archive`)
        .set('X-School-Year', rows[0].school_year_id);

      expect(res.status).toBe(409);
      expect(res.body.data.blockers.classes).toHaveLength(1);
    });

    it('refuses self-archive, already-archived, and other schools', async () => {
      expect((await authenticatedRequest('post', `/api/admin/users/${ADMIN_ID}/archive`)).status).toBe(400);
      expect((await authenticatedRequest('post', `/api/admin/users/${OTHER_SCHOOL_ID}/archive`)).status).toBe(404);
      await authenticatedRequest('post', `/api/admin/users/${PARENT_ID}/archive`);
      expect((await authenticatedRequest('post', `/api/admin/users/${PARENT_ID}/archive`)).status).toBe(409);
    });

    it('blocks editing an archived account', async () => {
      await authenticatedRequest('post', `/api/admin/users/${PARENT_ID}/archive`);
      const res = await authenticatedRequest('patch', `/api/admin/users/${PARENT_ID}`).send({
        firstName: 'Paul', lastName: 'Parent', role: 'PARENT', isVerifiedSchool: true,
      });
      expect(res.status).toBe(409);
    });
  });

  describe('POST /api/admin/users/:id/unarchive', () => {
    it('restores an archived user with school access', async () => {
      await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/archive`);

      const res = await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/unarchive`);

      expect(res.status).toBe(200);
      expect(res.body.data).toEqual(expect.objectContaining({ isArchived: false, isVerifiedSchool: true, archivedAt: null }));
      const { rows } = await pool.query(`SELECT archived_by FROM users WHERE user_id = $1`, [TEACHER_ID]);
      expect(rows[0].archived_by).toBeNull();
    });

    it('409s when not archived and 404s for other schools', async () => {
      expect((await authenticatedRequest('post', `/api/admin/users/${TEACHER_ID}/unarchive`)).status).toBe(409);
      expect((await authenticatedRequest('post', `/api/admin/users/${OTHER_SCHOOL_ID}/unarchive`)).status).toBe(404);
    });
  });

  describe('DELETE /api/admin/users/:id', () => {
    it('deletes a user in the school', async () => {
      const res = await authenticatedRequest('delete', `/api/admin/users/${PARENT_ID}`);
      expect(res.status).toBe(200);

      const { rows } = await pool.query(`SELECT 1 FROM users WHERE user_id = $1`, [PARENT_ID]);
      expect(rows).toHaveLength(0);
    });

    it('refuses to delete the admin themselves', async () => {
      const res = await authenticatedRequest('delete', `/api/admin/users/${ADMIN_ID}`);
      expect(res.status).toBe(400);
    });

    it('409s when the user still leads a class', async () => {
      await pool.query(
        `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id)
         VALUES ('ALHAADIACADEMY', '3', 'Math', 'Tina Teacher', $1, $2)`,
        [TEACHER_ID, yearId]
      );
      const res = await authenticatedRequest('delete', `/api/admin/users/${TEACHER_ID}`);
      expect(res.status).toBe(409);
    });

    it('404s for a user in another school', async () => {
      const res = await authenticatedRequest('delete', `/api/admin/users/${OTHER_SCHOOL_ID}`);
      expect(res.status).toBe(404);
    });
  });

  describe('student logins', () => {
    const STUDENT_ID = '550e8400-e29b-41d4-a716-446655440010';

    beforeEach(async () => {
      await pool.query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ($1, 'amal.haddad@example.com', 'Amal Haddad', '!', 'Amal', 'Haddad', 'ALHAADIACADEMY', 'STUDENT', true, true)`,
        [STUDENT_ID]
      );
    });

    it('do not exist to the Users page routes: every :id route answers 404 and changes nothing', async () => {
      const url = `/api/admin/users/${STUDENT_ID}`;
      expect((await authenticatedRequest('get', url)).status).toBe(404);
      expect((await authenticatedRequest('patch', url)
        .send({ firstName: 'Amal', lastName: 'Haddad', role: 'TEACHER', isVerifiedSchool: true })).status).toBe(404);
      expect((await authenticatedRequest('post', `${url}/resend-invite`)).status).toBe(404);
      expect((await authenticatedRequest('post', `${url}/archive`)).status).toBe(404);
      expect((await authenticatedRequest('delete', url)).status).toBe(404);

      await pool.query(`UPDATE users SET is_archived = true WHERE user_id = $1`, [STUDENT_ID]);
      expect((await authenticatedRequest('post', `${url}/unarchive`)).status).toBe(404);
      expect((await authenticatedRequest('patch', url)
        .send({ firstName: 'Amal', lastName: 'Haddad', role: 'TEACHER', isVerifiedSchool: true })).status).toBe(404);

      const { rows } = await pool.query(`SELECT role::text AS role, is_archived FROM users WHERE user_id = $1`, [STUDENT_ID]);
      expect(rows).toEqual([{ role: 'STUDENT', is_archived: true }]);
    });
  });
});
