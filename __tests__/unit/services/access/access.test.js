const perms = require('../../../../config/permissions');
const store = require('../../../../services/access/accessStore');
const {
  buildAccess, ensureAccess, accessForSession, can, canAny, isFullAdmin, isTeachingStaff, effectiveRole, accessPayload,
  AccessRevokedError, accessErrorResponse,
} = require('../../../../services/access/access');
const { giveRole, giveDanglingRole, archive, setRow, ROLE_ID } = require('../../../helpers/mockAccess');

const row = (fields = {}) => ({
  user_id: 'u1', school: 'ALHAADIACADEMY', base_role: 'ADMIN', is_archived: false, is_verified_school: true,
  staff_role_id: null, role_found: false, role_name: null, permissions: null, ...fields,
});
const reqFor = (user) => ({ user: { userId: 'u1', school: 'ALHAADIACADEMY', role: 'ADMIN', ...user } });

describe('buildAccess', () => {
  it('makes a built-in admin a full admin with every key', () => {
    const a = buildAccess(row(), 'ADMIN');
    expect(a.isFullAdmin).toBe(true);
    expect(a.isStaffView).toBe(true);
    expect([...a.permissions]).toEqual(perms.KEYS);
    expect(a.roleName).toBe('Admin');
  });

  it('gives a built-in teacher the teacher default', () => {
    const a = buildAccess(row({ base_role: 'TEACHER' }), 'TEACHER');
    expect(a.isFullAdmin).toBe(false);
    expect([...a.permissions]).toEqual([...perms.TEACHER_DEFAULT]);
  });

  it('gives an admin with a custom role exactly that role, and no full-admin powers', () => {
    const a = buildAccess(row({ staff_role_id: ROLE_ID, role_found: true, role_name: 'Office Staff', permissions: ['students', 'forms'] }), 'ADMIN');
    expect(a.isFullAdmin).toBe(false);
    expect([...a.permissions]).toEqual(['students', 'forms']);
    expect(a.roleName).toBe('Office Staff');
    expect(a.staffRoleId).toBe(ROLE_ID);
  });

  it('can widen a teacher with a custom role', () => {
    const a = buildAccess(row({ base_role: 'TEACHER', staff_role_id: ROLE_ID, role_found: true, permissions: ['finance'] }), 'TEACHER');
    expect([...a.permissions]).toEqual(['finance']);
  });

  it('fails closed when the role row is missing', () => {
    const a = buildAccess(row({ staff_role_id: ROLE_ID, role_found: false }), 'ADMIN');
    expect(a.permissions.size).toBe(0);
    expect(a.isFullAdmin).toBe(false);
  });

  it('drops unknown stored keys', () => {
    const a = buildAccess(row({ staff_role_id: ROLE_ID, role_found: true, permissions: ['students', 'roles.manage'] }), 'ADMIN');
    expect([...a.permissions]).toEqual(['students']);
  });

  it('makes every teacher, and an admin with "Also teaches" on, teaching staff', () => {
    expect(buildAccess(row({ base_role: 'TEACHER' }), 'TEACHER').isTeachingStaff).toBe(true);
    expect(buildAccess(row({ also_teaches: true }), 'ADMIN').isTeachingStaff).toBe(true);
    expect(buildAccess(row({ also_teaches: false }), 'ADMIN').isTeachingStaff).toBe(false);
    expect(buildAccess(row(), 'ADMIN').isTeachingStaff).toBe(false);
    // On a custom access role too: teaching isn't a permission, so the role doesn't change it.
    expect(buildAccess(row({ also_teaches: true, staff_role_id: ROLE_ID, role_found: true, permissions: ['forms'] }), 'ADMIN').isTeachingStaff).toBe(true);
    // ...and it grants nothing.
    expect([...buildAccess(row({ base_role: 'TEACHER', also_teaches: true }), 'TEACHER').permissions]).toEqual([...perms.TEACHER_DEFAULT]);
  });

  it('never makes a parent or student view teaching staff', () => {
    expect(buildAccess(row({ also_teaches: true }), 'PARENT').isTeachingStaff).toBe(false);
    expect(buildAccess(row({ base_role: 'TEACHER' }), 'PARENT').isTeachingStaff).toBe(false);
  });

  it('gives parent and student views nothing', () => {
    expect(buildAccess(row(), 'PARENT').permissions.size).toBe(0);
    expect(buildAccess(row(), 'PARENT').isStaffView).toBe(false);
    expect(buildAccess(null, 'STUDENT').isStaffView).toBe(false);
  });
});

describe('ensureAccess', () => {
  it('resolves once per request', async () => {
    const req = reqFor({});
    const a = await ensureAccess(req);
    expect(await ensureAccess(req)).toBe(a);
    expect(store.fetchAccessRow).toHaveBeenCalledTimes(1);
  });

  it('gives a parent or student view no permissions, whatever the row says', async () => {
    const parent = await ensureAccess(reqFor({ role: 'PARENT' }));
    const student = await ensureAccess(reqFor({ role: 'STUDENT' }));
    expect(parent.isStaffView).toBe(false);
    expect(student.isStaffView).toBe(false);
  });

  it("ends an archived (or deleted) parent's or student's session too", async () => {
    archive('u1');
    await expect(ensureAccess(reqFor({ role: 'PARENT' }))).rejects.toBeInstanceOf(AccessRevokedError);
    await expect(ensureAccess(reqFor({ role: 'STUDENT' }))).rejects.toBeInstanceOf(AccessRevokedError);
  });

  it('revokes an archived account at once', async () => {
    archive('u1');
    await expect(ensureAccess(reqFor({}))).rejects.toMatchObject({ code: 'SESSION_REVOKED', status: 401 });
  });

  it('revokes a token whose account moved school', async () => {
    setRow('u1', { school: 'PLAYGROUND' });
    await expect(ensureAccess(reqFor({}))).rejects.toBeInstanceOf(AccessRevokedError);
  });

  describe('at a suspended school', () => {
    const owners = process.env.PLATFORM_OWNER_EMAILS;
    beforeEach(() => { process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test'; });
    afterEach(() => { if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners; });

    it.each(['ADMIN', 'TEACHER', 'PARENT', 'STUDENT'])('stops the %s view', async (role) => {
      setRow('u1', { school_status: 'suspended' });
      await expect(ensureAccess(reqFor({ role, email: 'person@example.test' }))).rejects.toMatchObject({ code: 'SCHOOL_SUSPENDED', status: 403 });
    });

    it("never stops the platform owner's own account", async () => {
      setRow('u1', { school_status: 'suspended' });
      expect((await ensureAccess(reqFor({ email: 'Owner@Example.test' }))).isFullAdmin).toBe(true);
    });

    it("stops a second account holding the owner's address in other capitals", async () => {
      setRow('u9', { school_status: 'suspended' });
      require('../../../__mocks__/config/database').query.mockOwnerAccountResponseOnce({ rows: [{ holds: false }] });
      await expect(ensureAccess(reqFor({ userId: 'u9', email: 'OWNER@example.test' }))).rejects.toMatchObject({ code: 'SCHOOL_SUSPENDED' });
    });

    it("stops someone previewing the site as the owner", async () => {
      setRow('u1', { school_status: 'suspended' });
      await expect(ensureAccess(reqFor({ email: 'owner@example.test', impersonator: { userId: 'u2' } }))).rejects.toMatchObject({ code: 'SCHOOL_SUSPENDED' });
    });

    it('still ends an archived account with a sign-out, not the pause', async () => {
      setRow('u1', { school_status: 'suspended', is_archived: true });
      await expect(ensureAccess(reqFor({}))).rejects.toMatchObject({ code: 'SESSION_REVOKED' });
    });

    it('answers in the words the person will read', () => {
      const res = { status: jest.fn().mockReturnThis(), json: jest.fn() };
      accessErrorResponse(res, new AccessRevokedError('SCHOOL_SUSPENDED'));
      expect(res.status).toHaveBeenCalledWith(403);
      expect(res.json).toHaveBeenCalledWith({
        success: false, status: 'failed', code: 'SCHOOL_SUSPENDED', message: "This school's account is paused. Contact SchoolMule to restore it.",
      });
    });
  });

  it.each([{ school_status: 'active' }, { school_status: null }, {}])('changes nothing for any other school (%j)', async (fields) => {
    setRow('u1', fields);
    expect((await ensureAccess(reqFor({}))).isFullAdmin).toBe(true);
    expect((await ensureAccess(reqFor({ role: 'PARENT' }))).isStaffView).toBe(false);
  });

  it('refuses a teacher whose school approval was withdrawn', async () => {
    setRow('u1', { base_role: 'TEACHER', is_verified_school: false });
    await expect(ensureAccess(reqFor({ role: 'TEACHER' }))).rejects.toMatchObject({ code: 'ACCOUNT_NOT_VERIFIED', status: 403 });
  });

  it('applies a custom role from the database, not the token', async () => {
    giveRole('u1', ['users']);
    const req = reqFor({});
    await ensureAccess(req);
    expect(can(req, 'users')).toBe(true);
    expect(can(req, 'finance')).toBe(false);
    expect(isFullAdmin(req)).toBe(false);
  });

  it('treats a dangling role as no permissions', async () => {
    giveDanglingRole('u1');
    const req = reqFor({});
    await ensureAccess(req);
    expect(req.access.permissions.size).toBe(0);
  });
});

describe('accessForSession', () => {
  it('reads fresh and builds the active view', async () => {
    giveRole('u1', ['forms'], 'Office Staff');
    const a = await accessForSession({ userId: 'u1', school: 'ALHAADIACADEMY', baseRole: 'ADMIN' }, 'ADMIN');
    expect(store.fetchAccessRow).toHaveBeenCalledWith(expect.objectContaining({ userId: 'u1' }), { fresh: true });
    expect(accessPayload(a)).toEqual({ permissions: ['forms'], isFullAdmin: false, isTeachingStaff: false, accessRole: { id: ROLE_ID, name: 'Office Staff' } });
  });

  it('is empty for a parent view without a lookup', async () => {
    const a = await accessForSession({ userId: 'u1', school: 'ALHAADIACADEMY', baseRole: 'ADMIN' }, 'PARENT');
    expect(accessPayload(a)).toEqual({ permissions: [], isFullAdmin: false, isTeachingStaff: false, accessRole: null });
    expect(store.fetchAccessRow).not.toHaveBeenCalled();
  });
});

describe('can and friends', () => {
  it('fail closed without req.access', () => {
    expect(can({}, 'students')).toBe(false);
    expect(isFullAdmin({})).toBe(false);
    expect(isTeachingStaff({})).toBe(false);
  });

  it('throw on a mistyped key', () => {
    expect(() => can({}, 'student')).toThrow('Unknown permission key: student');
  });

  it('canAny passes on any key', async () => {
    giveRole('u1', ['forms']);
    const req = reqFor({});
    await ensureAccess(req);
    expect(canAny(req, 'finance', 'forms')).toBe(true);
    expect(canAny(req, 'finance', 'analytics')).toBe(false);
  });
});

describe('effectiveRole', () => {
  it('keeps a full admin an admin', async () => {
    const req = reqFor({});
    await ensureAccess(req);
    expect(effectiveRole(req, 'messages.all')).toBe('ADMIN');
  });

  it('treats a restricted admin without the key as a teacher', async () => {
    giveRole('u1', ['forms']);
    const req = reqFor({});
    await ensureAccess(req);
    expect(effectiveRole(req, 'messages.all')).toBe('TEACHER');
  });

  it('lifts a teacher holding the key', async () => {
    giveRole('u1', ['messages.all']);
    const req = reqFor({ role: 'TEACHER' });
    setRow('u1', { base_role: 'TEACHER', staff_role_id: ROLE_ID, role_found: true, permissions: ['messages.all'] });
    await ensureAccess(req);
    expect(effectiveRole(req, 'messages.all')).toBe('ADMIN');
  });

  it('leaves a parent a parent', async () => {
    const req = reqFor({ role: 'PARENT' });
    await ensureAccess(req);
    expect(effectiveRole(req, 'messages.all')).toBe('PARENT');
  });
});
