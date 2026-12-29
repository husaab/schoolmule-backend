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

const STAFF = ['Name,Email,Role,Job Title', 'Ms. Amina Test,amina@example.test,Homeroom Teacher,', 'Yusuf Sample,yusuf@example.test,Principal,Principal', 'Sara Example,sara@example.test,Teacher,'];
const STUDENTS = ['Student Name,Grade,Date of Birth,Mother Name,Mother Email,Mother Phone,Father Email,Homeroom Teacher',
  '"Test, Omar",4A,2016-05-01,Rania Test,rania@example.test,416-555-0100,,Ms. Test', 'Hana Test,4B,2016-06-01,Huda Test,huda@example.test,416-555-0101,sami@example.test,', 'Adam Sample,5,2015-01-01,,,,,Nobody Known'];
const CLASSES = ['Subject,Grade,Teacher', 'Math,4A,Ms. Test', 'Math,4B,Sara Example', 'Science,5,Yusuf Sample'];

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
  const apply = async (id, body) => { await check(id); return ok(post(id, 'apply', body)); };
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
        counts: { students: { create: 3, already: 0, problems: 0 }, staff: { create: 3, already: 0, problems: 0 }, classes: { create: 3, already: 0, problems: 0 } },
        problems: [{ sheetId: batch.sheets[1].sheetId, row: 4, field: 'homeroomTeacher', code: 'HOMEROOM_NOT_FOUND', message: expect.stringContaining('Nobody Known'), value: 'Nobody Known', rowComesIn: true }],
        ready: true,
        admins: [{ sheetId: batch.sheets[0].sheetId, row: 3, name: 'Yusuf Sample', email: 'yusuf@example.test' }],
      });
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
    });

    it('always counts all three kinds, and stops only for a missing column or a missing term', async () => {
      const batch = await drop([text('classes.csv', CLASSES)]);
      const none = { create: 0, already: 0, problems: 0 };
      expect(await check(batch.batchId)).toMatchObject({ ready: true, counts: { students: none, staff: none, classes: { create: 0, already: 0, problems: 3 } } });
      await pool.query('UPDATE terms SET is_active = FALSE');
      expect(await check(batch.batchId)).toMatchObject({ ready: false, problems: [{ code: 'NO_ACTIVE_TERM', row: null, field: null, rowComesIn: false }, {}, {}, {}] });
      await refused(post(batch.batchId, 'apply'), 409, 'NOT_READY');

      const people = await drop([text('staff.csv', STAFF)]);
      expect((await check(people.batchId)).ready).toBe(true); // no classes, no term needed
      await ok(call('patch', `/batches/${people.batchId}/sheets/${people.sheets[0].sheetId}`, { mapping: { 1: null } }));
      expect(await check(people.batchId)).toMatchObject({ ready: false, problems: [{ code: 'NO_MAPPING_FOR_REQUIRED', row: null, field: 'email' }] });
    });

    it('sends the first 200 problems and counts them all', async () => {
      const batch = await drop([text('students.csv', ['Student Name,Grade', ...Array.from({ length: 250 }, (_, i) => `Test Person${i},`)])]);
      const checked = await check(batch.batchId);
      expect(checked.problems).toHaveLength(200);
      expect(checked.counts.students.problems).toBe(250);
    });
  });

  describe('bringing them in', () => {
    it('makes the staff, students and classes as the product does, sends no email, and keeps a record', async () => {
      const { id, applied } = await bringIn(lists());
      expect(applied).toEqual({ counts: { students: { created: 3, filled: 0 }, staff: { created: 3 }, classes: { created: 3 } }, invitesPending: 3 });
      expect(mockSend).not.toHaveBeenCalled();

      const staff = await rows(`SELECT first_name, last_name, email, role::text, password, honorific, staff_title, also_teaches, is_verified, is_verified_school FROM users WHERE ${newStaff} ORDER BY email`);
      const invited = { password: '!', is_verified: true, is_verified_school: true };
      expect(staff).toEqual([
        { ...invited, first_name: 'Amina', last_name: 'Test', email: 'amina@example.test', role: 'TEACHER', honorific: 'Ms.', staff_title: null, also_teaches: false },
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
        { subject: 'Math A', grade: '4', teacher_name: 'Amina Test', term_name: 'Term 1', students: ['Omar Test'] },
        { subject: 'Math B', grade: '4', teacher_name: 'Sara Example', term_name: 'Term 1', students: ['Hana Test'] },
        { subject: 'Science', grade: '5', teacher_name: 'Yusuf Sample', term_name: 'Term 1', students: ['Adam Sample'] },
      ]);
      expect(await rows('SELECT parent_email, relation, source FROM parent_students ORDER BY 1')).toEqual([
        { parent_email: 'huda@example.test', relation: 'Mother', source: 'file' }, { parent_email: 'rania@example.test', relation: 'Mother', source: 'file' }, { parent_email: 'sami@example.test', relation: 'Father', source: 'file' },
      ]);
      expect(await rows('SELECT entity, action, count(*)::int AS n FROM import_records GROUP BY 1, 2 ORDER BY 1')).toEqual([
        { entity: 'class', action: 'created', n: 3 }, { entity: 'guardian_link', action: 'created', n: 3 }, { entity: 'student', action: 'created', n: 3 }, { entity: 'user', action: 'created', n: 3 },
      ]);
      const shown = await ok(call('get', `/batches/${id}`));
      expect(shown).toMatchObject({
        status: 'applied', appliedAt: expect.any(String), invitesPending: 3,
        summary: { files: ['staff.csv', 'students.csv', 'classes.csv'], rows: { students: 3, staff: 3, classes: 3 }, created: { students: 3, staff: 3, classes: 3 }, filled: 0, leftOut: { rows: 0, problems: [{ code: 'HOMEROOM_NOT_FOUND' }] } },
      });
      expect(shown.undone).toBeUndefined();
      expect((await ok(call('get', ''))).batches[0].summary).toEqual({ ...shown.summary, leftOut: { rows: 0 } });
      expect(await rows("SELECT action, summary FROM audit_log WHERE entity_type = 'list_import'")).toEqual([{ action: 'list_import.apply', summary: 'Lists brought in: 3 students, 3 staff, 3 classes; blanks filled in on 0' }]);
    });

    it('new students join the classes their grade has already, once', async () => {
      await bringIn([text('staff.csv', STAFF), text('classes.csv', ['Subject,Grade,Teacher', 'Art,4,Ms. Test'])]);
      await bringIn([text('students.csv', STUDENTS), text('more.csv', ['Subject,Grade,Teacher', 'Music,4,Ms. Test'])]);
      expect(await rows('SELECT c.subject, count(*)::int AS n FROM classes c JOIN class_students USING (class_id) GROUP BY 1 ORDER BY 1')).toEqual([{ subject: 'Art', n: 2 }, { subject: 'Music', n: 2 }]);
    });

    it('the same files again make nothing', async () => {
      await bringIn(lists());
      const before = await everything();
      const again = await drop(lists());
      expect((await check(again.batchId)).counts).toEqual({ students: { create: 0, already: 3, problems: 0 }, staff: { create: 0, already: 3, problems: 0 }, classes: { create: 0, already: 3, problems: 0 } });
      expect((await apply(again.batchId, { fillBlanks: true })).counts).toEqual({ students: { created: 0, filled: 0 }, staff: { created: 0 }, classes: { created: 0 } });
      expect(await everything()).toEqual(before);
    });

    it('pressed twice at once, or with the same lists in two batches, makes one set', async () => {
      const [a, b] = [await drop(lists()), await drop(lists())];
      await check(a.batchId); await check(b.batchId);
      const answers = await Promise.all([post(a.batchId, 'apply'), post(a.batchId, 'apply'), post(b.batchId, 'apply')]);
      expect(answers.slice(0, 2).map((r) => r.status).sort()).toEqual([200, 409]);
      expect(answers.slice(0, 2).find((r) => r.status === 409).body.code).toBe('NOT_A_DRAFT');
      expect(answers[2].status).toBe(200);
      expect(await everything()).toMatchObject({ students: 3, staff: 3, classes: 3 });
      await refused(post(a.batchId, 'check'), 409, 'NOT_A_DRAFT');
    });

    it('only what was checked: no check, or a change since, writes nothing', async () => {
      const batch = await drop(lists());
      await refused(post(batch.batchId, 'apply'), 409, 'CHECK_AGAIN');
      const url = `/batches/${batch.batchId}/sheets/${batch.sheets[1].sheetId}`;
      for (const change of [{ mapping: { 5: null } }, { valueMaps: { grade: { '4A': '5' } } }, { headerRow: 0 }, { kind: 'skip' }]) {
        await check(batch.batchId);
        await ok(call('patch', url, change));
        await refused(post(batch.batchId, 'apply'), 409, 'CHECK_AGAIN');
      }
      // Changed behind the note's back, as by a check that was still running.
      await kindTo(batch, 1, 'students');
      await check(batch.batchId);
      await pool.query("UPDATE import_sheets SET mapping = mapping - '4' WHERE sheet_id = $1", [batch.sheets[1].sheetId]);
      await refused(post(batch.batchId, 'apply'), 409, 'CHECK_AGAIN');
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
      expect((await ok(call('get', `/batches/${batch.batchId}`))).status).toBe('draft');
    });

    it('all of it or none of it', async () => {
      const batch = await drop(lists());
      await check(batch.batchId);
      await pool.query("CREATE FUNCTION no_science() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.subject = 'Science' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$; CREATE TRIGGER no_science BEFORE INSERT ON classes FOR EACH ROW EXECUTE FUNCTION no_science()");
      try { await refused(post(batch.batchId, 'apply'), 500, 'SERVER_ERROR'); } finally { await pool.query('DROP TRIGGER no_science ON classes; DROP FUNCTION no_science()'); }
      expect(await everything()).toEqual({ students: 0, staff: 0, classes: 0, enrolled: 0, guardians: 0 });
      expect(await count('import_records')).toBe(0);
      expect((await ok(post(batch.batchId, 'apply'))).counts.students.created).toBe(3); // and it can be tried again
    });

    it("goes into the batch's own school year, whatever year is selected", async () => {
      const batch = await drop([text('students.csv', STUDENTS)]);
      await check(batch.batchId);
      const school = await one('SELECT school_id FROM schools WHERE school_code = $1', [SCHOOL]);
      const later = await one("INSERT INTO school_years (school, school_id, label, start_date, end_date) VALUES ($1, $2, '2026-2027', '2026-09-01', '2027-06-30') RETURNING school_year_id", [SCHOOL, school.school_id]);
      await ok(post(batch.batchId, 'apply').set('X-School-Year', later.school_year_id));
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
      const batch = await drop([text('staff.csv', ['Name,Email,Role', 'Test Away,away@example.test,Teacher', 'Test Here,here@example.test,Teacher', `Test Owner,${OWNER.toUpperCase()},Teacher`, 'Test Office,office@example.test,Office Secretary', 'Test Head,head@example.test,Director'])]);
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

    it('an address taken between the check and the press stops the whole import', async () => {
      const batch = await drop(lists());
      await check(batch.batchId);
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT DO NOTHING");
      await pool.query("INSERT INTO users (email, username, password, first_name, last_name, school, role) VALUES ('AMINA@example.test', 'x', '!', 'x', 'x', 'PLAYGROUND', 'TEACHER')");
      // Planned again under the lock: her row is now left out, with the classes she would have led.
      const applied = await ok(post(batch.batchId, 'apply'));
      expect(applied.counts).toMatchObject({ staff: { created: 2 }, classes: { created: 2 } });
      expect((await ok(call('get', `/batches/${batch.batchId}`))).summary.leftOut).toMatchObject({ rows: 2, problems: expect.arrayContaining([expect.objectContaining({ code: 'EMAIL_OTHER_SCHOOL' }), expect.objectContaining({ code: 'TEACHER_NOT_FOUND' })]) });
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

    it('are said to be, and left exactly as they are', async () => {
      const before = await here();
      const { applied } = await bringIn([text('students.csv', STUDENTS)]);
      expect(applied.counts.students).toEqual({ created: 2, filled: 0 });
      expect(await one('SELECT * FROM students WHERE student_id = $1', [before.student_id])).toEqual(before);
    });

    it('have only their blanks filled when asked, and undo empties those again', async () => {
      const before = await here();
      const { id, applied } = await bringIn([text('students.csv', STUDENTS)], { fillBlanks: true });
      expect(applied.counts.students).toEqual({ created: 2, filled: 1 });
      const filled = await one('SELECT *, date_of_birth::text AS born FROM students WHERE student_id = $1', [before.student_id]);
      expect(filled).toMatchObject({ name: 'OMAR  test', mother_name: 'Kept Name', mother_email: 'rania@example.test', mother_number: '416-555-0100', born: '2016-05-01' });
      // Someone corrects one of them since: that one isn't taken back.
      await pool.query("UPDATE students SET mother_number = '416-555-0199' WHERE student_id = $1", [before.student_id]);
      expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 2, staff: 0, classes: 0 }, kept: [] });
      expect(await one('SELECT * FROM students WHERE student_id = $1', [before.student_id])).toMatchObject({ name: 'OMAR  test', mother_name: 'Kept Name', mother_email: '', mother_number: '416-555-0199', date_of_birth: null });
      expect(await count('parent_students')).toBe(0);
    });
  });

  describe('inviting the staff', () => {
    it('emails each once, however often it is pressed', async () => {
      const { id } = await bringIn(lists());
      const [first, second] = await Promise.all([ok(post(id, 'invites')), ok(post(id, 'invites'))]);
      expect(first.sent + second.sent).toBe(3);
      expect(first.refused + second.refused).toBe(0);
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 0 });
      expect(mockSend.mock.calls.map(([m]) => m.to).sort()).toEqual(['amina@example.test', 'sara@example.test', 'yusuf@example.test']);
      expect(await count('password_reset_tokens')).toBe(3);
      expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(0);
    });

    it("stops at a trial school's daily limit, and the rest can go another day", async () => {
      process.env.SELF_SERVE_DAILY_INVITES = '2';
      await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + INTERVAL '10 days' WHERE school_code = $1", [SCHOOL]);
      standing.refresh();
      const { id } = await bringIn(lists());
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 2, refused: 1 });
      expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(1);
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 1 });
      await pool.query("UPDATE school_email_daily SET day = day - 1");
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 1, refused: 0 });
      expect(mockSend).toHaveBeenCalledTimes(3);
    });

    it('one that could not be sent can be tried again; someone invited from the Users page is not invited twice', async () => {
      const { id } = await bringIn(lists());
      mockSend.mockResolvedValueOnce({ data: null, error: { name: 'x', message: 'no' } });
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 2, refused: 1 });
      expect((await ok(call('get', `/batches/${id}`))).invitesPending).toBe(1);
      const left = await one(`SELECT user_id FROM users u WHERE ${newStaff} AND NOT EXISTS (SELECT 1 FROM password_reset_tokens t WHERE t.user_id = u.user_id)`);
      expect((await authenticatedRequest('post', `/api/admin/users/${left.user_id}/resend-invite`)).status).toBe(200);
      expect(await ok(post(id, 'invites'))).toEqual({ sent: 0, refused: 0 });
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
      const result = { removed: { students: 3, staff: 3, classes: 3 }, kept: [] };
      expect(await ok(post(id, 'undo'))).toEqual(result);
      expect(await everything()).toMatchObject({ students: before.students, staff: before.staff, classes: before.classes, guardians: before.guardians });
      expect(await rows('SELECT name FROM students')).toEqual([{ name: 'Old Student' }]);
      const shown = await ok(call('get', `/batches/${id}`));
      expect(shown).toMatchObject({ status: 'undone', undoneAt: expect.any(String), invitesPending: 0, undone: result, summary: { created: { students: 3 } } });
      expect((await ok(call('get', ''))).batches.find((b) => b.batchId === id).summary.undone).toEqual({ removed: result.removed });
      await refused(post(id, 'undo'), 409, 'ALREADY_UNDONE');
      await refused(post(id, 'invites'), 409, 'NOT_APPLIED');
      // A deleted student is kept the way the product keeps one, and the lists can come in again.
      expect(await one("SELECT deleted_by, homeroom_teacher_id FROM students_all WHERE name = 'Omar Test'")).toEqual({ deleted_by: ADMIN_ID, homeroom_teacher_id: null });
      expect((await bringIn(lists())).applied.counts).toMatchObject({ students: { created: 3 }, staff: { created: 3 }, classes: { created: 3 } });
    });

    it('keeps whatever has been built on since, and says why', async () => {
      const { id } = await bringIn([text('staff.csv', [...STAFF, 'Lina Used,lina@example.test,Teacher,', 'Noor Quiet,noor@example.test,Teacher,']), text('students.csv', [...STUDENTS, 'Zayd Moved,6,,,,,,', 'Musa Here,7,,,,,,', 'Layla Parent,8,,,lp@example.test,,,', 'Dina Edited,8,,,,,,', 'Iman Gone,8,,,,,,']), text('classes.csv', [...CLASSES, 'French,6,Sara Example'])]);
      const cls = async (subject) => (await one('SELECT class_id FROM classes WHERE subject = $1', [subject])).class_id;
      const sid = async (name) => (await student(name)).student_id;
      const { assessment_id: test } = await one("INSERT INTO assessments (class_id, name) VALUES ($1, 'Quiz') RETURNING assessment_id", [await cls('Math A')]);
      await pool.query('INSERT INTO student_assessments (student_id, assessment_id, score) VALUES ($1, $2, 8)', [await sid('Omar Test'), test]);
      await pool.query('DELETE FROM class_students WHERE student_id = $1', [await sid('Zayd Moved')]);
      await pool.query("INSERT INTO general_attendance (student_id, school, attendance_date, status) VALUES ($1, $2, '2025-10-01', 'PRESENT')", [await sid('Musa Here'), SCHOOL]);
      await pool.query('UPDATE parent_students SET invited_at = NOW() WHERE student_id = $1', [await sid('Layla Parent')]);
      await pool.query("UPDATE students SET address = '1 Test Lane', last_modified_at = NOW() + INTERVAL '1 minute' WHERE name = 'Dina Edited'");
      await pool.query("UPDATE students SET deleted_at = NOW(), is_archived = TRUE WHERE name = 'Iman Gone'");
      await pool.query("UPDATE users SET last_login_at = NOW() WHERE email = 'lina@example.test'");

      const { removed, kept } = await ok(post(id, 'undo'));
      expect(kept).toEqual(expect.arrayContaining([
        { entity: 'student', name: 'Omar Test', reason: 'HAS_MARKS' }, { entity: 'student', name: 'Zayd Moved', reason: 'ENROLMENT_CHANGED' }, { entity: 'student', name: 'Musa Here', reason: 'HAS_ATTENDANCE' },
        { entity: 'student', name: 'Layla Parent', reason: 'CHANGED' }, { entity: 'student', name: 'Dina Edited', reason: 'CHANGED' },
        { entity: 'class', name: 'Grade 4 Math A', reason: 'HAS_MARKS' }, { entity: 'class', name: 'Grade 6 French', reason: 'ENROLMENT_CHANGED' },
        { entity: 'user', name: 'Amina Test', reason: 'HAS_STUDENTS' }, { entity: 'user', name: 'Sara Example', reason: 'HAS_STUDENTS' }, { entity: 'user', name: 'Lina Used', reason: 'HAS_SIGNED_IN' },
      ]));
      expect(kept).toHaveLength(10);
      expect(removed).toEqual({ students: 2, staff: 2, classes: 2 });
      expect(await one('SELECT score::int AS score FROM student_assessments')).toEqual({ score: 8 });
      expect((await rows('SELECT name FROM students ORDER BY name')).map((r) => r.name)).toEqual(['Dina Edited', 'Layla Parent', 'Musa Here', 'Omar Test', 'Zayd Moved']);
      expect((await ok(call('get', `/batches/${id}`))).undone.kept).toHaveLength(10);
    });

    it('keeps an account that was invited', async () => {
      const { id } = await bringIn([text('staff.csv', STAFF)]);
      await ok(post(id, 'invites'));
      expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 0, staff: 0, classes: 0 }, kept: ['Yusuf Sample', 'Sara Example', 'Amina Test'].map((name) => expect.objectContaining({ entity: 'user', reason: 'CHANGED', name: expect.any(String) })) });
    });

    it('a table nobody told it about counts too', async () => {
      const { id } = await bringIn([text('students.csv', STUDENTS)]);
      await pool.query('CREATE TABLE made_next_year (thing_id INT, pupil UUID REFERENCES students_all(student_id) ON DELETE CASCADE)');
      try {
        await pool.query('INSERT INTO made_next_year VALUES (1, $1)', [(await student('Hana Test')).student_id]);
        expect(await ok(post(id, 'undo'))).toEqual({ removed: { students: 2, staff: 0, classes: 0 }, kept: [{ entity: 'student', name: 'Hana Test', reason: 'CHANGED' }] });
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
    await apply(batch.batchId, { fillBlanks: true });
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
    const { id } = await bringIn(lists(), { fillBlanks: true });
    await pool.query("UPDATE import_batches SET created_at = NOW() - INTERVAL '40 days', applied_at = NOW() - INTERVAL '31 days'");
    await batches.clearOldRows();
    const kept = JSON.stringify(await rows('SELECT to_jsonb(b) AS b, (SELECT jsonb_agg(to_jsonb(s)) FROM import_sheets s WHERE s.batch_id = b.batch_id) AS s, (SELECT jsonb_agg(to_jsonb(r)) FROM import_records r WHERE r.batch_id = b.batch_id) AS r FROM import_batches b'));
    expect(kept).not.toMatch(/omar|rania|nobody|yusuf|example|416-555/i);
    expect((await ok(call('get', `/batches/${id}`))).summary).toMatchObject({ created: { students: 2 }, filled: 1, leftOut: { rows: 0 } });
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
      for (const kind of ['students', 'staff', 'classes']) expect({ kind, n: counts[kind].created }).toEqual({ kind, n: checked.counts[kind].create });
      for (const [kind, n] of Object.entries(expected)) expect({ kind, n: counts[kind].created }).toEqual({ kind, n });
      const undone = await ok(post(batch.batchId, 'undo'));
      expect(undone).toEqual({ removed: Object.fromEntries(['students', 'staff', 'classes'].map((kind) => [kind, counts[kind].created])), kept: [] });
    });

    it('staff and their classes together', async () => {
      const taught = text('people.csv', ['Name,Email,Role', 'Ms. Amal Testina,a@example.test,Teacher', 'Mr. Bilal Samplero,b@example.test,Teacher', 'Mrs. Dina Mockett,c@example.test,Teacher', 'Ms. Eman Fixton,d@example.test,Teacher']);
      const { applied } = await bringIn([taught, ...fixtures('classes.csv')]);
      expect(applied.counts.classes.created).toBe(32);
    });
  });

  it('1,000 students in 20 classes are checked, brought in and undone in reasonable time', async () => {
    const kids = ['Student Name,Grade,Date of Birth,Mother Name,Mother Email,Father Name,Father Email,Homeroom Teacher', ...Array.from({ length: 1000 }, (_, i) => `Test Person${i},${1 + (i % 8)},2016-0${1 + (i % 9)}-1${i % 9},Mother Person${i},m${i}@example.test,Father Person${i},f${i}@example.test,Ms. Test`)];
    const classes = ['Subject,Grade,Teacher', ...Array.from({ length: 20 }, (_, i) => `Subject ${String.fromCharCode(65 + i)},${1 + (i % 8)},Ms. Test`)];
    const took = {};
    const timed = async (what, work) => { const started = Date.now(); const out = await work(); took[what] = Date.now() - started; return out; };
    const batch = await timed('drop', () => drop([text('staff.csv', STAFF), text('students.csv', kids), text('classes.csv', classes)]));
    await timed('check', () => check(batch.batchId));
    expect((await timed('apply', () => ok(post(batch.batchId, 'apply')))).counts).toMatchObject({ students: { created: 1000 }, classes: { created: 20 } });
    expect((await timed('undo', () => ok(post(batch.batchId, 'undo')))).removed).toEqual({ students: 1000, staff: 3, classes: 20 });
    process.stderr.write(`\n[timing] 1,000 students: ${JSON.stringify(took)} ms\n`);
    expect(took.check + took.apply).toBeLessThan(20_000);
  }, 60_000);
});
