// Bring in your lists: the drop, what is understood, and the admin's
// corrections (/api/list-import). The AI model is always a stub. Made-up people only.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));
jest.mock('../../../services/listImport/model', () => ({ askModel: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { askModel } = require('../../../services/listImport/model');
const { bufferOf } = require('../../fixtures/listImport');
const crafted = require('../../helpers/craftedWorkbooks');
const batches = require('../../../services/listImport/batches');
const standing = require('../../../services/schools/standing');
const logger = require('../../../logger');

const ADMIN_ID = '550e8400-e29b-41d4-a716-446655440000'; // authenticatedRequest's default account
const NOBODY = '00000000-0000-4000-8000-000000000001';
const SCHOOL = 'ALHAADIACADEMY';
const OTHER = 'PLAYGROUND';
const OTHER_ADMIN = { userId: '550e8400-e29b-41d4-a716-446655440077', email: 'other@example.test', school: OTHER };
const CLEAN = 'students-clean.csv';
const AI_ANSWER = {
  kind: 'students', headerRow: 1, valueMaps: { grade: [], gender: [], role: [] },
  columns: [{ index: 0, field: 'firstName', confidence: 0.9 }, { index: 1, field: 'lastName', confidence: 0.9 }, { index: 2, field: 'grade', confidence: 0.8 }, { index: 5, field: 'password', confidence: 1 }],
};

describe('Integration: bring in your lists', () => {
  let pool;
  const env = { ...process.env };
  const ENV = ['LIST_IMPORT', 'OPENAI_API_KEY', 'AI_USER_DAILY_REQUESTS', 'AI_TRIAL_SCHOOL_MONTHLY_TOKENS'];

  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(() => {
    for (const name of ENV) delete process.env[name];
    process.env.LIST_IMPORT = 'on';
    askModel.mockReset();
    standing.refresh();
  });
  afterAll(() => { for (const name of ENV) { if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; } });

  const call = (method, url, body, who) => authenticatedRequest(method, `/api/list-import${url}`, who).send(body);
  const drop = (files, who) => files.reduce((req, [content, name]) => req.attach('files', content, name), authenticatedRequest('post', '/api/list-import/batches', who));
  const fixtures = (...names) => names.map((name) => [bufferOf(name), name]);
  const text = (name, lines) => [Buffer.from(lines.join('\n')), name];
  const ok = async (sending, status = 200) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toMatchObject({ status, body: { status: 'success' } });
    return res.body.data;
  };
  const refused = async (sending, status, code, file) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toEqual({ status, body: { status: 'failed', code, message: expect.any(String), ...(file === undefined ? {} : { file }) } });
    return res.body.message;
  };
  const stored = async () => (await pool.query('SELECT s.*, b.school, b.status, b.school_year_id, b.created_by FROM import_sheets s JOIN import_batches b USING (batch_id) ORDER BY b.created_at, s.position')).rows;
  const usage = async () => (await pool.query("SELECT requests, input_tokens::int, output_tokens::int FROM ai_usage_daily WHERE feature = 'list_import'")).rows;
  const otherSchool = () => pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Maple Grove Academy') ON CONFLICT DO NOTHING");
  const sheetOf = async (...names) => { const batch = await ok(drop(fixtures(...names)), 201); return { batch, sheet: batch.sheets[0], url: `/batches/${batch.batchId}/sheets/${batch.sheets[0].sheetId}` }; };

  describe('who may', () => {
    const ROUTES = [['get', ''], ['post', '/batches'], ['get', `/batches/${NOBODY}`], ['patch', `/batches/${NOBODY}/sheets/${NOBODY}`], ['delete', `/batches/${NOBODY}`]];

    it('nobody where LIST_IMPORT is not exactly "on", and Get started says so', async () => {
      for (const value of [undefined, 'true', 'ON', '1']) {
        if (value === undefined) delete process.env.LIST_IMPORT; else process.env.LIST_IMPORT = value;
        // Every admin page asks whether there is such a tool: that is no error.
        for (const [method, url] of ROUTES) if (method === 'get' && !url) expect((await call(method, url)).body).toEqual({ status: 'success', data: { enabled: false } }); else await refused(call(method, url), 404, 'NOT_FOUND');
        for (const what of ['check', 'apply', 'invites', 'undo']) await refused(call('post', `/batches/${NOBODY}/${what}`), 404, 'NOT_FOUND');
        expect((await ok(authenticatedRequest('get', '/api/school-setup'))).features).toEqual({ listImport: false });
      }
      process.env.LIST_IMPORT = 'on';
      expect((await ok(authenticatedRequest('get', '/api/school-setup'))).features).toEqual({ listImport: true });
    });

    it('a full admin only: no teacher, parent, or office role with every setup permission', async () => {
      const { rows: [role] } = await pool.query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Office', $2) RETURNING role_id", [SCHOOL, ['school_setup', 'users', 'students']]);
      const { rows: [office] } = await pool.query(
        `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, staff_role_id)
         VALUES ('office@example.test', 'Test Office', '!', 'Test', 'Office', $1, 'ADMIN', true, true, $2) RETURNING user_id`, [SCHOOL, role.role_id]);
      const people = [
        { userId: office.user_id, email: 'office@example.test' },
        { userId: '550e8400-e29b-41d4-a716-446655440078', email: 'teacher@example.test', role: 'TEACHER' },
        { userId: '550e8400-e29b-41d4-a716-446655440079', email: 'parent@example.test', role: 'PARENT' },
      ];
      for (const who of people) for (const [method, url] of ROUTES) expect((await call(method, url, undefined, who)).status).toBe(403);
      expect(askModel).not.toHaveBeenCalled();
    });
  });

  describe('a drop', () => {
    it('is read, mapped by its headings when there is no AI, and kept as a draft', async () => {
      const batch = await ok(drop(fixtures(CLEAN)), 201);
      expect(batch).toEqual({
        batchId: expect.any(String), status: 'draft', createdAt: expect.any(String), appliedAt: null, undoneAt: null,
        schoolYear: { id: expect.any(String), label: '2025-2026' }, summary: { files: [CLEAN], rows: { students: 24, staff: 0, parents: 0, classes: 0 } }, sheets: [expect.any(Object)],
      });
      const [sheet] = batch.sheets;
      expect(Object.keys(sheet)).toEqual(['sheetId', 'fileName', 'sheetName', 'kind', 'kindSource', 'headerRow', 'skippedAbove', 'rowCount', 'columns', 'valueMaps', 'nameOrder', 'sampleRows', 'notes', 'fields']);
      expect(sheet.notes).toEqual([]);
      expect(sheet).toMatchObject({ fileName: CLEAN, sheetName: null, kind: 'students', kindSource: 'rules', headerRow: 1, rowCount: 24 });
      expect(sheet.columns[8]).toEqual({ index: 8, heading: 'Mother Email', type: 'email', filled: 24, distinct: 24, mappedTo: 'motherEmail', confidence: 0.9 });
      expect(sheet.valueMaps.gender).toEqual({ F: 'female', M: 'male' });
      expect(sheet.sampleRows).toHaveLength(5);
      expect(sheet.sampleRows[0].slice(0, 6)).toEqual(['Amina', 'Testman', 'JK', 'F', '2022-01-01', '999010000']);
      expect(sheet.fields.find((f) => f.field === 'grade')).toMatchObject({ label: 'Grade', required: true, values: expect.arrayContaining(['JK', '8']) });

      const [row] = await stored();
      expect(row).toMatchObject({ school: SCHOOL, created_by: ADMIN_ID, status: 'draft', row_count: 24, ai: { used: false, reason: 'NO_KEY' } });
      expect(row.rows).toHaveLength(25);
      const { rows: [year] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      expect(row.school_year_id).toBe(year.school_year_id);

      expect(await ok(call('get', `/batches/${batch.batchId}`))).toEqual(batch);
      expect(await ok(call('get', ''))).toEqual({ enabled: true, batches: [expect.objectContaining({ batchId: batch.batchId, status: 'draft', summary: batch.summary })] });
      // Nothing else was made.
      for (const table of ['students_all', 'classes']) expect((await pool.query(`SELECT count(*)::int AS n FROM ${table}`)).rows[0].n).toBe(0);
      expect(askModel).not.toHaveBeenCalled();
      expect(await usage()).toEqual([]);
    });

    it('with AI: asked once a sheet, counted, shown the first rows, and believed only for fields we have', async () => {
      process.env.OPENAI_API_KEY = 'test-key-not-real';
      askModel.mockResolvedValue({ ok: true, answer: AI_ANSWER, model: 'a-model', inputTokens: 900, cachedInputTokens: 100, outputTokens: 200, ms: 1500 });
      const batch = await ok(drop(fixtures(CLEAN, 'staff.csv', 'school-workbook.xlsx')), 201);
      expect(batch.sheets.map((s) => [s.fileName, s.sheetName])).toEqual([[CLEAN, null], ['staff.csv', null], ['school-workbook.xlsx', 'Enrolment'], ['school-workbook.xlsx', 'Teachers'], ['school-workbook.xlsx', 'Who teaches what']]);
      expect(askModel).toHaveBeenCalledTimes(5);
      expect(await usage()).toEqual([{ requests: 5, input_tokens: 4500, output_tokens: 1000 }]);
      expect(batch.sheets[0]).toMatchObject({ kind: 'students', kindSource: 'ai' });
      // Its "password" for the OEN column is dropped.
      expect([0, 1, 2, 5].map((i) => [batch.sheets[0].columns[i].mappedTo, batch.sheets[0].columns[i].confidence])).toEqual([['firstName', 0.9], ['lastName', 0.9], ['grade', 0.8], [null, null]]);
      expect((await stored())[0].ai).toEqual({ used: true, model: 'a-model', inputTokens: 900, cachedInputTokens: 100, outputTokens: 200, ms: 1500 });

      const [asked] = askModel.mock.calls.map(([question]) => JSON.parse(question.user));
      expect(asked).toMatchObject({ fileName: CLEAN, sheetName: null, headingRow: 1, rowCount: 24 });
      expect(asked.rows).toHaveLength(24);
      expect(asked.rows[0]).toEqual({ row: 2, cells: batch.sheets[0].sampleRows[0] });
    });

    it('when the model fails the rules do it, its tokens are still counted, and the sheet says why', async () => {
      process.env.OPENAI_API_KEY = 'test-key-not-real';
      askModel.mockResolvedValue({ ok: false, reason: 'BAD_ANSWER', model: 'a-model', inputTokens: 700, cachedInputTokens: 0, outputTokens: 50, ms: 900 });
      expect((await ok(drop(fixtures(CLEAN)), 201)).sheets[0]).toMatchObject({ kind: 'students', kindSource: 'rules' });
      expect((await stored())[0].ai).toMatchObject({ used: false, reason: 'BAD_ANSWER' });
      expect(await usage()).toEqual([{ requests: 1, input_tokens: 700, output_tokens: 50 }]);
    });

    it("a person's daily limit holds within one drop", async () => {
      process.env.OPENAI_API_KEY = 'test-key-not-real';
      process.env.AI_USER_DAILY_REQUESTS = '1';
      askModel.mockResolvedValue({ ok: true, answer: AI_ANSWER, model: 'a-model', inputTokens: 1, cachedInputTokens: 0, outputTokens: 1, ms: 1 });
      const batch = await ok(drop(fixtures(CLEAN, 'staff.csv')), 201);
      expect(batch.sheets.map((s) => s.kindSource)).toEqual(['ai', 'rules']);
      expect(batch.sheets[1].kind).toBe('staff');
      expect((await stored()).map((s) => s.ai.reason)).toEqual([undefined, 'AI_LIMIT_USER_DAILY']);
      expect(askModel).toHaveBeenCalledTimes(1);
    });

    it("a trial school's own cap applies", async () => {
      process.env.OPENAI_API_KEY = 'test-key-not-real';
      process.env.AI_TRIAL_SCHOOL_MONTHLY_TOKENS = '0';
      await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + INTERVAL '10 days' WHERE school_code = $1", [SCHOOL]);
      standing.refresh();
      expect((await ok(drop(fixtures(CLEAN)), 201)).sheets[0]).toMatchObject({ kind: 'students', kindSource: 'rules' });
      expect((await stored())[0].ai).toEqual({ used: false, reason: 'AI_LIMIT_SCHOOL_MONTHLY' });
      expect(askModel).not.toHaveBeenCalled();
    });

    it('refuses what it cannot read, says which file, and keeps nothing', async () => {
      const good = fixtures(CLEAN)[0];
      await refused(drop([]), 400, 'NO_FILES');
      expect(await refused(drop([good, text('list.pdf', ['%PDF-1.7'])]), 400, 'BAD_FILE_TYPE', 1)).not.toContain('list.pdf');
      expect(await refused(drop([good, text('fake.xlsx', ['Name,Grade'])]), 400, 'UNREADABLE_FILE', 1)).not.toContain('fake.xlsx');
      expect(await refused(drop([good, text('pdf.csv', ['%PDF-1.7'])]), 400, 'UNREADABLE_FILE', 1)).not.toContain('pdf.csv');
      expect(await refused(drop([good, text('blank.csv', ['', ',,'])]), 400, 'EMPTY_FILE', 1)).not.toContain('blank.csv');
      // Which of them it was, however many come after it.
      const big = [Buffer.alloc(2 * 1024 * 1024 + 1, 'a'), 'big.csv'];
      expect(await refused(drop([big]), 400, 'FILE_TOO_BIG', 0)).toContain('2 MB');
      await refused(drop([good, good, big, good, good]), 400, 'FILE_TOO_BIG', 2);
      await refused(drop([good, big, big, text('list.pdf', ['%PDF-1.7'])]), 400, 'FILE_TOO_BIG', 1);
      expect(await refused(drop([text('long.csv', ['Student Name,Grade', ...Array.from({ length: 1001 }, (_, i) => `Test Person${i},4`)])]), 400, 'TOO_MANY_ROWS', 0)).not.toContain('long.csv');
      await refused(drop(Array.from({ length: 7 }, (_, i) => text(`f${i}.csv`, ['Name,Grade', 'Test Person,4']))), 400, 'TOO_MANY_FILES');
      expect(await stored()).toEqual([]);
      expect((await pool.query('SELECT count(*)::int AS n FROM import_batches')).rows[0].n).toBe(0);
    });

    it('only so many rows of each kind in one drop, whatever sheets they are on, or later become', async () => {
      const list = (name, heading, n, row) => text(name, [heading, ...Array.from({ length: n }, (_, i) => row(i))]);
      const students = (name, n) => list(name, 'Student Name,Grade', n, (i) => `Test Person${i},4`);
      expect(await refused(drop([students('a.csv', 1000), students('b.csv', 1000), students('c.csv', 1)]), 400, 'TOO_MANY_ROWS')).toBe('These lists have 2,001 rows of students. Bring in up to 2,000 at a time.');
      expect(await refused(drop([list('staff.csv', 'Name,Email,Role', 301, (i) => `Test Person${i},p${i}@example.test,Teacher`)]), 400, 'TOO_MANY_ROWS')).toContain('301 rows of staff');
      expect(await refused(drop([list('classes.csv', 'Subject,Grade,Teacher', 501, (i) => `Math ${i},4,Ms. Hadley`)]), 400, 'TOO_MANY_ROWS')).toContain('501 rows of classes');
      expect(await stored()).toEqual([]);

      const batch = await ok(drop([students('a.csv', 1000), students('b.csv', 1000), list('other.csv', 'Item,Shelf', 5, (i) => `Box ${i},4`)]), 201);
      const url = `/batches/${batch.batchId}/sheets/${batch.sheets[2].sheetId}`;
      expect(batch.sheets.map((s) => s.kind)).toEqual(['students', 'students', 'unknown']);
      await refused(call('patch', url, { kind: 'students' }), 400, 'TOO_MANY_ROWS');
      expect((await ok(call('get', `/batches/${batch.batchId}`))).sheets[2].kind).toBe('unknown');
      await ok(call('patch', `/batches/${batch.batchId}/sheets/${batch.sheets[0].sheetId}`, { kind: 'skip' }));
      await ok(call('patch', url, { kind: 'students' }));
    });

    it('5 MB of rows in all, and nothing is kept of more', async () => {
      const heavy = (name) => text(name, ['Name,Notes', ...Array.from({ length: 900 }, (_, i) => `Test Person${i},${'n'.repeat(1900)}`)]);
      expect(await refused(drop([heavy('a.csv'), heavy('b.csv'), heavy('c.csv')]), 400, 'FILES_TOO_BIG')).toBe('These files hold more than we can read together. Bring in fewer at a time.');
      expect(await stored()).toEqual([]);
    });

    it('a school has one drop at a time; another school is not kept waiting, and a refused one is over', async () => {
      await otherSchool();
      const [mine, again, theirs] = await Promise.all([drop(fixtures(CLEAN)), drop(fixtures(CLEAN)), drop(fixtures(CLEAN), OTHER_ADMIN)]);
      expect([mine, again].map((r) => r.body.code ?? r.status).sort()).toEqual([201, 'DROP_IN_PROGRESS']);
      expect([mine, again].map((r) => r.status).sort()).toEqual([201, 409]);
      expect(theirs.status).toBe(201);
      await refused(drop([text('blank.csv', [''])]), 400, 'EMPTY_FILE', 0);
      await ok(drop(fixtures(CLEAN)), 201);
    });

    describe('whichever server reads it', () => {
      const elsewhere = async (busyUntil) => (await pool.query(
        `INSERT INTO import_batches (school, school_year_id, status, busy_until) SELECT school, school_year_id, 'reading', NOW() + $2::interval FROM school_years WHERE school = $1 AND is_active RETURNING batch_id`, [SCHOOL, busyUntil])).rows[0].batch_id;
      const all = async () => (await pool.query('SELECT batch_id, status, busy_until FROM import_batches')).rows;

      it("another server's drop holds the school's place, and is nothing to look at", async () => {
        const theirs = await elsewhere('1 minute');
        expect(await refused(drop(fixtures(CLEAN)), 409, 'DROP_IN_PROGRESS')).toBe('Your school is bringing in other files right now. Wait until they are read, then try again.');
        expect((await ok(call('get', ''))).batches).toEqual([]);
        for (const [method, url] of [['get', ''], ['delete', ''], ['post', '/check'], ['post', '/apply'], ['post', '/invites'], ['post', '/undo']]) await refused(call(method, `/batches/${theirs}${url}`), 404, 'NOT_FOUND');
        expect((await all()).map((b) => b.batch_id)).toEqual([theirs]);
        await otherSchool();
        await ok(drop(fixtures(CLEAN), OTHER_ADMIN), 201);
      });

      it('the place of a server that stopped is taken over once its time is up, and what it kept goes after 30 days', async () => {
        const stopped = await elsewhere('-1 second');
        const batch = await ok(drop(fixtures(CLEAN)), 201);
        expect(batch.batchId).not.toBe(stopped);
        expect(await all()).toEqual([{ batch_id: batch.batchId, status: 'draft', busy_until: null }]);
        await elsewhere('-1 second');
        await pool.query("UPDATE import_batches SET created_at = NOW() - INTERVAL '31 days' WHERE status = 'reading'");
        await batches.clearOldRows();
        expect((await all()).map((b) => b.status)).toEqual(['draft']);
      });

      it('one that took so long that another drop has its place keeps nothing, and leaves the other alone', async () => {
        process.env.OPENAI_API_KEY = 'test-key-not-real';
        askModel.mockImplementation(async () => { await pool.query("UPDATE import_batches SET batch_id = $1 WHERE status = 'reading'", [NOBODY]); return { ok: false, reason: 'TIMEOUT', ms: 1 }; });
        await refused(drop(fixtures(CLEAN)), 409, 'DROP_IN_PROGRESS');
        expect((await all()).map((b) => [b.batch_id, b.status])).toEqual([[NOBODY, 'reading']]);
        expect(await stored()).toEqual([]);
      });

      it('one that is refused or breaks gives its place back', async () => {
        await refused(drop([text('blank.csv', [''])]), 400, 'EMPTY_FILE', 0);
        await pool.query("CREATE FUNCTION no_sheet() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no'; END $$; CREATE TRIGGER no_sheet BEFORE INSERT ON import_sheets FOR EACH ROW EXECUTE FUNCTION no_sheet()");
        try { await refused(drop(fixtures(CLEAN)), 500, 'SERVER_ERROR'); } finally { await pool.query('DROP TRIGGER no_sheet ON import_sheets; DROP FUNCTION no_sheet()'); }
        expect(await all()).toEqual([]);
      });
    });

    it('a .csv from an Arabic Windows is read; one whose encoding nobody can tell carries a note', async () => {
      const arabic = Buffer.from([...Buffer.from('Student Name,Grade\n'), 0xe3, 0xcd, 0xe3, 0xcf, 0x20, 0xda, 0xe1, 0xed, ...Buffer.from(',4')]);
      const polish = Buffer.from('Student Name,Grade\nPaw\xb3owski Test,4', 'latin1');
      const batch = await ok(drop([[arabic, 'a.csv'], [polish, 'b.csv']]), 201);
      expect(batch.sheets.map((s) => s.sampleRows)[0]).toEqual([['محمد علي', '4']]);
      const note = { code: 'ENCODING_UNSURE', message: 'Some names may not have been read correctly. Save the file as .xlsx or UTF-8 and bring it in again.' };
      expect(batch.sheets.map((s) => s.notes)).toEqual([[], [note]]);
      expect(await ok(call('post', `/batches/${batch.batchId}/check`))).toMatchObject({ ready: true, counts: { students: { create: 2 } }, problems: [{ ...note, sheetId: batch.sheets[1].sheetId, row: null, rowComesIn: true }] });
    });

    it('takes 1,000 rows under a title, and a file of exactly 2 MB', async () => {
      const rows = ['Maple Grove Academy', '', 'Student Name,Grade', ...Array.from({ length: 1000 }, (_, i) => `Test Person${i},4`)];
      expect((await ok(drop([text('long.csv', rows)]), 201)).sheets[0]).toMatchObject({ rowCount: 1000, headerRow: 3, skippedAbove: 1 });
      const padded = Buffer.alloc(2 * 1024 * 1024, '\n');
      padded.write('Student Name,Grade\nTest Person,4\n');
      expect((await ok(drop([[padded, 'full.csv']]), 201)).sheets[0]).toMatchObject({ rowCount: 1 });
    });

    it('lists the latest 20, newest first', async () => {
      const { rows: [{ school_year_id: year }] } = await pool.query('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      await pool.query(`INSERT INTO import_batches (school, school_year_id, summary, created_at)
        SELECT $1, $2, jsonb_build_object('n', n), NOW() - make_interval(hours => n) FROM generate_series(1, 25) n`, [SCHOOL, year]);
      const { batches: listed } = await ok(call('get', ''));
      expect(listed.map((b) => b.summary.n)).toEqual(Array.from({ length: 20 }, (_, i) => i + 1));
    });
  });

  describe("the admin's corrections", () => {
    const by = (sheet) => Object.fromEntries(sheet.columns.map((c) => [c.index, c.mappedTo]));

    it('where a column goes, with its values read again', async () => {
      const { sheet, url } = await sheetOf('private-in-odd-places.csv');
      expect(by(sheet)).toEqual({ 0: 'name', 1: null, 2: 'grade', 3: null, 4: null });
      let [changed] = (await ok(call('patch', url, { mapping: { 1: 'healthCardNumber', 3: 'medicalNotes' } }))).sheets;
      expect(by(changed)).toEqual({ 0: 'name', 1: 'healthCardNumber', 2: 'grade', 3: 'medicalNotes', 4: null });
      expect(changed).toMatchObject({ kindSource: 'rules', valueMaps: { grade: { '4A': '4', '5B': '5' } } });
      expect(changed.columns[1].confidence).toBe(1);
      [changed] = (await ok(call('patch', url, { mapping: { 2: null } }))).sheets;
      expect(by(changed)[2]).toBe(null);
      expect(changed.valueMaps).toEqual({});
    });

    it('what a value means, kept through later changes', async () => {
      const { url } = await sheetOf(CLEAN);
      let [sheet] = (await ok(call('patch', url, { valueMaps: { grade: { JK: 'SK', 8: null } } }))).sheets;
      expect(sheet.valueMaps.grade).toMatchObject({ JK: 'SK', 8: null, 7: '7' });
      [sheet] = (await ok(call('patch', url, { mapping: { 5: null } }))).sheets;
      expect(sheet.valueMaps.grade).toMatchObject({ JK: 'SK', 8: null, 7: '7' });
    });

    it('how the names are written, where one column holds them', async () => {
      const { sheet, url } = await sheetOf('students-messy.csv');
      expect(sheet.nameOrder).toBe('last_first'); // "Testman, Amina"
      const [changed] = (await ok(call('patch', url, { nameOrder: 'first_last' }))).sheets;
      expect(changed.nameOrder).toBe('first_last');
      expect((await ok(call('patch', url, { mapping: { 11: null } }))).sheets[0].nameOrder).toBe('first_last'); // kept through other changes
      expect((await ok(call('patch', url, { mapping: { 1: null } }))).sheets[0].nameOrder).toBe(null);
      await refused(call('patch', url, { nameOrder: 'first_last' }), 400, 'BAD_NAME_ORDER');
      const staff = await sheetOf('staff.csv');
      expect(staff.sheet.nameOrder).toBe('first_last');
      expect((await ok(call('patch', staff.url, { nameOrder: 'last_first' }))).sheets[0].nameOrder).toBe('last_first');
      const classes = await sheetOf('classes.csv');
      await refused(call('patch', classes.url, { nameOrder: 'last_first' }), 400, 'BAD_NAME_ORDER');
      const halves = await sheetOf(CLEAN); // first and last name apart
      expect(halves.sheet.nameOrder).toBe(null);
    });

    it('what the list is: mapped again for its new kind, and back again after Skip', async () => {
      const { sheet, url } = await sheetOf('staff.csv');
      expect(sheet).toMatchObject({ kind: 'staff', kindSource: 'rules' });
      const skipped = await ok(call('patch', url, { kind: 'skip' }));
      expect(skipped.sheets[0]).toMatchObject({ kind: 'skip', kindSource: 'admin', fields: [] });
      expect(skipped.summary.rows).toEqual({ students: 0, staff: 0, parents: 0, classes: 0 });
      const back = await ok(call('patch', url, { kind: 'staff' }));
      expect(by(back.sheets[0])).toEqual(by(sheet));
      expect(back.summary.rows.staff).toBe(8);
      const [other] = (await ok(call('patch', url, { kind: 'classes' }))).sheets;
      expect(Object.values(by(other)).filter(Boolean).every((f) => ['subject', 'grade', 'teacher', 'section'].includes(f))).toBe(true);
    });

    it('which row holds the headings', async () => {
      const { sheet, url } = await sheetOf(CLEAN);
      const [none] = (await ok(call('patch', url, { headerRow: 0 }))).sheets;
      expect(none).toMatchObject({ headerRow: 0, rowCount: 25 });
      expect(none.columns[0].heading).toBe(null);
      expect(by(none)).toEqual(by(sheet)); // the columns are where they were
      const [again] = (await ok(call('patch', url, { headerRow: 1 }))).sheets;
      expect(again.columns.map((c) => c.heading)).toEqual(sheet.columns.map((c) => c.heading));
    });

    it('refuses what makes no sense, and changes nothing', async () => {
      const { batch, url } = await sheetOf(CLEAN);
      const CASES = [
        [{}, 'NOTHING_TO_CHANGE'], [{ kind: 'families' }, 'BAD_KIND'], [{ headerRow: 99 }, 'BAD_HEADING_ROW'], [{ headerRow: '1' }, 'BAD_HEADING_ROW'], [{ headerRow: -1 }, 'BAD_HEADING_ROW'],
        [{ mapping: { 77: 'name' } }, 'BAD_MAPPING'], [{ mapping: { 0: 'password' } }, 'BAD_MAPPING'], [{ mapping: { 0: 7 } }, 'BAD_MAPPING'], [{ mapping: ['name'] }, 'BAD_MAPPING'], [{ mapping: 'name' }, 'BAD_MAPPING'],
        [{ mapping: { 6: 'motherEmail' } }, 'FIELD_TWICE'], [{ valueMaps: { grade: { JK: '13' } } }, 'BAD_VALUES'], [{ valueMaps: { grade: { Owls: '4' } } }, 'BAD_VALUES'],
        [{ valueMaps: { role: { JK: 'ADMIN' } } }, 'BAD_VALUES'], [{ valueMaps: { constructor: {} } }, 'BAD_VALUES'], [{ valueMaps: null }, 'BAD_VALUES'], [{ kind: 'skip', mapping: { 0: 'name' } }, 'BAD_MAPPING'],
        [{ nameOrder: 'sideways' }, 'BAD_NAME_ORDER'], [{ nameOrder: 'last_first' }, 'BAD_NAME_ORDER'],
      ];
      for (const [body, code] of CASES) await refused(call('patch', url, body), 400, code);
      expect(await ok(call('get', `/batches/${batch.batchId}`))).toEqual(batch);
      await refused(call('patch', `/batches/${batch.batchId}/sheets/${NOBODY}`, { kind: 'skip' }), 404, 'NOT_FOUND');
    });
  });

  it("another school's import isn't there", async () => {
    await otherSchool();
    const { batch, url } = await sheetOf(CLEAN);
    await refused(call('get', `/batches/${batch.batchId}`, undefined, OTHER_ADMIN), 404, 'NOT_FOUND');
    await refused(call('patch', url, { kind: 'skip' }, OTHER_ADMIN), 404, 'NOT_FOUND');
    await refused(call('delete', `/batches/${batch.batchId}`, undefined, OTHER_ADMIN), 404, 'NOT_FOUND');
    expect((await ok(call('get', '', undefined, OTHER_ADMIN))).batches).toEqual([]);
    await expect(batches.loadBatch(OTHER, batch.batchId)).rejects.toMatchObject({ status: 404 });
    // A sheet can't be reached through one's own batch either.
    const own = await ok(drop(fixtures('staff.csv'), OTHER_ADMIN), 201);
    await refused(call('patch', `/batches/${own.batchId}/sheets/${batch.sheets[0].sheetId}`, { kind: 'skip' }, OTHER_ADMIN), 404, 'NOT_FOUND');
    expect(await ok(call('get', `/batches/${batch.batchId}`))).toEqual(batch);
    for (const id of ['nonsense', NOBODY]) await refused(call('get', `/batches/${id}`), 404, 'NOT_FOUND');
  });

  it('a draft can be deleted; an applied import can be neither deleted nor changed', async () => {
    const { batch, url } = await sheetOf(CLEAN);
    await pool.query("UPDATE import_batches SET status = 'applied' WHERE batch_id = $1", [batch.batchId]);
    await refused(call('delete', `/batches/${batch.batchId}`), 409, 'NOT_A_DRAFT');
    await refused(call('patch', url, { kind: 'skip' }), 409, 'NOT_A_DRAFT');
    await pool.query("UPDATE import_batches SET status = 'draft' WHERE batch_id = $1", [batch.batchId]);
    expect(await ok(call('delete', `/batches/${batch.batchId}`))).toEqual({ batchId: batch.batchId });
    await refused(call('get', `/batches/${batch.batchId}`), 404, 'NOT_FOUND');
    expect(await stored()).toEqual([]);
  });

  it('showing a draft reads none of its rows, and checking it none of a sheet that is skipped', async () => {
    const { batch, url } = await sheetOf(CLEAN);
    await pool.query("UPDATE import_sheets SET rows = '\"not read\"'");
    expect((await ok(call('get', `/batches/${batch.batchId}`))).sheets[0].sampleRows).toEqual(batch.sheets[0].sampleRows);
    await pool.query("UPDATE import_sheets SET kind = 'skip'");
    const { sheets: [sheet] } = await batches.loadBatch(SCHOOL, batch.batchId);
    expect([sheet.cleared, 'rows' in sheet]).toEqual([false, false]);
    expect(await ok(call('post', `/batches/${batch.batchId}/check`))).toMatchObject({ ready: true, problems: [] });
    // Once they are gone the draft can't be checked, whatever is on it.
    await pool.query('UPDATE import_sheets SET rows = NULL');
    await refused(call('post', `/batches/${batch.batchId}/check`), 409, 'EXPIRED');
    await refused(call('patch', url, { kind: 'students' }), 409, 'EXPIRED');
  });

  it('the rows shown follow the heading row', async () => {
    const { sheet, url } = await sheetOf(CLEAN);
    const [moved] = (await ok(call('patch', url, { headerRow: 0 }))).sheets;
    expect(moved.sampleRows.slice(1)).toEqual(sheet.sampleRows.slice(0, 4));
  });

  it('loadBatch gives the sheets with every row, for checking and applying', async () => {
    const { batch } = await sheetOf('students-messy.csv');
    const loaded = await batches.loadBatch(SCHOOL, batch.batchId);
    expect(loaded).toMatchObject({ batchId: batch.batchId, school: SCHOOL, schoolYearId: expect.any(String), createdBy: ADMIN_ID, status: 'draft' });
    const [sheet] = loaded.sheets;
    expect(sheet).toMatchObject({ kind: 'students', headerRow: 4, mapping: { 1: 'name', 2: 'grade', 5: 'motherPhone' }, valueMaps: { grade: { 'Sr. K': 'SK' } } });
    expect(sheet.rows[4].slice(1, 3)).toEqual(['Testman, Amina', 'JK']); // row 5 of the file
  });

  it('an error of the database, which can quote a row, is logged without it', async () => {
    const said = [];
    const spy = jest.spyOn(logger, 'error').mockImplementation((...args) => { said.push(...args); });
    await pool.query("CREATE FUNCTION tell() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused' USING DETAIL = NEW.rows::text; END $$; CREATE TRIGGER tell BEFORE INSERT ON import_sheets FOR EACH ROW EXECUTE FUNCTION tell()");
    try { await refused(drop(fixtures(CLEAN)), 500, 'SERVER_ERROR'); } finally { await pool.query('DROP TRIGGER tell ON import_sheets; DROP FUNCTION tell()'); spy.mockRestore(); }
    expect(said[0].err).toMatchObject({ message: 'refused', stack: expect.any(String) });
    expect(JSON.stringify(said)).not.toMatch(/Testman|example\.test/);
  });

  it('after 30 days nothing from the files is left, and an unfinished draft goes', async () => {
    const csv = text('Sara Malik class.csv', ['Student,Omar Haddad,Grade,Mother Email', 'Lina Test,x,Owls,l@example.test', 'Adam Test,y,4A,a@example.test']);
    const done = await ok(drop([csv]), 201);
    await ok(call('patch', `/batches/${done.batchId}/sheets/${done.sheets[0].sheetId}`, { valueMaps: { grade: { Owls: '5' } } }));
    const [draft, fresh] = [await sheetOf(CLEAN), await sheetOf(CLEAN)];
    await pool.query("UPDATE import_batches SET created_at = NOW() - INTERVAL '31 days' WHERE batch_id = ANY($1)", [[done.batchId, draft.batch.batchId]]);
    await pool.query("UPDATE import_batches SET status = 'applied' WHERE batch_id = $1", [done.batchId]);
    expect(await batches.clearOldRows()).toEqual({ drafts: 1, sheets: 1 });

    const kept = (await pool.query('SELECT to_jsonb(b) || jsonb_build_object(\'sheets\', (SELECT jsonb_agg(to_jsonb(s)) FROM import_sheets s WHERE s.batch_id = b.batch_id)) AS all FROM import_batches b WHERE batch_id = $1', [done.batchId])).rows[0].all;
    expect(JSON.stringify(kept)).not.toMatch(/sara|malik|omar|haddad|lina|adam|owls|example/i);
    expect(kept).toMatchObject({ summary: { files: ['list.csv'], rows: { students: 2 } }, sheets: [{ rows: null, file_name: 'list.csv', sheet_name: null, mapping: { 0: 'name', 2: 'grade', 3: 'motherEmail' }, value_maps: {} }] });
    expect((await ok(call('get', `/batches/${done.batchId}`))).sheets[0]).toMatchObject({ rowCount: 2, sampleRows: [] });
    await refused(call('get', `/batches/${draft.batch.batchId}`), 404, 'NOT_FOUND');
    expect((await batches.loadBatch(SCHOOL, fresh.batch.batchId)).sheets[0].rows).toHaveLength(25);
    expect(await batches.clearOldRows()).toEqual({ drafts: 0, sheets: 0 });
  });

  it('a school keeps five unfinished imports, however they are dropped', async () => {
    for (let i = 0; i < 4; i += 1) await sheetOf('staff.csv');
    const atOnce = await Promise.all([drop(fixtures('staff.csv')), drop(fixtures('staff.csv')), drop(fixtures('staff.csv'))]);
    expect(atOnce.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    await refused(drop(fixtures('staff.csv')), 409, 'TOO_MANY_DRAFTS');
    const { batches: listed } = await ok(call('get', ''));
    expect(listed).toHaveLength(5);
    await ok(call('delete', `/batches/${listed.at(-1).batchId}`));
    await ok(drop(fixtures('staff.csv')), 201);
    // Another school has five of its own, and a finished import doesn't count.
    await otherSchool();
    await ok(drop(fixtures('staff.csv'), OTHER_ADMIN), 201);
    await pool.query("UPDATE import_batches SET status = 'applied' WHERE school = $1", [SCHOOL]);
    await ok(drop(fixtures('staff.csv')), 201);
  });

  it('a file made to take the server down is read or refused, and the next request is answered', async () => {
    for (const [what, make] of Object.entries(crafted.RANGES)) expect({ what, status: (await drop([[await make(), 'a.xlsx']])).status }).toEqual({ what, status: 201 });
    await refused(drop([[await crafted.bombBehindZip64(60), 'a.xlsx']]), 409, 'TOO_MANY_DRAFTS'); // refused before it is opened
    await pool.query('DELETE FROM import_batches');
    await refused(drop([[await crafted.bombBehindZip64(60), 'a.xlsx']]), 400, 'UNREADABLE_FILE', 0);
    await refused(drop([[await crafted.bomb(60), 'a.xlsx']]), 400, 'FILE_TOO_BIG', 0);
    await ok(call('get', ''));
  });

  it('the migration can be run on a database that already has it, twice', async () => {
    const sql = fs.readFileSync(path.join(__dirname, '../../../database/migrations/list_import_migration.sql'), 'utf8');
    const { batch } = await sheetOf(CLEAN);
    await pool.query(sql);
    await pool.query(sql);
    expect((await ok(call('get', `/batches/${batch.batchId}`))).batchId).toBe(batch.batchId);
    const { rows } = await pool.query("SELECT relname FROM pg_class WHERE relname IN ('import_batches', 'import_sheets', 'import_records') AND relrowsecurity ORDER BY 1");
    expect(rows.map((r) => r.relname)).toEqual(['import_batches', 'import_records', 'import_sheets']);
  });
});
