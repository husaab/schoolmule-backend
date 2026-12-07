// The staff directory (/api/staff): pictures from the matching account, and
// entries linked to a teacher or admin account that follow it (name with
// salutation, email, this year's classes and homeroom), while the office
// keeps the role, phone and hours. The account's own phone never shows.
// Synthetic identities only (Test ..., @example.test).
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');

const SCHOOL = 'ALHAADIACADEMY';
const TEACHER_ID = '550e8400-e29b-41d4-a716-446655440001';
const CO_TEACHER_ID = '550e8400-e29b-41d4-a716-446655440002';
const PRINCIPAL_ID = '550e8400-e29b-41d4-a716-446655440003';
const OTHER_SCHOOL_ID = '550e8400-e29b-41d4-a716-446655440009';
const PARENT = { userId: '550e8400-e29b-41d4-a716-446655440020', email: 'parent@example.test', role: 'PARENT' };
const TEACHER = { userId: TEACHER_ID, email: 'rana.saleh@example.test', role: 'TEACHER' };

describe('Integration: Staff directory', () => {
  let pool;

  beforeAll(() => { getApp(); pool = getTestPool(); });

  const user = (id, email, school, extra = {}) => pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school,
                        avatar, photo_path, honorific, phone, staff_title, is_archived)
     VALUES ($1, $2, $6, 'hashed', $7, $8, $3, $9, true, true, $4::jsonb, $5, $10, $11, $12, $13)`,
    [id, email, school, extra.avatar ? JSON.stringify(extra.avatar) : null, extra.photoPath ?? null, `user-${id.slice(-4)}`,
      extra.first ?? 'Rana', extra.last ?? 'Saleh', extra.role ?? 'TEACHER', extra.honorific ?? null, extra.phone ?? null,
      extra.title ?? null, extra.archived ?? false],
  );
  const staff = async (name, email, extra = {}) => (await pool.query(
    `INSERT INTO staff (school, full_name, staff_role, email, phone, phone_contact_hours)
     VALUES ('ALHAADIACADEMY', $1, $3, $2, $4, $5) RETURNING staff_id`,
    [name, email, extra.role ?? 'Teacher', extra.phone ?? null, extra.hours ?? null],
  )).rows[0].staff_id;
  const yearId = async () => (await pool.query(
    `SELECT school_year_id FROM school_years WHERE school = $1 AND is_active`, [SCHOOL],
  )).rows[0].school_year_id;
  const klass = async (teacherId, grade, subject, { year = null, term = 'Term 1', archived = false } = {}) => (await pool.query(
    `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id, term_name, archived_at)
     VALUES ($1, $2, $3, 'Test Teacher', $4, $5, $6, CASE WHEN $7 THEN NOW() END) RETURNING class_id`,
    [SCHOOL, grade, subject, teacherId, year ?? await yearId(), term, archived],
  )).rows[0].class_id;
  const homeroom = async (teacherId, grade) => pool.query(
    `INSERT INTO students (name, school, grade, homeroom_teacher_id, school_year_id) VALUES ('Test Student', $1, $2, $3, $4)`,
    [SCHOOL, grade, teacherId, await yearId()],
  );

  const ok = async (req, status = 200) => {
    const res = await req;
    if (res.status !== status) throw new Error(`expected ${status}, got ${res.status}: ${JSON.stringify(res.body)}`);
    return res.body;
  };
  const directory = async (who) => (await ok(authenticatedRequest('get', '/api/staff', who))).data;
  const accounts = async () => (await ok(authenticatedRequest('get', '/api/staff/accounts'))).data;
  const sync = (body, status = 200) => ok(authenticatedRequest('post', '/api/staff/sync').send(body), status);
  const patch = (id, body, status = 200) => ok(authenticatedRequest('patch', `/api/staff/${id}`).send(body), status);
  const byName = (rows, name) => rows.find((r) => r.fullName === name);

  it("shows the matching account's avatar and photo; a row with no account gets neither", async () => {
    const avatar = { style: 'hijab', skin: 2, bg: 4 };
    await user(TEACHER_ID, 'rana.saleh@example.com', SCHOOL, { avatar, photoPath: 'ALHAADIACADEMY/rana/p.png' });
    await staff('Rana Saleh', 'Rana.Saleh@Example.com');
    await staff('Omar Haddad', 'omar.haddad@example.com');

    const rows = await directory();
    expect(rows.find((r) => r.fullName === 'Rana Saleh')).toMatchObject({
      avatar, photoUrl: 'https://mock-signed-url.com/ALHAADIACADEMY/rana/p.png', userId: null,
    });
    expect(rows.find((r) => r.fullName === 'Omar Haddad')).toMatchObject({ avatar: null, photoUrl: null });
    expect(JSON.stringify(rows)).not.toContain('photoPath');
  });

  it("never borrows a picture from another school's account with the same email", async () => {
    await user(OTHER_SCHOOL_ID, 'rana.saleh@example.com', 'PLAYGROUND', { photoPath: 'PLAYGROUND/rana/p.png' });
    await staff('Rana Saleh', 'rana.saleh@example.com');
    expect((await directory()).find((r) => r.fullName === 'Rana Saleh')).toMatchObject({ avatar: null, photoUrl: null });
  });

  describe('who can see it', () => {
    const settings = async (who) => (await ok(authenticatedRequest('get', '/api/staff/settings', who))).data;
    const setVisible = (visibleToFamilies, who, status = 200) =>
      ok(authenticatedRequest('put', '/api/staff/settings', who).send({ visibleToFamilies }), status);

    it('families see it until the office keeps it for staff; staff always do', async () => {
      await staff('Omar Haddad', 'omar.haddad@example.test');
      expect(await settings(PARENT)).toEqual({ visibleToFamilies: true });
      expect(await directory(PARENT)).toHaveLength(1);

      expect((await setVisible(false)).data).toEqual({ visibleToFamilies: false });
      expect(await settings(PARENT)).toEqual({ visibleToFamilies: false });
      const refused = await ok(authenticatedRequest('get', '/api/staff', PARENT), 403);
      expect(refused.code).toBe('DIRECTORY_HIDDEN');
      const id = (await directory())[0].staffId;
      await ok(authenticatedRequest('get', `/api/staff/${id}`, PARENT), 403);
      // Staff in their own view keep it, and so does the office.
      expect(await directory(TEACHER)).toHaveLength(1);
      expect(await directory()).toHaveLength(1);
      // A staff member in their parent view is a family there.
      await ok(authenticatedRequest('get', '/api/staff', { ...TEACHER, role: 'PARENT', baseRole: 'TEACHER' }), 403);

      await setVisible(true);
      expect(await directory(PARENT)).toHaveLength(1);
    });

    it('only the people who manage users change it, with a true or false', async () => {
      await setVisible(false, TEACHER, 403);
      await setVisible(false, PARENT, 403);
      await setVisible('no', undefined, 400);
      expect(await settings()).toEqual({ visibleToFamilies: true });
    });
  });

  describe('entries linked to staff accounts', () => {
    beforeEach(async () => {
      await user(TEACHER_ID, 'rana.saleh@example.test', SCHOOL, { honorific: 'Ms.', phone: '416-555-0101' });
      await user(CO_TEACHER_ID, 'omar.test@example.test', SCHOOL, { first: 'Omar', last: 'Test' });
      await user(PRINCIPAL_ID, 'principal@example.test', SCHOOL, { first: 'Test', last: 'Principal', role: 'ADMIN', honorific: 'Dr.', title: 'Principal' });
    });

    it('lists the accounts with what their entry would show; Sync adds them, following each account', async () => {
      const math = await klass(TEACHER_ID, '4', 'Math');
      await klass(TEACHER_ID, '4', 'Math', { term: 'Term 2' }); // the same subject next term is one assignment
      await klass(TEACHER_ID, 'SK', 'Arabic');
      await klass(TEACHER_ID, '6', 'Old', { archived: true });
      const science = await klass(CO_TEACHER_ID, '5', 'Science');
      await pool.query(`INSERT INTO class_teachers (class_id, teacher_id) VALUES ($1, $2)`, [science, TEACHER_ID]);
      await homeroom(TEACHER_ID, '4');
      expect(math).toBeTruthy();

      const list = await accounts();
      const rana = list.find((a) => a.userId === TEACHER_ID);
      expect(rana).toMatchObject({
        fullName: 'Ms. Rana Saleh', email: 'rana.saleh@example.test', accountRole: 'TEACHER',
        teachingAssignments: ['SK Arabic', 'Grade 4 Math', 'Grade 5 Science'], homeroomGrade: '4',
        staffRole: 'Grade 4 Teacher', linkedStaffId: null, emailStaffId: null,
      });
      expect(list.find((a) => a.userId === PRINCIPAL_ID)).toMatchObject({ fullName: 'Dr. Test Principal', staffRole: 'Principal', accountRole: 'ADMIN', isTeachingStaff: false });
      expect(rana.isTeachingStaff).toBe(true);
      // An admin who also teaches is teaching staff, so Sync ticks them like a teacher.
      await pool.query(`UPDATE users SET also_teaches = TRUE WHERE user_id = $1`, [PRINCIPAL_ID]);
      expect((await accounts()).find((a) => a.userId === PRINCIPAL_ID).isTeachingStaff).toBe(true);

      expect((await sync({ add: [TEACHER_ID, PRINCIPAL_ID, TEACHER_ID] })).data).toEqual({ added: 2, linked: 0, skipped: 0 });

      const rows = await directory();
      expect(byName(rows, 'Ms. Rana Saleh')).toMatchObject({
        userId: TEACHER_ID, staffRole: 'Grade 4 Teacher', roleIsAuto: true, homeroomGrade: '4',
        teachingAssignments: ['SK Arabic', 'Grade 4 Math', 'Grade 5 Science'], email: 'rana.saleh@example.test',
        phone: null, accountInactive: false,
      });
      // The account's own number is office-only: never in the directory.
      expect(JSON.stringify(rows)).not.toContain('416-555-0101');

      // Nothing to edit when their classes change: the entry follows the account.
      await klass(TEACHER_ID, '7', 'French');
      await pool.query(`UPDATE users SET first_name = 'Rania' WHERE user_id = $1`, [TEACHER_ID]);
      expect(byName(await directory(), 'Ms. Rania Saleh').teachingAssignments).toContain('Grade 7 French');

      // A second sync skips accounts that already have an entry.
      expect((await sync({ add: [TEACHER_ID] })).data).toEqual({ added: 0, linked: 0, skipped: 1 });
      expect((await accounts()).find((a) => a.userId === TEACHER_ID).linkedStaffId).toBeTruthy();
    });

    it('links a typed-in entry with the same email, keeping its phone, hours and its own role', async () => {
      const id = await staff('Rana S.', 'Rana.Saleh@example.test', { role: 'Head of Arabic', phone: '905-555-0199', hours: '8-9 am' });
      expect((await accounts()).find((a) => a.userId === TEACHER_ID)).toMatchObject({ emailStaffId: id, linkedStaffId: null });

      expect((await sync({ link: [{ staffId: id, userId: TEACHER_ID }] })).data).toEqual({ added: 0, linked: 1, skipped: 0 });
      expect(byName(await directory(), 'Ms. Rana Saleh')).toMatchObject({
        staffId: id, userId: TEACHER_ID, staffRole: 'Head of Arabic', roleIsAuto: false, phone: '905-555-0199', phoneContactHours: '8-9 am',
      });
    });

    it('a linked entry keeps the account fields; the office sets the role, phone and hours, and can go back to automatic', async () => {
      const { data: entry } = await ok(authenticatedRequest('post', '/api/staff').send({ userId: TEACHER_ID, phone: '905-555-0100' }), 201);
      expect(entry).toMatchObject({ fullName: 'Ms. Rana Saleh', staffRole: 'Teacher', roleIsAuto: true, phone: '905-555-0100' });

      // Account fields in the body are ignored; the role becomes the office's.
      const edited = (await patch(entry.staffId, { fullName: 'Someone Else', email: 'x@example.test', staffRole: 'Arabic Lead', phone: '' })).data;
      expect(edited).toMatchObject({ fullName: 'Ms. Rana Saleh', email: 'rana.saleh@example.test', staffRole: 'Arabic Lead', roleIsAuto: false, phone: null });

      // A blank role (or the automatic one, as an older app sends back) follows the account again.
      expect((await patch(entry.staffId, { staffRole: '' })).data).toMatchObject({ staffRole: 'Teacher', roleIsAuto: true });
      await patch(entry.staffId, { staffRole: 'Teacher' });
      await homeroom(TEACHER_ID, '2');
      expect(byName(await directory(), 'Ms. Rana Saleh')).toMatchObject({ staffRole: 'Grade 2 Teacher', roleIsAuto: true });

      // One entry per account.
      const again = await ok(authenticatedRequest('post', '/api/staff').send({ userId: TEACHER_ID }), 409);
      expect(again.code).toBe('ALREADY_LINKED');
    });

    it('unlinking keeps what the entry showed, and it becomes the office’s to edit', async () => {
      await klass(TEACHER_ID, '3', 'Math');
      const { data: entry } = await ok(authenticatedRequest('post', '/api/staff').send({ userId: TEACHER_ID }), 201);
      const unlinked = (await patch(entry.staffId, { userId: null })).data;
      expect(unlinked).toMatchObject({
        userId: null, fullName: 'Ms. Rana Saleh', staffRole: 'Teacher', teachingAssignments: ['Grade 3 Math'], email: 'rana.saleh@example.test',
      });
      await klass(TEACHER_ID, '8', 'Art');
      expect(byName(await directory(), 'Ms. Rana Saleh').teachingAssignments).toEqual(['Grade 3 Math']);
      expect((await patch(entry.staffId, { fullName: 'Rana Saleh' })).data.fullName).toBe('Rana Saleh');
      await patch(entry.staffId, { staffRole: '' }, 400);
    });

    it("an archived teacher's entry leaves the parents' and teachers' directory; the office still sees it, marked", async () => {
      await sync({ add: [TEACHER_ID, CO_TEACHER_ID] });
      await pool.query(`UPDATE users SET is_archived = true WHERE user_id = $1`, [CO_TEACHER_ID]);

      const office = await directory();
      expect(byName(office, 'Omar Test')).toMatchObject({ accountInactive: true });
      expect(byName(await directory(PARENT), 'Omar Test')).toBeUndefined();
      expect(byName(await directory(TEACHER), 'Omar Test')).toBeUndefined();
      expect(byName(await directory(PARENT), 'Ms. Rana Saleh')).toBeTruthy();

      // Archived accounts aren't offered for linking.
      expect((await accounts()).some((a) => a.userId === CO_TEACHER_ID)).toBe(false);
      // Unlinking it keeps the last name it showed.
      const id = byName(office, 'Omar Test').staffId;
      expect((await patch(id, { userId: null })).data).toMatchObject({ userId: null, fullName: 'Omar Test' });
    });

    it('needs users to list accounts or sync; a teacher only reads', async () => {
      await ok(authenticatedRequest('get', '/api/staff/accounts', TEACHER), 403);
      await ok(authenticatedRequest('post', '/api/staff/sync', TEACHER).send({ add: [TEACHER_ID] }), 403);
      await sync({ add: ['not-an-id'] }, 400);
      await sync({}, 400);
    });

    it("the Users page's account shows its linked entry", async () => {
      await sync({ add: [TEACHER_ID] });
      const res = await ok(authenticatedRequest('get', `/api/admin/users/${TEACHER_ID}`));
      expect(res.data.staffProfile).toMatchObject({ fullName: 'Ms. Rana Saleh', staffRole: 'Teacher', linked: true });
    });
  });
});
