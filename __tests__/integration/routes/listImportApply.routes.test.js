// Bring in your lists, second half: the check, bringing them in, inviting the
// staff and undoing it (/api/list-import/batches/:id/…). Made-up people only;
// the AI model and the email provider are stubs.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/listImport/model', () => ({ askModel: jest.fn() }));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { bufferOf } = require('../../fixtures/listImport');
const standing = require('../../../services/schools/standing');
const { invalidateAll } = require('../../../services/access/accessStore');
const batches = require('../../../services/listImport/batches');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000';
const NOBODY = '00000000-0000-4000-8000-000000000001';
const SCHOOL = 'ALHAADIACADEMY';
const OTHER = 'PLAYGROUND';
const OTHER_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440077', email: 'other@example.test', school: OTHER };
const OWNER = 'owner@example.test';

const STAFF = ['Name,Email,Role,Job Title', 'Ms. Amina Hadley,amina@example.test,Homeroom Teacher,', 'Yusuf Sample,yusuf@example.test,Principal,Principal', 'Sara Example,sara@example.test,Teacher,'];
const STUDENTS = ['Student Name,Grade,Date of Birth,Mother Name,Mother Email,Mother Phone,Father Email,Homeroom Teacher',
  '"Test, Omar",4A,2016-05-01,Rania Test,rania@example.test,416-555-0100,,Ms. Hadley', 'Hana Test,4B,2016-06-01,Huda Test,huda@example.test,416-555-0101,sami@example.test,', 'Adam Sample,5,2015-01-01,,,,,Nobody Known'];
const CLASSES = ['Subject,Grade,Teacher', 'Math,4A,Ms. Hadley', 'Math,4B,Sara Example', 'Science,5,Yusuf Sample'];

describe('Integration: checking, bringing in and undoing lists', () => {
  let pool;
  const env = { ...process.env };
  const ENV = ['LIST_IMPORT', 'OPENAI_API_KEY', 'PLATFORM_OWNER_EMAILS', 'SELF_SERVE_DAILY_INVITES'];

  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(async () => {
    for (const name of ENV) delete process.env[name];
    process.env.LIST_IMPORT = 'on';
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    standing.refresh();
    const { rows: [year] } = await pool.query('SELECT school_year_id, school_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    await pool.query("INSERT INTO terms (school, school_id, name, start_date, end_date, is_active, school_year_id) VALUES ($1, $2, 'Term 1', '2025-09-01', '2026-01-31', TRUE, $3)", [SCHOOL, year.school_id, year.school_year_id]);
  });
  afterAll(() => { for (const name of ENV) { if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; } });

  const call = (method, url, body, who) => authenticatedRequest(method, `/api/list-import${url}`, who).send(body);
  const ok = async (sending, status = 200) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toMatchObject({ status, body: { status: 'success' } });
    return res.body.data;
  };
  const refused = async (sending, status, code) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toEqual({ status, body: { status: 'failed', code, message: expect.any(String) } });
  };
  const text = (name, lines) => [Buffer.from(lines.join('\n')), name];
  const fixtures = (...names) => names.map((name) => [bufferOf(name), name]);
  const drop = async (files, who) => ok(files.reduce((req, [content, name]) => req.attach('files', content, name), authenticatedRequest('post', '/api/list-import/batches', who)), 201);
  const lists = () => [text('staff.csv', STAFF), text('students.csv', STUDENTS), text('classes.csv', CLASSES)];
  const post = (id, what, body, who) => call('post', `/batches/${id}/${what}`, body, who);
  const check = (id) => ok(post(id, 'check'));
  /** The body to send after a check. */
  const seen = async (id, body) => ({ checkToken: (await check(id)).checkToken, ...body });
  const apply = async (id, body) => ok(post(id, 'apply', await seen(id, body)));
  /** Dropped, checked and brought in. */
  const bringIn = async (files, body) => { const batch = await drop(files); const applied = await apply(batch.batchId, body); return { id: batch.batchId, batch, applied }; };
  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  const one = async (sql, params) => (await rows(sql, params))[0];
  const count = async (table, where = 'TRUE') => (await one(`SELECT count(*)::int AS n FROM ${table} WHERE ${where}`)).n;
  const student = (name) => one('SELECT * FROM students_all WHERE name = $1 ORDER BY created_at DESC', [name]);
  const newStaff = "email ILIKE '%@example.test' AND role <> 'STUDENT'";
  const everything = async () => ({ students: await count('students'), staff: await count('users', newStaff), classes: await count('classes'), enrolled: await count('class_students'), guardians: await count('parent_students') });
  const kindTo = async (batch, i, kind) => ok(call('patch', `/batches/${batch.batchId}/sheets/${batch.sheets[i].sheetId}`, { kind }));

  describe('the check', () => {
    it('says what would come in, who would be an administrator, and which rows and values would not', async () => {
      const batch = await drop(lists());
      expect(batch.schoolYear).toEqual({ id: expect.any(String), label: '2025-2026' });
      expect(await check(batch.batchId)).toEqual({
        counts: { students: { create: 3, already: 0, problems: 0 }, staff: { create: 3, already: 0, problems: 0 }, parents: { create: 0, linked: 0, already: 0, problems: 0 }, classes: { create: 3, already: 0, problems: 0 } },
        problems: [{ sheetId: batch.sheets[1].sheetId, row: 4, field: 'homeroomTeacher', code: 'HOMEROOM_NOT_FOUND', message: expect.stringContaining('Nobody Known'), value: 'Nobody Known', rowComesIn: true, name: 'Adam Sample' }],
        problemCounts: { HOMEROOM_NOT_FOUND: 1 },
        ready: true,
        newStudents: [['Omar Test', '4'], ['Hana Test', '4'], ['Adam Sample', '5']].map(([name, grade], i) => ({ sheetId: batch.sheets[1].sheetId, row: i + 2, name, grade })), newStudentsTotal: 3,
        newStaff: [['Amina Hadley', 'amina'], ['Yusuf Sample', 'yusuf'], ['Sara Example', 'sara']].map(([name, email], i) => ({ sheetId: batch.sheets[0].sheetId, row: i + 2, name, email: `${email}@example.test` })), newStaffTotal: 3, newParents: [], newParentsTotal: 0,
        admins: [{ sheetId: batch.sheets[0].sheetId, row: 3, name: 'Yusuf Sample', email: 'yusuf@example.test' }], adminsTotal: 1,
        classPlan: [['Math A', '4', 'A', 'Amina Hadley', 'amina'], ['Math B', '4', 'B', 'Sara Example', 'sara'], ['Science', '5', null, 'Yusuf Sample', 'yusuf']]
          .map(([name, grade, section, teacher, email], i) => ({ sheetId: batch.sheets[2].sheetId, row: i + 2, name, grade, section, teacher: { name: teacher, email: `${email}@example.test` } })),
        classPlanTotal: 3,
        enrolSummary: 'New students join 1 class each in Term 1.', checkToken: expect.stringMatching(/^[0-9a-f]{64}$/), changedColumns: [],
      });
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
    });

    it('always counts all three kinds, and stops only for a missing column or a missing term', async () => {
      const batch = await drop([text('classes.csv', CLASSES)]);
      const none = { create: 0, already: 0, problems: 0 };
      expect(await check(batch.batchId)).toMatchObject({ ready: true, counts: { students: none, staff: none, classes: { create: 0, already: 0, problems: 3 } } });
      await pool.query('UPDATE terms SET is_active = FALSE');
      const checked = await check(batch.batchId);
      expect(checked).toMatchObject({ ready: false, problems: [{ code: 'NO_ACTIVE_TERM', row: null, field: null, rowComesIn: false }, {}, {}, {}] });
      await refused(post(batch.batchId, 'apply', { checkToken: checked.checkToken }), 409, 'NOT_READY');

      const people = await drop([text('staff.csv', STAFF)]);
      expect((await check(people.batchId)).ready).toBe(true); // no classes, no term needed
      await ok(call('patch', `/batches/${people.batchId}/sheets/${people.sheets[0].sheetId}`, { mapping: { 1: null } }));
      expect(await check(people.batchId)).toMatchObject({ ready: false, problems: [{ code: 'NO_MAPPING_FOR_REQUIRED', row: null, field: 'email' }] });
    });

    it('says which columns changed since the last check, and nothing at the first or when nothing did', async () => {
      const batch = await drop(lists());
      const [staff, kids] = batch.sheets;
      const change = (sheet, body) => ok(call('patch', `/batches/${batch.batchId}/sheets/${sheet.sheetId}`, body));
      const changed = async () => (await check(batch.batchId)).changedColumns.map((c) => [c.sheetId === kids.sheetId ? 'students' : 'staff', c.index, c.heading]);
      expect([await changed(), await changed()]).toEqual([[], []]);
      await change(kids, { mapping: { 5: null } });
      expect([await changed(), await changed()]).toEqual([[['students', 5, 'Mother Phone']], []]);
      await change(kids, { valueMaps: { grade: { '4A': '5' } } });
      await change(staff, { nameOrder: 'last_first' });
      expect(await changed()).toEqual([['staff', 0, 'Name'], ['students', 1, 'Grade']]);
      await change(staff, { kind: 'skip' });
      expect((await changed()).map((c) => c[2])).toEqual(['Name', 'Email', 'Role', 'Job Title']);
      await change(staff, { kind: 'staff' });
      await change(kids, { mapping: { 5: 'motherPhone' } });
      expect((await changed()).map((c) => c[2])).toEqual(['Name', 'Email', 'Role', 'Job Title', 'Mother Phone']);
      expect(JSON.stringify(await ok(call('get', `/batches/${batch.batchId}`)))).not.toMatch(/checkedColumns|checked_columns/);
      // A change at the school is none of the lists'.
      await pool.query("UPDATE terms SET is_active = FALSE");
      expect(await changed()).toEqual([]);
    });

    it('lists the first 200 who are new, and how many there are', async () => {
      const batch = await drop([text('students.csv', ['Student Name,Grade', ...Array.from({ length: 250 }, (_, i) => `Test Person${i},4`)]), text('staff.csv', ['Name,Email,Role', ...Array.from({ length: 210 }, (_, i) => `Boss Person${'abcdefghij'[i % 10]}${i},b${i}@example.test,Principal`)])]);
      const checked = await check(batch.batchId);
      expect([checked.newStudents.length, checked.newStudentsTotal, checked.newStaff.length, checked.newStaffTotal, checked.admins.length, checked.adminsTotal]).toEqual([200, 250, 200, 210, 200, 210]);
    });

    it("another child than the check said is not brought in, though the numbers are the same", async () => {
      const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      await pool.query("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Omar Test', '4', $1, $2)", [SCHOOL, year.school_year_id]);
      const batch = await drop([text('students.csv', ['Student Name,Grade', 'Omar Test,4', 'Hana Test,4'])]);
      const before = await check(batch.batchId);
      expect(before.newStudents.map((s) => s.name)).toEqual(['Hana Test']);
      await pool.query("UPDATE students SET name = 'Hana Test'");
      await refused(post(batch.batchId, 'apply', { checkToken: before.checkToken }), 409, 'CHECK_AGAIN');
      const after = await check(batch.batchId);
      expect([after.counts, after.problems, after.newStudents.map((s) => s.name)]).toEqual([before.counts, before.problems, ['Omar Test']]);
    });

    it('sends the first 200 problems, those that matter before the others, and counts them all', async () => {
      const batch = await drop([text('students.csv', ['Student Name,Grade,OEN', ...Array.from({ length: 250 }, (_, i) => `Test Person${i},4,K-${i}0`), 'Omar Ali,4,', 'Ali Omar,4,', 'Late Row,,'])]);
      const checked = await check(batch.batchId);
      expect(checked.problems).toHaveLength(200);
      expect(checked.problems.slice(0, 4).map((p) => [p.row, p.code])).toEqual([[254, 'MISSING_GRADE'], [252, 'POSSIBLE_DUPLICATE'], [253, 'POSSIBLE_DUPLICATE'], [2, 'OEN_UNUSUAL']]);
      expect(checked.problemCounts).toEqual({ MISSING_GRADE: 1, POSSIBLE_DUPLICATE: 2, OEN_UNUSUAL: 250 });
    });
  });

  describe('bringing them in', () => {
    it('makes the staff, students and classes as the product does, sends no email, and keeps a record', async () => {
      const { id, applied } = await bringIn(lists());
      expect(applied).toEqual({ counts: { students: { created: 3 }, staff: { created: 3 }, parents: { created: 0 }, classes: { created: 3 } }, invitesPending: 3 });
      expect(mockSend).not.toHaveBeenCalled();

      const staff = await rows(`SELECT first_name, last_name, email, role::text, password, honorific, staff_title, also_teaches, is_verified, is_verified_school FROM users WHERE ${newStaff} ORDER BY email`);
      const invited = { password: '!', is_verified: true, is_verified_school: true };
      expect(staff).toEqual([
        { ...invited, first_name: 'Amina', last_name: 'Hadley', email: 'amina@example.test', role: 'TEACHER', honorific: 'Ms.', staff_title: null, also_teaches: false },
        { ...invited, first_name: 'Sara', last_name: 'Example', email: 'sara@example.test', role: 'TEACHER', honorific: null, staff_title: null, also_teaches: false },
        { ...invited, first_name: 'Yusuf', last_name: 'Sample', email: 'yusuf@example.test', role: 'ADMIN', honorific: null, staff_title: 'Principal', also_teaches: true }, // the lists give him a class
      ]);
      const omar = await student('Omar Test');
      expect(omar).toMatchObject({ grade: '4', school: SCHOOL, mother_name: 'Rania Test', mother_email: 'rania@example.test', mother_number: '416-555-0100', father_email: null });
      expect(omar.homeroom_teacher_id).toBe((await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id);
      expect((await student('Adam Sample')).homeroom_teacher_id).toBe(null);
      const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      expect(omar.school_year_id).toBe(year.school_year_id);

      // 4A's class has 4A's student, not all of Grade 4.
      expect(await rows(`SELECT c.subject, c.grade::text, c.teacher_name, c.term_name, array_agg(s.name ORDER BY s.name) AS students FROM classes c LEFT JOIN class_students cs USING (class_id) LEFT JOIN students s USING (student_id) GROUP BY c.class_id ORDER BY 1`)).toEqual([
        { subject: 'Math A', grade: '4', teacher_name: 'Amina Hadley', term_name: 'Term 1', students: ['Omar Test'] },
        { subject: 'Math B', grade: '4', teacher_name: 'Sara Example', term_name: 'Term 1', students: ['Hana Test'] },
        { subject: 'Science', grade: '5', teacher_name: 'Yusuf Sample', term_name: 'Term 1', students: ['Adam Sample'] },
      ]);
      // The parents are on the student's file, as from the student form; guardian rows are made later by what needs them.
      expect(await count('parent_students')).toBe(0);
      expect(await rows('SELECT entity, count(*)::int AS n FROM import_records GROUP BY 1 ORDER BY 1')).toEqual([
        { entity: 'class', n: 3 }, { entity: 'student', n: 3 }, { entity: 'user', n: 3 },
      ]);
      const shown = await ok(call('get', `/batches/${id}`));
      expect(shown).toMatchObject({
        status: 'applied', appliedAt: expect.any(String), invitesPending: 3,
        summary: { files: ['staff.csv', 'students.csv', 'classes.csv'], rows: { students: 3, staff: 3, parents: 0, classes: 3 }, created: { students: 3, staff: 3, parents: 0, classes: 3 }, leftOut: { rows: 0, problems: [] }, makeSure: [], withoutValue: [{ code: 'HOMEROOM_NOT_FOUND', name: 'Adam Sample' }], problemCounts: { HOMEROOM_NOT_FOUND: 1 } },
      });
      expect(shown.undone).toBeUndefined();
      const { makeSure, withoutValue, ...listed } = shown.summary;
      expect((await ok(call('get', ''))).batches[0].summary).toEqual({ ...listed, leftOut: { rows: 0 } });
      expect(await rows("SELECT action, summary FROM audit_log WHERE entity_type = 'list_import'")).toEqual([{ action: 'list_import.apply', summary: 'Lists brought in: 3 students, 3 staff, 0 parents, 3 classes' }]);
    });

    it('what the check said that still matters is kept for the page of the import, 200 of each kind', async () => {
      const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      await pool.query("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Next Year', '3', $1, $2)", [SCHOOL, year.school_year_id]);
      const kids = ['Student Name,Grade,Section,OEN,Mother Phone', 'Next Year,4,,,', 'Odd Section,4,Morning Star,,', ...Array.from({ length: 210 }, (_, i) => `Test Person${i},4,,K${i},12`), ...Array.from({ length: 205 }, (_, i) => `No Grade${i},,,,`)];
      const { id, applied } = await bringIn([text('students.csv', kids)]);
      expect(applied.counts.students.created).toBe(212);
      const { summary } = await ok(call('get', `/batches/${id}`));
      expect(summary.problemCounts).toEqual({ MISSING_GRADE: 205, SAME_NAME_OTHER_GRADE: 1, SECTION_NOT_READ: 1, OEN_UNUSUAL: 210, BAD_PHONE: 210 });
      expect([summary.leftOut.rows, summary.leftOut.problems.length, summary.makeSure.length, summary.withoutValue.length]).toEqual([205, 200, 200, 200]);
      expect([summary.leftOut.problems, summary.withoutValue].map((list) => [...new Set(list.map((p) => p.code))])).toEqual([['MISSING_GRADE'], ['BAD_PHONE']]);
      expect(summary.makeSure.slice(0, 3).map((p) => [p.code, p.name, p.rowComesIn])).toEqual([['SAME_NAME_OTHER_GRADE', 'Next Year', true], ['SECTION_NOT_READ', 'Odd Section', true], ['OEN_UNUSUAL', 'Test Person0', true]]);
    });

    it('new students join the classes their grade has already, once', async () => {
      await bringIn([text('staff.csv', STAFF), text('classes.csv', ['Subject,Grade,Teacher', 'Art,4,Ms. Hadley'])]);
      await bringIn([text('students.csv', STUDENTS), text('more.csv', ['Subject,Grade,Teacher', 'Music,4,Ms. Hadley'])]);
      expect(await rows('SELECT c.subject, count(*)::int AS n FROM classes c JOIN class_students USING (class_id) GROUP BY 1 ORDER BY 1')).toEqual([{ subject: 'Art', n: 2 }, { subject: 'Music', n: 2 }]);
    });

    it('the same files again make nothing', async () => {
      await bringIn(lists());
      const before = await everything();
      const again = await drop(lists());
      expect((await check(again.batchId)).counts).toEqual({ students: { create: 0, already: 3, problems: 0 }, staff: { create: 0, already: 3, problems: 0 }, parents: { create: 0, linked: 0, already: 0, problems: 0 }, classes: { create: 0, already: 3, problems: 0 } });
      expect((await apply(again.batchId)).counts).toEqual({ students: { created: 0 }, staff: { created: 0 }, parents: { created: 0 }, classes: { created: 0 } });
      expect(await everything()).toEqual(before);
    });

    it('pressed twice at once, or with the same lists in two batches, makes one set', async () => {
      const [a, b] = [await drop(lists()), await drop(lists())];
      const [forA, forB] = [await seen(a.batchId), await seen(b.batchId)];
      const answers = await Promise.all([post(a.batchId, 'apply', forA), post(a.batchId, 'apply', forA), post(b.batchId, 'apply', forB)]);
      // One of the three gets there first. The same button again is no draft any more, and the other batch has to be looked at again.
      expect(answers.filter((r) => r.status === 200)).toHaveLength(1);
      expect(answers.filter((r) => r.status === 409).map((r) => r.body.code).every((code) => ['NOT_A_DRAFT', 'CHECK_AGAIN'].includes(code))).toBe(true);
      expect(await everything()).toMatchObject({ students: 3, staff: 3, classes: 3 });
      const late = answers[2].status === 200 ? a : b;
      expect((await apply(late.batchId)).counts).toEqual({ students: { created: 0 }, staff: { created: 0 }, parents: { created: 0 }, classes: { created: 0 } });
      expect(await everything()).toMatchObject({ students: 3, staff: 3, classes: 3 });
      await refused(post(a.batchId, 'check'), 409, 'NOT_A_DRAFT');
    });

    it('only what was checked: no token, an older one, or a change since, writes nothing', async () => {
      const batch = await drop(lists());
      for (const body of [undefined, {}, { checkToken: null }, { checkToken: 'x' }, { checkToken: ['x'] }]) await refused(post(batch.batchId, 'apply', body), 409, 'CHECK_AGAIN');
      const first = await seen(batch.batchId);
      expect(await seen(batch.batchId)).toEqual(first); // nothing has changed: the same check
      for (const body of [undefined, { checkToken: null }]) await refused(post(batch.batchId, 'apply', body), 409, 'CHECK_AGAIN');

      const url = `/batches/${batch.batchId}/sheets/${batch.sheets[1].sheetId}`;
      for (const change of [{ nameOrder: 'last_first' }, { mapping: { 5: null } }, { valueMaps: { grade: { '4A': '5' } } }, { headerRow: 0 }, { kind: 'skip' }]) {
        const before = await seen(batch.batchId);
        await ok(call('patch', url, change));
        await refused(post(batch.batchId, 'apply', before), 409, 'CHECK_AGAIN');
        // Another check since doesn't make the one this admin saw good again.
        expect((await seen(batch.batchId)).checkToken).not.toBe(before.checkToken);
        await refused(post(batch.batchId, 'apply', before), 409, 'CHECK_AGAIN');
      }
      // Changed behind the note's back, as by a check that was still running.
      await kindTo(batch, 1, 'students');
      const last = await seen(batch.batchId);
      await pool.query("UPDATE import_sheets SET mapping = mapping - '4' WHERE sheet_id = $1", [batch.sheets[1].sheetId]);
      await refused(post(batch.batchId, 'apply', last), 409, 'CHECK_AGAIN');
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
      expect((await ok(call('get', `/batches/${batch.batchId}`))).status).toBe('draft');
    });

    it('or a school that has changed since: another term, a student who came meanwhile, a class', async () => {
      const year = await one('SELECT school_year_id, school_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      const batch = await drop(lists());
      const changes = [
        ["INSERT INTO students (name, grade, school, school_year_id) VALUES ('Hana Test', '4', $1, $2)", [SCHOOL, year.school_year_id]],
        ["INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, term_id, school_year_id) SELECT $1, '5', 'Art', $3, 'Test Teacher', term_id, $2 FROM terms WHERE is_active", [SCHOOL, year.school_year_id, ADMIN_ID]],
        ["WITH off AS (UPDATE terms SET is_active = FALSE) INSERT INTO terms (school, school_id, name, start_date, end_date, is_active, school_year_id) VALUES ($1, $3, 'Term 2', '2026-02-01', '2026-06-30', TRUE, $2)", [SCHOOL, year.school_year_id, year.school_id]],
      ];
      for (const [sql, params] of changes) {
        const before = await seen(batch.batchId);
        await pool.query(sql, params);
        await refused(post(batch.batchId, 'apply', before), 409, 'CHECK_AGAIN');
      }
      expect(await count('import_records')).toBe(0);
    });

    it('all of it or none of it', async () => {
      const batch = await drop(lists());
      const body = await seen(batch.batchId);
      await pool.query("CREATE FUNCTION no_science() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.subject = 'Science' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$; CREATE TRIGGER no_science BEFORE INSERT ON classes FOR EACH ROW EXECUTE FUNCTION no_science()");
      try { await refused(post(batch.batchId, 'apply', body), 500, 'SERVER_ERROR'); } finally { await pool.query('DROP TRIGGER no_science ON classes; DROP FUNCTION no_science()'); }
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
      expect(await count('import_records')).toBe(0);
      expect((await ok(post(batch.batchId, 'apply', body))).counts.students.created).toBe(3); // and it can be tried again
    });

    it("goes into the batch's own school year, whatever year is selected", async () => {
      const batch = await drop([text('students.csv', STUDENTS)]);
      const body = await seen(batch.batchId);
      const school = await one('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]);
      const later = await one("INSERT INTO school_years (school, school_id, label, start_date, end_date) VALUES ($1, $2, '2026-2027', '2026-09-01', '2027-06-30') RETURNING school_year_id", [SCHOOL, school.school_id]);
      await ok(post(batch.batchId, 'apply', body).set('X-School-Year', later.school_year_id));
      expect((await student('Hana Test')).school_year_id).toBe(batch.schoolYear.id);
    });
  });

  describe('who gets an account', () => {
    it('no address held elsewhere, none of the owner, no unread role, and an administrator only by title or by choice', async () => {
      process.env.PLATFORM_OWNER_EMAILS = OWNER;
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT DO NOTHING");
      const add = (email, school) => pool.query("INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school) VALUES ($1, 'Test Person', '!', 'Test', 'Person', $2, 'TEACHER', true, true)", [email, school]);
      await add('Away@Example.test', OTHER);
      await add('Here@Example.test', SCHOOL);
      const batch = await drop([text('staff.csv', ['Name,Email,Role', 'Test Away,away@example.test,Teacher', 'Test Person,here@example.test,Teacher', `Test Owner,${OWNER.toUpperCase()},Teacher`, 'Test Office,office@example.test,Office Secretary', 'Test Head,head@example.test,Director'])]);
      const checked = await check(batch.batchId);
      expect(checked.problems.map((p) => [p.row, p.code, p.rowComesIn])).toEqual([[2, 'EMAIL_OTHER_SCHOOL', false], [4, 'EMAIL_NOT_ALLOWED', false], [5, 'ROLE_NOT_READ', false]]);
      expect(checked.counts.staff).toEqual({ create: 1, already: 1, problems: 3 });
      expect(checked.admins.map((a) => a.name)).toEqual(['Test Head']);

      await ok(call('patch', `/batches/${batch.batchId}/sheets/${batch.sheets[0].sheetId}`, { valueMaps: { role: { 'Office Secretary': 'TEACHER' } } }));
      expect((await apply(batch.batchId)).counts.staff.created).toBe(2);
      expect(await rows(`SELECT LOWER(email) AS email, school::text, role::text FROM users WHERE ${newStaff} AND first_name = 'Test' ORDER BY 1`)).toEqual([
        { email: 'away@example.test', school: OTHER, role: 'TEACHER' }, { email: 'head@example.test', school: SCHOOL, role: 'ADMIN' }, { email: 'here@example.test', school: SCHOOL, role: 'TEACHER' }, { email: 'office@example.test', school: SCHOOL, role: 'TEACHER' },
      ]);
    });

    it('an administrator who is here and does not teach is who is meant by the name, and the class waits', async () => {
      const add = (email, first, role) => pool.query("INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school) VALUES ($1, 'Test Person', '!', $2, 'Khan', $3, $4, true, true)", [email, first, SCHOOL, role]);
      await add('noor@example.test', 'Noor', 'ADMIN');
      const read = async (taughtBy) => { const batch = await drop([text('classes.csv', ['Subject,Grade,Teacher', `Math,4,${taughtBy}`])]); const { counts, problems } = await check(batch.batchId); await ok(call('delete', `/batches/${batch.batchId}`)); return [counts.classes.create, problems.map((p) => p.code)]; };
      expect(await read('Ms. Khan')).toEqual([0, ['TEACHER_DOES_NOT_TEACH']]);
      await add('omar@example.test', 'Omar', 'TEACHER');
      expect(await read('Ms. Khan')).toEqual([0, ['TEACHER_NOT_FOUND']]);
      expect(await read('Omar Khan')).toEqual([1, []]);
      expect(await read('omar@example.test')).toEqual([1, []]);
      await pool.query("UPDATE users SET is_archived = TRUE WHERE email = 'omar@example.test'");
      expect(await read('Omar Khan')).toEqual([0, ['TEACHER_NOT_FOUND']]);
      await pool.query("UPDATE users SET is_archived = FALSE, is_verified_school = NULL WHERE email = 'omar@example.test'");
      expect(await read('Omar Khan')).toEqual([0, ['TEACHER_NOT_FOUND']]);
      await pool.query("UPDATE users SET is_verified_school = TRUE WHERE email = 'omar@example.test'");
      expect(await read('Omar Khan')).toEqual([1, []]);
    });

    it("an email on somebody else's account is said, and their classes are not handed to that person", async () => {
      await pool.query("INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school) VALUES ('khan@example.test', 'Test Person', '!', 'Omar', 'Khan', $1, 'TEACHER', true, true)", [SCHOOL]);
      const batch = await drop([text('staff.csv', ['Name,Email,Role', 'Sara Khan,khan@example.test,Teacher']), text('classes.csv', ['Subject,Grade,Teacher', 'Math,4,Ms. Khan', 'Art,4,Omar Khan'])]);
      const checked = await check(batch.batchId);
      expect(checked.problems.map((p) => [p.code, p.rowComesIn])).toEqual([['EMAIL_HELD_BY_OTHER', false], ['TEACHER_NOT_FOUND', false]]);
      expect(checked.counts).toMatchObject({ staff: { create: 0, already: 0, problems: 1 }, parents: { create: 0, linked: 0, already: 0, problems: 0 }, classes: { create: 1, problems: 1 } });
    });

    it('an address taken between the check and the press stops the whole import', async () => {
      const batch = await drop(lists());
      const before = await seen(batch.batchId);
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT DO NOTHING");
      await pool.query("INSERT INTO users (email, username, password, first_name, last_name, school, role) VALUES ('AMINA@example.test', 'x', '!', 'x', 'x', 'PLAYGROUND', 'TEACHER')");
      // Planned again under the lock: her row would be left out now, with the classes she would have led. The admin sees that first.
      await refused(post(batch.batchId, 'apply', before), 409, 'CHECK_AGAIN');
      expect(await count('users', newStaff)).toBe(1);
      const applied = await apply(batch.batchId);
      expect(applied.counts).toMatchObject({ staff: { created: 2 }, parents: { created: 0 }, classes: { created: 2 } });
      expect((await ok(call('get', `/batches/${batch.batchId}`))).summary.leftOut).toMatchObject({ rows: 2, problems: expect.arrayContaining([expect.objectContaining({ code: 'EMAIL_OTHER_SCHOOL' }), expect.objectContaining({ code: 'TEACHER_NOT_FOUND' })]) });
    });

    it('someone here as a parent, or archived, or waiting, is said and left out', async () => {
      const add = (email, more) => pool.query(`INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, is_archived) VALUES ($1, 'Test Person', '!', 'Test', 'Person', $2, $3, true, $4, $5)`, [email, SCHOOL, ...more]);
      await add('parent@example.test', ['PARENT', true, false]);
      await add('gone@example.test', ['TEACHER', true, true]);
      await add('waiting@example.test', ['TEACHER', null, false]);
      const batch = await drop([text('staff.csv', ['Name,Email,Role', 'Test Parent,parent@example.test,Teacher', 'Test Gone,gone@example.test,Teacher', 'Test Waiting,waiting@example.test,Teacher', 'Test New,new@example.test,Teacher'])]);
      const checked = await check(batch.batchId);
      expect(checked.problems.map((p) => [p.row, p.code, p.rowComesIn])).toEqual([[2, 'ALREADY_AS_OTHER_ROLE', false], [3, 'ALREADY_AS_OTHER_ROLE', false], [4, 'ALREADY_AS_OTHER_ROLE', false]]);
      expect(checked.counts.staff).toEqual({ create: 1, already: 0, problems: 3 });
    });

    it('a class with no teacher we can find is not made', async () => {
      const batch = await drop([text('classes.csv', ['Subject,Grade,Teacher', 'Math,4,Ms. Unknown', 'Art,4,'])]);
      expect((await check(batch.batchId)).problems.map((p) => p.code)).toEqual(['TEACHER_NOT_FOUND', 'MISSING_TEACHER']);
      await apply(batch.batchId);
      expect(await count('classes')).toBe(0);
    });
  });

  describe('students who are here already', () => {
    const here = async (fields = {}) => {
      const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      const f = { name: 'OMAR  test', grade: '4', mother_name: 'Kept Name', mother_email: '', ...fields };
      return one(`INSERT INTO students (school, school_year_id, ${Object.keys(f).join(', ')}) VALUES ($1, $2, ${Object.keys(f).map((_, i) => `$${i + 3}`).join(', ')}) RETURNING *`, [SCHOOL, year.school_year_id, ...Object.values(f)]);
    };

    /** A student as they are: their row, and the classes they are in. */
    const asTheyAre = async (child) => ({ row: await one('SELECT * FROM students_all WHERE student_id = $1', [child.student_id]), classes: (await rows('SELECT class_id FROM class_students WHERE student_id = $1 ORDER BY class_id', [child.student_id])).map((r) => r.class_id) });
    const untouched = async (...students) => { for (const child of students) expect(await asTheyAre(child)).toEqual({ row: child, classes: [] }); };

    it('are said to be, and are never written on, whatever is sent', async () => {
      const before = await here();
      const batch = await drop([text('students.csv', STUDENTS)]);
      const checked = await check(batch.batchId);
      expect(checked.counts.students).toEqual({ create: 2, already: 1, problems: 0 });
      expect(checked.problems.filter((p) => p.row === 2)).toEqual([]); // a certain match has nothing to say
      expect(checked).not.toHaveProperty('fills');
      const applied = await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken, fillBlanks: true }));
      expect(applied).toEqual({ counts: { students: { created: 2 }, staff: { created: 0 }, parents: { created: 0 }, classes: { created: 0 } }, invitesPending: 0 });
      await untouched(before);
      expect(await rows('SELECT entity_id FROM import_records WHERE entity_id = $1', [before.student_id])).toEqual([]);
      await ok(post(batch.batchId, 'undo'));
      await untouched(before);
    });

    it('a new class takes the students of its grade who are here, which is said first, and never an archived one', async () => {
      await bringIn([text('staff.csv', STAFF)]);
      const [kept, gone, other] = [await here({ name: 'Kept Test' }), await here({ name: 'Gone Test', is_archived: true }), await here({ name: 'Other Test', grade: '5' })];
      const teacher = (await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id;
      const { class_id: art } = await one("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, term_id, term_name, school_year_id) SELECT $1, '4', 'Art', $2, 'Amina Hadley', term_id, name, school_year_id FROM terms WHERE is_active RETURNING class_id", [SCHOOL, teacher]);
      const batch = await drop([text('students.csv', ['Student Name,Grade', 'New Test,4', 'Kept Test,4', 'Gone Test,4']), text('classes.csv', ['Subject,Grade,Teacher', 'Math,4,Ms. Hadley'])]);
      const checked = await check(batch.batchId);
      expect(checked.enrolSummary).toBe('New students join 2 classes each in Term 1. The new class “Math” will also take 1 Grade 4 student who is here already.');
      expect(checked.problems.map((p) => [p.row, p.code])).toEqual([[4, 'POSSIBLE_DUPLICATE']]); // the archived one's name
      await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
      const math = (await one("SELECT class_id FROM classes WHERE subject = 'Math'")).class_id;
      expect(await asTheyAre(kept)).toEqual({ row: kept, classes: [math] }); // not Art, which was here before
      await untouched(gone, other);
      expect((await rows('SELECT s.name FROM class_students JOIN students s USING (student_id) WHERE class_id = $1 ORDER BY 1', [art])).map((r) => r.name)).toEqual(['Gone Test', 'New Test']); // the new ones
      await ok(post(batch.batchId, 'undo'));
      await untouched(kept, gone, other);
    });

    it("another child with the same name and grade is another child, and nothing of theirs lands on the first", async () => {
      const first = await here({ name: 'Child Test', oen: '111111111', date_of_birth: '2016-01-01', mother_name: null });
      const batch = await drop([text('students.csv', ['Student Name,Grade,OEN,Date of Birth,Mother Name,Mother Email,Medical Notes', 'Child Test,4,222222222,2016-09-09,Other Mother,other@example.test,Peanuts'])]);
      const checked = await check(batch.batchId);
      expect(checked).toMatchObject({ counts: { students: { create: 1, already: 0, problems: 0 } }, problems: [{ row: 2, code: 'POSSIBLE_DUPLICATE', field: 'name', value: 'Child Test', rowComesIn: true }] });
      await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
      await untouched(first);
      expect(await rows("SELECT oen, mother_email, medical_notes FROM students WHERE name = 'Child Test' ORDER BY oen")).toEqual([
        { oen: '111111111', mother_email: '', medical_notes: null }, { oen: '222222222', mother_email: 'other@example.test', medical_notes: 'Peanuts' },
      ]);
      expect(await count('parent_students')).toBe(0);
    });

    it('who is not certainly them is said; an OEN held by anybody, archived or odd-looking, goes to nobody else', async () => {
      const [ali, amina, gone, odd] = [await here({ name: 'Ali Omar' }), await here({ name: 'Amina Twin', oen: '111111111', date_of_birth: '2016-01-01' }), await here({ name: 'Gone Test', oen: '333333333', is_archived: true }), await here({ name: 'Odd Test', oen: 'S-1001' })];
      const batch = await drop([text('students.csv', ['Student Name,Grade,OEN,Date of Birth,Medical Notes', '"Ali، Omar",4,,,Epilepsy', 'Sara Twin,4,111 111 111,2016-01-01,Asthma', 'Twin Amina,4,111111111,,Bees', 'New One,4,333-333-333,,', 'New Two,4,s1001,,', 'New Three,4,K-77,,', 'New Four,4,k77,,', 'New Five,4,K-78,,'])]);
      const checked = await check(batch.batchId);
      expect(checked.counts.students).toEqual({ create: 7, already: 1, problems: 0 });
      expect(checked.problems.map((p) => [p.row, p.code, p.rowComesIn])).toEqual([
        [4, 'ALREADY_HERE_UNSURE', false], [2, 'POSSIBLE_DUPLICATE', true], [3, 'OEN_OF_ANOTHER', true], [5, 'OEN_OF_ANOTHER', true], [6, 'OEN_OF_ANOTHER', true], [7, 'OEN_SHARED', true], [8, 'OEN_SHARED', true], [9, 'OEN_UNUSUAL', true],
      ]);
      await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
      await untouched(ali, amina, gone, odd);
      expect(await rows("SELECT name, oen, medical_notes FROM students WHERE name LIKE 'New%' OR name IN ('Omar Ali', 'Sara Twin') ORDER BY name")).toEqual([
        { name: 'New Five', oen: 'K-78', medical_notes: null }, ...['New Four', 'New One', 'New Three', 'New Two'].map((name) => ({ name, oen: null, medical_notes: null })), { name: 'Omar Ali', oen: null, medical_notes: 'Epilepsy' }, { name: 'Sara Twin', oen: null, medical_notes: 'Asthma' },
      ]);
    });

    it("a new student's own address is not one another student or a parent has", async () => {
      await here({ name: 'Hana Test', student_email: 'hana@example.test' });
      const batch = await drop([text('students.csv', ['Student Name,Grade,Student Email,Mother Email', 'Omar Test,4,hana@example.test,', 'Zayd Test,4,m@example.test,m@example.test', 'Sara Test,4,sara@example.test,'])]);
      const checked = await check(batch.batchId);
      expect(checked.problems.map((p) => [p.row, p.code, p.field, p.rowComesIn])).toEqual([[2, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true], [3, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true]]);
      await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
      expect(await rows("SELECT name, student_email FROM students WHERE name IN ('Omar Test', 'Zayd Test', 'Sara Test') ORDER BY name")).toEqual([{ name: 'Omar Test', student_email: null }, { name: 'Sara Test', student_email: 'sara@example.test' }, { name: 'Zayd Test', student_email: null }]);
    });

    it('bringing them in waits for nobody who is entering attendance for a student who is here', async () => {
      const child = await here();
      const batch = await drop([text('students.csv', STUDENTS)]);
      const body = await seen(batch.batchId);
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query("INSERT INTO general_attendance (student_id, school, attendance_date, status) VALUES ($1, $2, '2025-10-01', 'PRESENT')", [child.student_id, SCHOOL]);
        const applied = await Promise.race([ok(post(batch.batchId, 'apply', body)), new Promise((resolve) => { setTimeout(resolve, 5000, 'waited'); })]);
        expect(applied.counts?.students).toEqual({ created: 2 });
      } finally { await other.query('ROLLBACK'); other.release(); }
    });
  });

  it('a class that carries only the name of its term is one of this term, and not last year\'s of the same name', async () => {
    await bringIn([text('staff.csv', STAFF)]);
    const teacher = (await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id;
    const year = await one('SELECT school_year_id, school_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    const last = await one("INSERT INTO school_years (school, school_id, label, start_date, end_date) VALUES ($1, $2, '2024-2025', '2024-09-01', '2025-06-30') RETURNING school_year_id", [SCHOOL, year.school_id]);
    for (const [subject, of] of [['Art', year], ['Music', last]]) {
      await pool.query("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, term_name, school_year_id) VALUES ($1, '5', $2, $3, 'Amina Hadley', 'Term 1', $4)", [SCHOOL, subject, teacher, of.school_year_id]);
    }
    const batch = await drop([text('students.csv', STUDENTS), text('classes.csv', ['Subject,Grade,Teacher', 'Art,5,Ms. Hadley'])]);
    expect(await check(batch.batchId)).toMatchObject({ counts: { classes: { create: 0, already: 1 } }, enrolSummary: 'New students join up to 1 class each in Term 1; 2 of 3 have none to join yet.' });
    await apply(batch.batchId);
    expect(await rows('SELECT c.subject, s.name FROM classes c JOIN class_students USING (class_id) JOIN students s USING (student_id)')).toEqual([{ subject: 'Art', name: 'Adam Sample' }]);
  });

  it('a class of this term is not made twice, and an archived one counts for nothing', async () => {
    await bringIn([text('staff.csv', STAFF)]);
    const id = async (email) => (await one('SELECT user_id FROM users WHERE email = $1', [email])).user_id;
    const add = async (subject, teacher, archived) => pool.query("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, term_id, term_name, school_year_id, archived_at) SELECT $1, '4', $2, $3, 'x', term_id, name, school_year_id, $4 FROM terms WHERE is_active", [SCHOOL, subject, await id(teacher), archived ? new Date() : null]);
    await add('4A Math', 'amina@example.test');
    await add('Art', 'sara@example.test');
    await add('Gym', 'amina@example.test', true);
    const batch = await drop([text('students.csv', ['Student Name,Grade', 'New Test,4A']), text('classes.csv', ['Subject,Grade,Teacher', 'Math,4A,Ms. Hadley', 'Art,4,Ms. Hadley', 'Gym,4,Ms. Hadley'])]);
    const checked = await check(batch.batchId);
    expect([checked.counts.classes, checked.problems.map((p) => [p.row, p.code]), checked.classPlan.map((c) => c.name)]).toEqual([{ create: 1, already: 1, problems: 1 }, [[3, 'CLASS_EXISTS_OTHER_TEACHER']], ['Gym']]);
    await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
    expect(await rows("SELECT c.subject, c.archived_at IS NOT NULL AS archived, count(cs.student_id)::int AS n FROM classes c LEFT JOIN class_students cs USING (class_id) GROUP BY c.class_id ORDER BY 1, 2")).toEqual([
      { subject: '4A Math', archived: false, n: 1 }, { subject: 'Art', archived: false, n: 1 }, { subject: 'Gym', archived: false, n: 1 }, { subject: 'Gym', archived: true, n: 0 },
    ]);
  });

  it('a class that would go to somebody else since the check has to be looked at again', async () => {
    await bringIn([text('staff.csv', STAFF)]);
    const batch = await drop([text('classes.csv', ['Subject,Grade,Teacher', 'Math,4,sara@example.test'])]);
    const before = await seen(batch.batchId);
    await pool.query("UPDATE users SET last_name = 'Renamed' WHERE email = 'sara@example.test'");
    await refused(post(batch.batchId, 'apply', before), 409, 'CHECK_AGAIN');
    expect((await apply(batch.batchId)).counts.classes.created).toBe(1);
  });

  it('with no current term, a new student and a class whose teacher is there are checked, and wait for a term', async () => {
    const batch = await drop(lists());
    await pool.query('UPDATE terms SET is_active = FALSE');
    const checked = await check(batch.batchId);
    expect(checked).toMatchObject({ ready: false, counts: { students: { create: 3 }, classes: { create: 3 } }, problems: [{ code: 'NO_ACTIVE_TERM' }, { code: 'HOMEROOM_NOT_FOUND' }] });
    await refused(post(batch.batchId, 'apply', { checkToken: checked.checkToken }), 409, 'NOT_READY');
  });

  it('text cut short in the middle of an emoji is kept', async () => {
    const long = `x${'😀'.repeat(1200)}`;
    const batch = await drop([text(`${'😀'.repeat(90)}.csv`, ['Student Name,Grade,Mother Name,Medical Notes', `${long},4,y${long},${long}`, `${long},Owls,,`])]);
    expect((await apply(batch.batchId)).counts.students.created).toBe(1);
    expect((await ok(call('get', `/batches/${batch.batchId}`))).summary.leftOut).toMatchObject({ rows: 1, problems: [{ code: 'GRADE_NOT_READ' }] });
  });

  describe('a section in a column of its own', () => {
    it("puts every child in their own section's classes and no others, and is not kept on the student", async () => {
      await bringIn([text('staff.csv', STAFF)]);
      const batch = await drop([...fixtures('students-sections.csv'), text('classes.csv', ['Subject,Grade,Section,Teacher', ...['4', '5'].flatMap((g) => ['A', 'B'].map((x) => `Math,${g},${x},Ms. Hadley`)), 'Gym,4,,Ms. Hadley'])]);
      expect(batch.sheets[0].columns.map((c) => c.mappedTo)).toEqual(['name', 'grade', 'section', 'dateOfBirth', 'motherName', 'motherPhone', 'motherEmail']);
      const checked = await check(batch.batchId);
      expect(checked.problems).toEqual([]);
      expect(checked.enrolSummary).toBe('New students join up to 2 classes each in Term 1; 6 of 16 have none to join yet. 1 student has no section in your list, so they were not put in sectioned classes.');
      await ok(post(batch.batchId, 'apply', { checkToken: checked.checkToken }));
      expect(await rows('SELECT c.subject, c.grade::text, array_agg(s.name ORDER BY s.name) AS students FROM classes c JOIN class_students USING (class_id) JOIN students s USING (student_id) GROUP BY c.class_id ORDER BY 2, 1')).toEqual([
        { subject: 'Gym', grade: '4', students: ['Amina Testwell', 'Hana Dummerly', 'Omar Mockett', 'Sara Fixton', 'Yusuf Samplero', 'Zayd Placeholt'] },
        { subject: 'Math A', grade: '4', students: ['Amina Testwell', 'Sara Fixton'] }, { subject: 'Math B', grade: '4', students: ['Hana Dummerly', 'Omar Mockett', 'Yusuf Samplero'] },
        { subject: 'Math A', grade: '5', students: ['Dina Exampler', 'Musa Trialson'] }, { subject: 'Math B', grade: '5', students: ['Layla Sampleton', 'Noor Testling'] },
      ]);
      expect(JSON.stringify(await student('Hana Dummerly'))).not.toMatch(/section/i);
      expect((await ok(post(batch.batchId, 'undo'))).removed).toEqual({ students: 16, staff: 0, parents: 0, classes: 5 });
    });

    it('classes brought in after the students take nobody they cannot place, and the student list again places them', async () => {
      await bringIn([text('staff.csv', STAFF)]);
      await bringIn(fixtures('students-sections.csv'));
      const classes = text('classes.csv', ['Subject,Grade,Section,Teacher', 'Math,4,A,Ms. Hadley', 'Math,4,B,Ms. Hadley']);
      const alone = await drop([classes]);
      expect((await check(alone.batchId)).enrolSummary).toBe('6 students who are here already have no section in your lists, so they were not put in the new sectioned classes.');
      const { applied } = await bringIn([classes, ...fixtures('students-sections.csv')]);
      expect(applied.counts).toEqual({ students: { created: 0 }, staff: { created: 0 }, parents: { created: 0 }, classes: { created: 2 } });
      expect(await rows('SELECT c.subject, count(*)::int AS n FROM classes c JOIN class_students USING (class_id) GROUP BY 1 ORDER BY 1')).toEqual([{ subject: 'Math A', n: 2 }, { subject: 'Math B', n: 3 }]);
    });
  });

  describe('which classes new students join', () => {
    it("those of this term and their own section, and the check says how many", async () => {
      await bringIn([text('staff.csv', STAFF)]);
      const teacher = (await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id;
      const year = await one('SELECT school_year_id, school_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      const past = await one("INSERT INTO terms (school, school_id, name, start_date, end_date, is_active, school_year_id) VALUES ($1, $2, 'Term 0', '2025-08-01', '2025-08-31', FALSE, $3) RETURNING term_id", [SCHOOL, year.school_id, year.school_year_id]);
      const now = await one('SELECT term_id FROM terms WHERE is_active');
      for (const [subject, term] of [['Math 4A', now], ['Math 4B', now], ['Art', now], ['Summer Art', past]]) {
        await pool.query("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, term_id, school_year_id) VALUES ($1, '4', $2, $3, 'Amina Hadley', $4, $5)", [SCHOOL, subject, teacher, term.term_id, year.school_year_id]);
      }
      const batch = await drop([text('students.csv', STUDENTS)]);
      expect((await check(batch.batchId)).enrolSummary).toBe('New students join up to 2 classes each in Term 1; 1 of 3 has none to join yet.');
      await apply(batch.batchId);
      expect(await rows('SELECT c.subject, array_agg(s.name ORDER BY s.name) AS students FROM classes c JOIN class_students USING (class_id) JOIN students s USING (student_id) GROUP BY 1 ORDER BY 1')).toEqual([
        { subject: 'Art', students: ['Hana Test', 'Omar Test'] }, { subject: 'Math 4A', students: ['Omar Test'] }, { subject: 'Math 4B', students: ['Hana Test'] },
      ]);
    });
  });

  it('100,000 places in classes come in at once, and not one more: not at the check, and not when the school got another class since', async () => {
    const kids = (name, from) => text(name, ['Student Name,Grade', ...Array.from({ length: 1000 }, (_, i) => `Test Person${from + i},4`)]);
    const lessons = (name, from, n) => text(name, ['Subject,Grade,Teacher', ...Array.from({ length: n }, (_, i) => `Thing ${from + i} here,4,Ms. Hadley`)]);
    const batch = await drop([text('staff.csv', STAFF), kids('a.csv', 0), kids('b.csv', 1000), lessons('classes.csv', 0, 50), lessons('more.csv', 50, 1)]);
    const nothing = { students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 };
    const over = await check(batch.batchId);
    expect(over).toMatchObject({ ready: false, problems: [{ code: 'TOO_MANY_PLACES', sheetId: batch.sheets[3].sheetId, row: null, field: null, value: '102000', rowComesIn: false }] });
    await refused(post(batch.batchId, 'apply', { checkToken: over.checkToken }), 409, 'NOT_READY');

    await kindTo(batch, 4, 'skip');
    const { ready, checkToken } = await check(batch.batchId);
    expect(ready).toBe(true);
    const year = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    const late = await one("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, school_year_id, term_id, term_name) SELECT $1, '4', 'Late', $2, 'Test Admin', $3, term_id, name FROM terms WHERE is_active RETURNING class_id", [SCHOOL, ADMIN_ID, year.school_year_id]);
    const res = await post(batch.batchId, 'apply', { checkToken });
    expect([res.status, res.body.code, res.body.message]).toEqual([409, 'NOT_READY', 'These lists would put students into classes 102,000 times. Bring them in as smaller lists, or give classes their sections.']);
    expect(await everything()).toEqual({ ...nothing, classes: 1 });

    await pool.query('DELETE FROM classes WHERE class_id = $1', [late.class_id]);
    await ok(post(batch.batchId, 'apply', { checkToken }));
    expect(await count('class_students')).toBe(100_000);
  }, 60_000);

  describe('inviting the staff', () => {
    it('emails each once, however often it is pressed', async () => {
      const { id } = await bringIn(lists());
      const both = await Promise.all([post(id, 'invites'), post(id, 'invites')]);
      expect(both.map((r) => r.body.code ?? r.body.data).sort((x) => (typeof x === 'string' ? 1 : -1))).toEqual([{ sent: 3, refused: 0, left: 0, full: false }, 'BUSY_WITH_BATCH']);
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 0, left: 0, full: false });
      expect(mockSend.mock.calls.map(([m]) => m.to).sort()).toEqual(['amina@example.test', 'sara@example.test', 'yusuf@example.test']);
      expect(await count('password_reset_tokens')).toBe(3);
      expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(0);
    });

    describe('for a school on trial, which makes and invites so many a day', () => {
      const used = async () => (await one("SELECT COALESCE(sum(invites), 0)::int AS n FROM school_email_daily WHERE day = (NOW() AT TIME ZONE 'America/Toronto')::date")).n;
      const yesterday = async () => { await pool.query('UPDATE school_email_daily SET day = day - 1'); await pool.query("UPDATE import_batches SET applied_at = applied_at - INTERVAL '1 day'"); };
      beforeEach(async () => {
        process.env.SELF_SERVE_DAILY_INVITES = '3';
        await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + INTERVAL '10 days' WHERE school_code = $1", [SCHOOL]);
        standing.refresh();
      });

      it('more staff than today has room for hold the import up, and it says how many can come', async () => {
        process.env.SELF_SERVE_DAILY_INVITES = '2';
        const batch = await drop(lists());
        const checked = await check(batch.batchId);
        expect(checked).toMatchObject({ ready: false, newStaffTotal: 3, problems: [{ code: 'STAFF_LIMIT', sheetId: batch.sheets[0].sheetId, row: null, value: '2', rowComesIn: false }, {}] });
        await refused(post(batch.batchId, 'apply', { checkToken: checked.checkToken }), 409, 'NOT_READY');
        expect([await count('users', newStaff), await used()]).toEqual([0, 0]);
        await kindTo(batch, 0, 'skip');
        expect((await check(batch.batchId)).ready).toBe(true); // the students can come in without them
        await kindTo(batch, 0, 'staff');
        await pool.query("UPDATE schools SET trial_ends_at = NULL WHERE school_code = $1", [SCHOOL]);
        standing.refresh();
        await apply(batch.batchId);
        expect([await count('users', newStaff), await used()]).toEqual([3, 0]); // no limit, and no count, for any other school
      });

      it('an account takes one of the day when it is made, and its email no second one the same day', async () => {
        const { id } = await bringIn(lists());
        expect(await used()).toBe(3);
        expect((await authenticatedRequest('post', '/api/admin/users').send({ firstName: 'Late', lastName: 'Comer', email: 'late@example.test', role: 'TEACHER' })).status).toBe(429);
        expect(await ok(post(id, 'invites'))).toEqual({ sent: 3, refused: 0, left: 0, full: false });
        expect(await used()).toBe(3);
      });

      it('on another day they do, and the rest can go the day after', async () => {
        const { id } = await bringIn(lists());
        await yesterday();
        process.env.SELF_SERVE_DAILY_INVITES = '2';
        expect(await ok(post(id, 'invites'))).toEqual({ sent: 2, refused: 1, left: 0, full: true });
        expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(1);
        expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 1, left: 0, full: true });
        await yesterday();
        expect(await ok(post(id, 'invites'))).toEqual({ sent: 1, refused: 0, left: 0, full: false });
        expect(mockSend).toHaveBeenCalledTimes(3);
      });

      it('room that went between the check and the press stops it, and an import that fails gives its places back', async () => {
        const batch = await drop(lists());
        const { checkToken } = await check(batch.batchId);
        await pool.query("INSERT INTO school_email_daily (school, day, invites) VALUES ($1, (NOW() AT TIME ZONE 'America/Toronto')::date, 1)", [SCHOOL]);
        await refused(post(batch.batchId, 'apply', { checkToken }), 409, 'NOT_READY');
        await pool.query('DELETE FROM school_email_daily');
        await pool.query("CREATE FUNCTION no_class() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$; CREATE TRIGGER no_class BEFORE INSERT ON classes FOR EACH ROW EXECUTE FUNCTION no_class()");
        try { await refused(post(batch.batchId, 'apply', { checkToken }), 500, 'SERVER_ERROR'); } finally { await pool.query('DROP TRIGGER no_class ON classes; DROP FUNCTION no_class()'); }
        expect([await used(), await count('users', newStaff)]).toEqual([0, 0]);
      });
    });

    it('an undo waits until they have gone out, and they never start while it runs', async () => {
      const { id } = await bringIn(lists());
      const sending = ok(post(id, 'invites'));
      await new Promise((resolve) => { setTimeout(resolve, 300); }); // the first is out, two are to go
      await refused(post(id, 'undo'), 409, 'BUSY_WITH_BATCH');
      expect(await sending).toEqual({ sent: 3, refused: 0, left: 0, full: false });
      expect(await count('users', newStaff)).toBe(3);
      expect((await ok(post(id, 'undo'))).kept.filter((k) => k.entity === 'user')).toHaveLength(3);

      const other = await bringIn([text('more.csv', ['Name,Email,Role', 'Late Comer,late@example.test,Teacher'])]);
      const undoing = await pool.connect();
      try {
        await undoing.query('BEGIN');
        await undoing.query('SELECT 1 FROM import_batches WHERE batch_id = $1 FOR UPDATE', [other.id]);
        await refused(post(other.id, 'invites'), 409, 'BUSY_WITH_BATCH');
      } finally { await undoing.query('ROLLBACK'); undoing.release(); }
      expect(mockSend).toHaveBeenCalledTimes(3);
      // A server that stopped halfway holds it for two minutes, not for good.
      await pool.query("UPDATE import_batches SET busy_until = NOW() + INTERVAL '1 minute' WHERE batch_id = $1", [other.id]);
      await refused(post(other.id, 'undo'), 409, 'BUSY_WITH_BATCH');
      await pool.query("UPDATE import_batches SET busy_until = NOW() - INTERVAL '1 second' WHERE batch_id = $1", [other.id]);
      expect((await ok(post(other.id, 'undo'))).removed.staff).toBe(1);
    });

    it('one that could not be sent can be tried again; someone invited from the Users page is not invited twice', async () => {
      const { id } = await bringIn(lists());
      mockSend.mockResolvedValueOnce({ data: null, error: { name: 'x', message: 'no' } });
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 2, refused: 1, left: 0, full: false });
      expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(1);
      const left = await one(`SELECT user_id FROM users u WHERE ${newStaff} AND NOT EXISTS (SELECT 1 FROM password_reset_tokens t WHERE t.user_id = u.user_id)`);
      expect((await authenticatedRequest('post', `/api/admin/users/${left.user_id}/resend-invite`)).status).toBe(200);
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 0, left: 0, full: false });
    });

    it('is for lists that came in', async () => {
      const batch = await drop(lists());
      await refused(post(batch.batchId, 'invites'), 409, 'NOT_APPLIED');
    });
  });

  describe('undoing it', () => {
    it('removes exactly what it made, once', async () => {
      await bringIn([text('staff.csv', ['Name,Email,Role', 'Old Teacher,old@example.test,Teacher']), text('students.csv', ['Student Name,Grade', 'Old Student,4']), text('classes.csv', ['Subject,Grade,Teacher', 'Old Class,4,Old Teacher'])]);
      const before = await everything();
      const { id } = await bringIn(lists());
      const result = { removed: { students: 3, staff: 3, parents: 0, classes: 3 }, kept: [] };
      expect(await ok(post(id, 'undo'))).toEqual({ ...result, status: 'undone' });
      expect(await everything()).toMatchObject({ students: before.students, staff: before.staff, classes: before.classes, guardians: before.guardians });
      expect(await rows('SELECT name FROM students')).toEqual([{ name: 'Old Student' }]);
      const shown = await ok(call('get', `/batches/${id}`));
      expect(shown).toMatchObject({ status: 'undone', undoneAt: expect.any(String), invitesPending: 0, undone: result, summary: { created: { students: 3 } } });
      expect((await ok(call('get', ''))).batches.find((b) => b.batchId === id).summary.undone).toEqual({ removed: result.removed });
      await refused(post(id, 'undo'), 409, 'ALREADY_UNDONE');
      await refused(post(id, 'invites'), 409, 'NOT_APPLIED');
      // A deleted student is kept the way the product keeps one, and the lists can come in again.
      expect(await one("SELECT deleted_by, homeroom_teacher_id FROM students_all WHERE name = 'Omar Test'")).toEqual({ deleted_by: ADMIN_ID, homeroom_teacher_id: null });
      expect((await bringIn(lists())).applied.counts).toMatchObject({ students: { created: 3 }, staff: { created: 3 }, parents: { created: 0 }, classes: { created: 3 } });
    });

    it('keeps whatever has been built on since, and says why', async () => {
      const { id } = await bringIn([text('staff.csv', [...STAFF, 'Lina Used,lina@example.test,Teacher,', 'Noor Quiet,noor@example.test,Teacher,']), text('students.csv', [...STUDENTS, 'Zayd Moved,6,,,,,,', 'Musa Here,7,,,,,,', 'Layla Parent,8,,,lp@example.test,,,', 'Dina Edited,8,,,,,,', 'Iman Gone,8,,,,,,']), text('classes.csv', [...CLASSES, 'French,6,Sara Example'])]);
      const cls = async (subject) => (await one('SELECT class_id FROM classes WHERE subject = $1', [subject])).class_id;
      const sid = async (name) => (await student(name)).student_id;
      const { assessment_id: test } = await one("INSERT INTO assessments (class_id, name) VALUES ($1, 'Quiz') RETURNING assessment_id", [await cls('Math A')]);
      await pool.query('INSERT INTO student_assessments (student_id, assessment_id, score) VALUES ($1, $2, 8)', [await sid('Omar Test'), test]);
      await pool.query('DELETE FROM class_students WHERE student_id = $1', [await sid('Zayd Moved')]);
      await pool.query("INSERT INTO general_attendance (student_id, school, attendance_date, status) VALUES ($1, $2, '2025-10-01', 'PRESENT')", [await sid('Musa Here'), SCHOOL]);
      // A parent's row is made by a first message or a meeting, never by the import.
      await pool.query("INSERT INTO parent_students (student_id, parent_email, relation, school, source) VALUES ($1, 'lp@example.test', 'Mother', $2, 'file')", [await sid('Layla Parent'), SCHOOL]);
      await pool.query("UPDATE students SET address = '1 Test Lane', last_modified_at = NOW() + INTERVAL '1 minute' WHERE name = 'Dina Edited'");
      await pool.query("UPDATE students SET deleted_at = NOW(), is_archived = TRUE WHERE name = 'Iman Gone'");
      await pool.query("UPDATE users SET last_login_at = NOW() WHERE email = 'lina@example.test'");

      const { removed, kept } = await ok(post(id, 'undo'));
      expect(kept).toEqual(expect.arrayContaining([
        { entity: 'student', name: 'Omar Test', reason: 'HAS_MARKS' }, { entity: 'student', name: 'Zayd Moved', reason: 'ENROLMENT_CHANGED' }, { entity: 'student', name: 'Musa Here', reason: 'HAS_ATTENDANCE' },
        { entity: 'student', name: 'Layla Parent', reason: 'CHANGED' }, { entity: 'student', name: 'Dina Edited', reason: 'CHANGED' },
        { entity: 'class', name: 'Grade 4 Math A', reason: 'HAS_MARKS' }, { entity: 'class', name: 'Grade 6 French', reason: 'ENROLMENT_CHANGED' },
        { entity: 'user', name: 'Amina Hadley', reason: 'HAS_STUDENTS' }, { entity: 'user', name: 'Sara Example', reason: 'HAS_STUDENTS' }, { entity: 'user', name: 'Lina Used', reason: 'HAS_SIGNED_IN' },
      ]));
      expect(kept).toHaveLength(10);
      expect(removed).toEqual({ students: 2, staff: 2, parents: 0, classes: 2 });
      expect(await one('SELECT score::int AS score FROM student_assessments')).toEqual({ score: 8 });
      expect((await rows('SELECT name FROM students ORDER BY name')).map((r) => r.name)).toEqual(['Dina Edited', 'Layla Parent', 'Musa Here', 'Omar Test', 'Zayd Moved']);
      expect((await ok(call('get', `/batches/${id}`))).undone.kept).toHaveLength(10);
    });

    it('a class that stays keeps its students, and a deleted student keeps a homeroom teacher who stays', async () => {
      const { id } = await bringIn([...lists(), text('more.csv', ['Student Name,Grade,Homeroom Teacher', 'Zayd Sample,6,Ms. Hadley'])]);
      const amina = (await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id;
      await pool.query("INSERT INTO assessments (class_id, name) SELECT class_id, 'Quiz' FROM classes WHERE subject = 'Math A'");
      const out = await ok(post(id, 'undo'));
      expect(out).toEqual({ removed: { students: 3, staff: 2, parents: 0, classes: 2 }, status: 'undone', kept: [
        { entity: 'student', name: 'Omar Test', reason: 'IN_KEPT_CLASS' }, { entity: 'user', name: 'Amina Hadley', reason: 'HAS_STUDENTS' }, { entity: 'class', name: 'Grade 4 Math A', reason: 'HAS_MARKS' },
      ] });
      expect(await rows('SELECT s.name FROM class_students JOIN students s USING (student_id) JOIN classes c USING (class_id)')).toEqual([{ name: 'Omar Test' }]);
      expect(await rows("SELECT name, homeroom_teacher_id FROM students_all WHERE name IN ('Omar Test', 'Zayd Sample') ORDER BY name")).toEqual([{ name: 'Omar Test', homeroom_teacher_id: amina }, { name: 'Zayd Sample', homeroom_teacher_id: amina }]);
    });

    it('a student somebody deleted since is not a change to the class', async () => {
      const { id } = await bringIn(lists());
      const child = (await student('Adam Sample')).student_id;
      expect((await authenticatedRequest('delete', `/api/students/${child}`)).status).toBeLessThan(300);
      expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 2, staff: 3, parents: 0, classes: 3 }, kept: [], status: 'undone' });
    });

    it('nor is one who was moved in or out of it first, and then deleted', async () => {
      const { id } = await bringIn(lists());
      const year = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      const science = (await one("SELECT class_id FROM classes WHERE subject = 'Science'")).class_id;
      const visitor = await one("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Visitor Test', '5', $1, $2) RETURNING student_id", [SCHOOL, year.school_year_id]);
      await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [science, visitor.student_id]);
      await pool.query("DELETE FROM class_students WHERE student_id = (SELECT student_id FROM students WHERE name = 'Adam Sample')");
      await pool.query("UPDATE students SET deleted_at = NOW(), is_archived = TRUE WHERE name IN ('Visitor Test', 'Adam Sample')");
      expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 2, staff: 3, parents: 0, classes: 3 }, kept: [], status: 'undone' });
    });

    it('classes brought in later for the same grades do not hold the students, and can be undone after', async () => {
      const people = await bringIn([text('staff.csv', STAFF)]);
      const kids = await bringIn([text('students.csv', STUDENTS)]);
      const taught = await bringIn([text('classes.csv', [...CLASSES, 'Gym,4,Ms. Hadley'])]);
      expect(taught.applied.counts.classes.created).toBe(3); // the principal wasn't said to teach when he came in
      expect(await count('class_students')).toBeGreaterThan(0);
      expect(await ok(post(kids.id, 'undo'))).toEqual({ removed: { students: 3, staff: 0, parents: 0, classes: 0 }, kept: [], status: 'undone' });
      expect(await ok(post(taught.id, 'undo'))).toEqual({ removed: { students: 0, staff: 0, parents: 0, classes: 3 }, kept: [], status: 'undone' });
      expect(await ok(post(people.id, 'undo'))).toEqual({ removed: { students: 0, staff: 3, parents: 0, classes: 0 }, kept: [], status: 'undone' });
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: expect.any(Number), guardians: 0 });
    });

    it('nor do the classes hold for students brought in later; but one a person made does', async () => {
      await bringIn([text('staff.csv', STAFF)]);
      const taught = await bringIn([text('classes.csv', ['Subject,Grade,Teacher', 'Art,4,Ms. Hadley'])]);
      const kids = await bringIn([text('students.csv', STUDENTS)]);
      expect(await ok(post(taught.id, 'undo'))).toEqual({ removed: { students: 0, staff: 0, parents: 0, classes: 1 }, kept: [], status: 'undone' });
      const teacher = (await one("SELECT user_id FROM users WHERE email = 'amina@example.test'")).user_id;
      const year = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      const own = await one("INSERT INTO classes (school, grade, subject, teacher_id, teacher_name, school_year_id) VALUES ($1, '5', 'Chess', $2, 'Amina Hadley', $3) RETURNING class_id", [SCHOOL, teacher, year.school_year_id]);
      await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [own.class_id, (await student('Adam Sample')).student_id]);
      expect(await ok(post(kids.id, 'undo'))).toEqual({ removed: { students: 2, staff: 0, parents: 0, classes: 0 }, kept: [{ entity: 'student', name: 'Adam Sample', reason: 'ENROLMENT_CHANGED' }], status: 'undone' });
    });

    it('with nothing to take back, is not used up', async () => {
      const { id } = await bringIn([text('staff.csv', STAFF)]);
      await ok(post(id, 'invites'));
      const nothing = { removed: { students: 0, staff: 0, parents: 0, classes: 0 }, status: 'applied', kept: ['Amina Hadley', 'Sara Example', 'Yusuf Sample'].map((name) => ({ entity: 'user', name, reason: 'CHANGED' })) };
      const out = await ok(post(id, 'undo'));
      expect({ ...out, kept: [...out.kept].sort((a, b) => (a.name < b.name ? -1 : 1)) }).toEqual(nothing);
      const shown = await ok(call('get', `/batches/${id}`));
      expect(shown).toMatchObject({ status: 'applied', undoneAt: null });
      expect(shown.undone).toBeUndefined();
      expect(await count('audit_log', "action = 'list_import.undo'")).toBe(0);
      // One of the invitations is withdrawn: now there is something.
      await pool.query("DELETE FROM password_reset_tokens WHERE user_id = (SELECT user_id FROM users WHERE email = 'sara@example.test')");
      await pool.query("UPDATE import_records SET invited_at = NULL WHERE entity_id = (SELECT user_id FROM users WHERE email = 'sara@example.test')");
      expect(await ok(post(id, 'undo'))).toMatchObject({ removed: { students: 0, staff: 1, parents: 0, classes: 0 }, status: 'undone' });
    });

    it.each([['last_modified_at'], ['created_at']])('a record that does not say when it was changed is kept (%s)', async (column) => {
      const { id } = await bringIn(lists());
      await pool.query(`UPDATE students_all SET ${column} = NULL WHERE name = 'Adam Sample'`);
      await pool.query(`UPDATE classes SET ${column} = NULL WHERE subject = 'Math B'`);
      await pool.query(`UPDATE users SET ${column} = NULL WHERE email = 'yusuf@example.test'`);
      const { kept } = await ok(post(id, 'undo'));
      expect(kept.map((k) => [k.entity, k.name, k.reason])).toEqual(expect.arrayContaining([['student', 'Adam Sample', 'CHANGED'], ['class', 'Grade 4 Math B', 'CHANGED'], ['user', 'Yusuf Sample', 'CHANGED']]));
    });

    it('a table nobody told it about counts too', async () => {
      const { id } = await bringIn([text('students.csv', STUDENTS)]);
      await pool.query('CREATE TABLE made_next_year (thing_id INT, pupil UUID REFERENCES students_all(student_id) ON DELETE CASCADE)');
      try {
        await pool.query('INSERT INTO made_next_year VALUES (1, $1)', [(await student('Hana Test')).student_id]);
        expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 2, staff: 0, parents: 0, classes: 0 }, kept: [{ entity: 'student', name: 'Hana Test', reason: 'CHANGED' }], status: 'undone' });
      } finally { await pool.query('DROP TABLE made_next_year'); }
    });

    it('a mark entered while it runs is not lost', async () => {
      const { id } = await bringIn(lists());
      const cls = (await one("SELECT class_id FROM classes WHERE subject = 'Science'")).class_id;
      const other = await pool.connect();
      try {
        await other.query('BEGIN');
        await other.query("INSERT INTO assessments (class_id, name) VALUES ($1, 'Quiz')", [cls]);
        const undoing = ok(post(id, 'undo'));
        await new Promise((resolve) => { setTimeout(resolve, 400); });
        await other.query('COMMIT');
        expect((await undoing).kept).toContainEqual({ entity: 'class', name: 'Grade 5 Science', reason: 'HAS_MARKS' });
      } finally { other.release(); }
      expect(await count('assessments')).toBe(1);
    });

    it('not a draft, and not after 30 days', async () => {
      const batch = await drop(lists());
      await refused(post(batch.batchId, 'undo'), 409, 'NOT_APPLIED');
      await apply(batch.batchId);
      await pool.query("UPDATE import_batches SET applied_at = NOW() - INTERVAL '31 days'");
      await refused(post(batch.batchId, 'undo'), 409, 'TOO_LATE');
      expect(await count('students')).toBe(3);
    });
  });

  it("another school's batch isn't there, and its people are untouched", async () => {
    const batch = await drop(lists());
    await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT DO NOTHING");
    for (const what of ['check', 'apply', 'invites', 'undo']) {
      await refused(post(batch.batchId, what, {}, OTHER_ADMIN), 404, 'NOT_FOUND');
      await refused(post(NOBODY, what), 404, 'NOT_FOUND');
      expect((await post(batch.batchId, what, {}, { userId: '550e8400-e29b-41d4-a716-446655440078', email: 'teacher@test.com', role: 'TEACHER' })).status).toBe(403);
    }
    const theirs = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [OTHER]);
    const child = await one("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Omar Test', '4', $1, $2) RETURNING *", [OTHER, theirs.school_year_id]);
    await apply(batch.batchId);
    await ok(post(batch.batchId, 'undo'));
    expect(await one('SELECT * FROM students WHERE student_id = $1', [child.student_id])).toEqual(child);
    await pool.query("UPDATE schools SET status = 'suspended' WHERE school_code = $1", [SCHOOL]);
    standing.refresh();
    invalidateAll();
    expect((await post(batch.batchId, 'check')).body.code).toBe('SCHOOL_SUSPENDED');
  });

  it('nothing from the files outlives the days it is kept for', async () => {
    const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    await pool.query("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Omar Test', '4', $1, $2)", [SCHOOL, year.school_year_id]);
    const { id } = await bringIn(lists());
    await pool.query("UPDATE import_batches SET created_at = NOW() - INTERVAL '40 days', applied_at = NOW() - INTERVAL '31 days'");
    await batches.clearOldRows();
    const kept = JSON.stringify(await rows('SELECT to_jsonb(b) AS b, (SELECT jsonb_agg(to_jsonb(s)) FROM import_sheets s WHERE s.batch_id = b.batch_id) AS s, (SELECT jsonb_agg(to_jsonb(r)) FROM import_records r WHERE r.batch_id = b.batch_id) AS r FROM import_batches b'));
    expect(kept).not.toMatch(/omar|rania|nobody|yusuf|example|416-555/i);
    expect((await ok(call('get', `/batches/${id}`))).summary).toEqual({ files: ['list.csv'], rows: { students: 3, staff: 3, parents: 0, classes: 3 }, created: { students: 2, staff: 3, parents: 0, classes: 3 }, leftOut: { rows: 0 }, problemCounts: { HOMEROOM_NOT_FOUND: 1 } });
  });

  describe('the made-up lists, end to end', () => {
    it.each([
      ['students-clean.csv', { students: 24 }], ['students-messy.csv', { students: 24 }], ['staff.csv', { staff: 6 }], ['library-books.csv', {}], ['school-workbook.xlsx', { students: 14 }],
    ])('%s', async (name, expected) => {
      const batch = await drop(fixtures(name));
      for (const [i, sheet] of batch.sheets.entries()) if (sheet.kind === 'unknown') await kindTo(batch, i, 'skip');
      const checked = await check(batch.batchId);
      expect(checked.ready).toBe(true);
      const { counts } = await apply(batch.batchId);
      for (const kind of ['students', 'staff', 'parents', 'classes']) expect({ kind, n: counts[kind].created }).toEqual({ kind, n: checked.counts[kind].create });
      for (const [kind, n] of Object.entries(expected)) expect({ kind, n: counts[kind].created }).toEqual({ kind, n });
      const undone = await ok(post(batch.batchId, 'undo'));
      const removed = Object.fromEntries(['students', 'staff', 'parents', 'classes'].map((kind) => [kind, counts[kind].created]));
      expect(undone).toEqual({ removed, kept: [], status: Object.values(removed).some(Boolean) ? 'undone' : 'applied' });
    });

    it('staff and their classes together', async () => {
      const taught = text('people.csv', ['Name,Email,Role', 'Ms. Amal Testina,a@example.test,Teacher', 'Mr. Bilal Samplero,b@example.test,Teacher', 'Mrs. Dina Mockett,c@example.test,Teacher', 'Ms. Eman Fixton,d@example.test,Teacher']);
      const { applied } = await bringIn([taught, ...fixtures('classes.csv')]);
      expect(applied.counts.classes.created).toBe(32);
    });
  });

  it('1,000 students in 20 classes are checked, brought in and undone in reasonable time', async () => {
    const kids = ['Student Name,Grade,Date of Birth,Mother Name,Mother Email,Father Name,Father Email,Homeroom Teacher', ...Array.from({ length: 1000 }, (_, i) => `Test Person${i},${1 + (i % 8)},2016-0${1 + (i % 9)}-1${i % 9},Mother Person${i},m${i}@example.test,Father Person${i},f${i}@example.test,Ms. Hadley`)];
    const classes = ['Subject,Grade,Teacher', ...Array.from({ length: 20 }, (_, i) => `Subject ${String.fromCharCode(65 + i)}x,${1 + (i % 8)},Ms. Hadley`)];
    const took = {};
    const timed = async (what, work) => { const started = Date.now(); const out = await work(); took[what] = Date.now() - started; return out; };
    const batch = await timed('drop', () => drop([text('staff.csv', STAFF), text('students.csv', kids), text('classes.csv', classes)]));
    const { checkToken } = await timed('check', () => check(batch.batchId));
    expect((await timed('apply', () => ok(post(batch.batchId, 'apply', { checkToken })))).counts).toMatchObject({ students: { created: 1000 }, classes: { created: 20 } });
    expect(await count('class_students')).toBe(2500); // each in every class of their grade
    expect((await timed('undo', () => ok(post(batch.batchId, 'undo')))).removed).toEqual({ students: 1000, staff: 3, parents: 0, classes: 20 });
    process.stderr.write(`\n[timing] 1,000 students: ${JSON.stringify(took)} ms\n`);
    expect(took.check + took.apply).toBeLessThan(20_000);
  }, 60_000);
});
