const perms = require('../../../config/permissions');

describe('config/permissions', () => {
  it('has 22 unique keys, each in a known group', () => {
    expect(perms.KEYS).toHaveLength(22);
    expect(new Set(perms.KEYS).size).toBe(22);
    const groups = new Set(perms.GROUPS.map((g) => g.id));
    perms.PERMISSIONS.forEach((p) => {
      expect(groups.has(p.group)).toBe(true);
      expect(p.label).toBeTruthy();
      expect(p.description).toBeTruthy();
    });
  });

  it('gives the built-in Admin every key', () => {
    expect(perms.ADMIN_DEFAULT).toEqual(perms.KEYS);
  });

  it("keeps today's teacher access: students, analytics, report cards and general attendance", () => {
    expect([...perms.TEACHER_DEFAULT].sort()).toEqual(['analytics', 'attendance.daily', 'media', 'report_cards', 'students']);
    expect(perms.TEACHER_DEFAULT).not.toContain('media.manage');
    expect(perms.TEACHER_DEFAULT).not.toContain('shop');
    expect(perms.TEACHER_DEFAULT).not.toContain('shop.handout');
    perms.TEACHER_DEFAULT.forEach((k) => expect(perms.isKnownPermission(k)).toBe(true));
  });

  it('builds the Office Staff preset without classes, analytics, finance or hand-out only', () => {
    expect(perms.OFFICE_STAFF_PRESET).toEqual([
      'report_cards', 'students', 'students.export', 'users', 'attendance.daily', 'attendance.classes', 'staff_attendance',
      'messages.all', 'announcements.school', 'media', 'forms', 'shop', 'scheduling', 'bells', 'school_setup',
    ]);
  });

  it('has "Hand out shop orders" in operations, held by full admins only (in no other default or preset)', () => {
    const handout = perms.PERMISSIONS.find((p) => p.key === 'shop.handout');
    expect(handout).toMatchObject({ group: 'operations', label: 'Hand out shop orders' });
    expect(perms.ADMIN_DEFAULT).toContain('shop.handout');
    expect(perms.TEACHER_DEFAULT).not.toContain('shop.handout');
    expect(perms.OFFICE_STAFF_PRESET).not.toContain('shop.handout');
    const catalog = perms.catalogForApi();
    expect(catalog.presets.every((p) => !p.permissions.includes('shop.handout'))).toBe(true);
    expect(catalog.builtIns.find((b) => b.id === 'teacher').permissions).not.toContain('shop.handout');
  });

  describe('normalizePermissions', () => {
    it('dedupes, trims and returns catalog order', () => {
      expect(perms.normalizePermissions([' forms', 'students', 'forms'])).toEqual({ valid: ['students', 'forms'], unknown: [] });
    });

    it('reports unknown keys', () => {
      expect(perms.normalizePermissions(['students', 'roles.manage', 7]).unknown).toEqual(['roles.manage', 7]);
    });

    it('flags anything that is not an array', () => {
      expect(perms.normalizePermissions('students')).toEqual({ valid: [], unknown: [], notArray: true });
    });
  });

  it('describes the catalog for the roles editor', () => {
    const catalog = perms.catalogForApi();
    expect(catalog.permissions).toHaveLength(22);
    expect(catalog.builtIns.map((b) => b.id)).toEqual(['admin', 'teacher']);
    expect(catalog.presets[0]).toEqual({ id: 'office-staff', name: 'Office Staff', permissions: [...perms.OFFICE_STAFF_PRESET] });
  });

  it('reserves the built-in names', () => {
    expect(perms.RESERVED_ROLE_NAMES.has('admin')).toBe(true);
    expect(perms.RESERVED_ROLE_NAMES.has('teacher')).toBe(true);
  });
});
