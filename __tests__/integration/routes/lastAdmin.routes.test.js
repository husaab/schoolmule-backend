// A school that made itself always keeps one administrator who can run it:
// no way of deleting, archiving or changing accounts may take the last one.
// Schools made by SchoolMule's owner work as they always have. Made-up people
// and schools only.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SELF_MADE = 'PLAYGROUND';
const FOUNDER_SCHOOL = 'ALHAADIACADEMY';
const LAST_ADMIN = {
  status: 409, code: 'LAST_ADMIN', message: "You're the only admin at this school. Add another admin first, or contact SchoolMule to close the school.",
};

describe("Integration: a self-made school's last admin", () => {
  let pool, owner;
  const owners = process.env.PLATFORM_OWNER_EMAILS;

  beforeAll(() => { getApp(); pool = getTestPool(); });
  afterAll(() => { if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners; });

  /** An account, and the token of a session it opened. */
  const add = async (name, { school = SELF_MADE, role = 'ADMIN', ...fields } = {}) => {
    const email = `${name}@example.test`;
    const row = { email, username: 'Test Person', password: 'hashed', first_name: 'Test', last_name: 'Person', school, role, is_verified: true, is_verified_school: true, ...fields };
    const keys = Object.keys(row);
    const { rows } = await pool.query(
      `INSERT INTO users (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING user_id`, Object.values(row));
    return { userId: rows[0].user_id, email, username: 'Test Person', school, role };
  };
  // Someone who made the school on the website with an emailed code: no password yet.
  const addFounder = async (fields = {}) => {
    const founder = await add('founder', { password: '!', last_login_at: new Date(), ...fields });
    await pool.query('UPDATE schools SET created_by_user_id = $2 WHERE school_code = $1', [SELF_MADE, founder.userId]);
    return founder;
  };
  const restrictedRole = async (school = SELF_MADE) => (await pool.query(
    "INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Office', '{users}') RETURNING role_id", [school])).rows[0].role_id;

  const send = (who, method, path, body = {}) => authenticatedRequest(method, path, who).send(body);
  const deleteMyself = (who) => send(who, 'delete', '/api/auth/delete-user');
  const answerOf = (res) => ({ status: res.status, code: res.body.code, message: res.body.message });
  const stateOf = async ({ userId }) => (await pool.query('SELECT role::text AS role, is_archived AS archived, staff_role_id AS restricted FROM users WHERE user_id = $1', [userId])).rows[0];
  const ADMIN_STILL = { role: 'ADMIN', archived: false, restricted: null };

  beforeEach(async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    await pool.query(
      `INSERT INTO schools (school_code, name, origin, trial_ends_at) VALUES ($1, 'Maple Grove Academy', 'self_serve', NOW() + interval '20 days')`, [SELF_MADE]);
    owner = await add('owner', { school: FOUNDER_SCHOOL });
  });

  describe('deleting your own account', () => {
    it('is refused to the only admin, and works once there is another', async () => {
      const founder = await addFounder();
      expect(answerOf(await deleteMyself(founder))).toEqual(LAST_ADMIN);
      expect(await stateOf(founder)).toEqual(ADMIN_STILL);

      const second = await add('second');
      expect((await deleteMyself(founder)).status).toBe(200);
      expect((await stateOf(founder)).archived).toBe(true);
      expect(answerOf(await deleteMyself(second))).toEqual(LAST_ADMIN);
    });

    it('counts only someone who can run the school as another admin', async () => {
      const founder = await addFounder();
      await add('invited', { password: '!' });
      await add('archived', { is_archived: true });
      await add('restricted', { staff_role_id: await restrictedRole() });
      await add('teacher', { role: 'TEACHER' });
      await add('elsewhere', { school: FOUNDER_SCHOOL });
      expect(answerOf(await deleteMyself(founder))).toEqual(LAST_ADMIN);
      // The founder counts, without a password.
      expect((await deleteMyself(await add('joined'))).status).toBe(200);
    });

    it('lets one of two go when both ask at once', async () => {
      const both = [await add('first'), await add('second')];
      const answers = await Promise.all(both.map(deleteMyself));
      expect(answers.map((r) => r.status).sort()).toEqual([200, 409]);
      expect((await Promise.all(both.map(stateOf))).filter((u) => !u.archived)).toHaveLength(1);
    });

    it("is as it was for everyone else there, and for a founder school's only admin", async () => {
      await addFounder();
      expect((await deleteMyself(await add('teacher', { role: 'TEACHER' }))).status).toBe(200);
      expect((await deleteMyself(await add('parent', { role: 'PARENT' }))).status).toBe(200);
      expect((await deleteMyself(await add('restricted', { staff_role_id: await restrictedRole() }))).status).toBe(200);
      expect((await deleteMyself(owner)).status).toBe(200);
    });
  });

  describe("the school's own user admin", () => {
    // `admin` was let go on another server a moment ago: this one still lets them act for a few seconds.
    let admin, last;
    beforeEach(async () => {
      admin = await add('admin');
      last = await add('last');
      expect((await send(admin, 'get', '/api/admin/users')).status).toBe(200);
      await pool.query('UPDATE users SET is_archived = true WHERE user_id = $1', [admin.userId]);
    });

    const edit = (fields) => ({ firstName: 'Test', lastName: 'Person', role: 'ADMIN', isVerifiedSchool: true, ...fields });
    const WAYS = {
      'archive them': () => send(admin, 'post', `/api/admin/users/${last.userId}/archive`),
      'delete them': () => send(admin, 'delete', `/api/admin/users/${last.userId}`),
      'make them a teacher': () => send(admin, 'patch', `/api/admin/users/${last.userId}`, edit({ role: 'TEACHER' })),
      'give them a restricted role': async () => send(admin, 'patch', `/api/admin/users/${last.userId}`, edit({ accessRoleId: await restrictedRole() })),
      'delete them (older route)': () => send(admin, 'delete', `/api/users/${last.userId}`),
      'make them a teacher (older route)': () => send(admin, 'put', `/api/users/${last.userId}`,
        { email: last.email, username: 'Test Person', school: SELF_MADE, role: 'TEACHER' }),
    };

    it.each(Object.keys(WAYS))('cannot %s', async (way) => {
      expect(answerOf(await WAYS[way]())).toEqual(LAST_ADMIN);
      expect(await stateOf(last)).toEqual(ADMIN_STILL);
    });

    it.each(Object.keys(WAYS))('can %s while another admin is there', async (way) => {
      await add('third');
      expect((await WAYS[way]()).status).toBe(200);
      expect(await stateOf(last)).not.toEqual(ADMIN_STILL);
    });

    it('still edits their name', async () => {
      expect((await send(admin, 'patch', `/api/admin/users/${last.userId}`, edit({ firstName: 'New' }))).status).toBe(200);
    });
  });

  it('the only admin cannot give up the role themselves', async () => {
    const only = await add('only');
    expect(answerOf(await send(only, 'delete', `/api/users/${only.userId}`))).toEqual(LAST_ADMIN);
    expect(answerOf(await send(only, 'put', `/api/users/${only.userId}`, { email: only.email, username: 'Test Person', school: SELF_MADE, role: 'TEACHER' }))).toEqual(LAST_ADMIN);
    expect(answerOf(await send(only, 'patch', `/api/admin/users/${only.userId}`,
      { firstName: 'Test', lastName: 'Person', role: 'ADMIN', isVerifiedSchool: true, accessRoleId: await restrictedRole() }))).toEqual(LAST_ADMIN);
    expect(await stateOf(only)).toEqual(ADMIN_STILL);
  });

  describe('Observe', () => {
    const list = async (code = SELF_MADE) => (await send(owner, 'get', `/api/observe/schools/${code}/admins`)).body.data;
    const revoke = ({ userId }, code = SELF_MADE) => send(owner, 'delete', `/api/observe/schools/${code}/admins/${userId}`);
    const counts = async () => {
      const { activeAdmins, pendingAdmins } = (await send(owner, 'get', '/api/observe/schools')).body.data.find((s) => s.code === SELF_MADE);
      return { activeAdmins, pendingAdmins };
    };

    it('shows a founder who has signed in as active, password or not, and never takes them out', async () => {
      const founder = await addFounder();
      expect((await list()).map(({ email, status, inviteExpiresAt }) => ({ email, status, inviteExpiresAt })))
        .toEqual([{ email: founder.email, status: 'ACTIVE', inviteExpiresAt: null }]);
      expect(await counts()).toEqual({ activeAdmins: 1, pendingAdmins: 0 });
      expect(answerOf(await revoke(founder))).toEqual(LAST_ADMIN);
      expect((await send(owner, 'post', `/api/observe/schools/${SELF_MADE}/admins/${founder.userId}/resend`)).body.code).toBe('ALREADY_JOINED');

      await add('second');
      expect((await revoke(founder)).body.code).toBe('ALREADY_JOINED');
      expect(await stateOf(founder)).toEqual(ADMIN_STILL);
    });

    it('never takes out a founder whose first sign-in failed, either', async () => {
      const founder = await addFounder({ last_login_at: null });
      expect((await list()).map((a) => a.status)).toEqual(['PENDING']);
      expect(answerOf(await revoke(founder))).toEqual(LAST_ADMIN);
      expect(await stateOf(founder)).toEqual(ADMIN_STILL);
    });

    it('withdraws an invitation nobody took up, as before, at both kinds of school', async () => {
      await addFounder();
      for (const school of [SELF_MADE, FOUNDER_SCHOOL]) {
        const invited = await add(`invited.${school.toLowerCase()}`, { school, password: '!' });
        expect((await list(school)).find((a) => a.userId === invited.userId).status).toBe('PENDING');
        expect((await revoke(invited, school)).status).toBe(200);
        expect(await stateOf(invited)).toBeUndefined();
      }
      expect((await revoke(owner, FOUNDER_SCHOOL)).body.code).toBe('ALREADY_JOINED');
    });
  });
});
