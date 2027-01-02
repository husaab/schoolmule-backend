// Parents' accounts, many at a time: a list of parents (/api/list-import), the
// parents on the student files (/api/admin/users/parents-on-file) and a parent
// added with their children. Made-up people only; the email provider is a stub.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/listImport/model', () => ({ askModel: jest.fn() }));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const standing = require('../../../services/schools/standing');
const { invalidateAll } = require('../../../services/access/accessStore');

const SCHOOL = 'ALHAADIACADEMY';
const OTHER = 'PLAYGROUND';
const TEACHER = { userId: '550e8400-e29b-41d4-a716-446655440001', email: 'plain@example.test', role: 'TEACHER', school: SCHOOL };

describe("Integration: parents' accounts", () => {
  let pool;
  let yearId;
  const env = { ...process.env };
  const ENV = ['LIST_IMPORT', 'OPENAI_API_KEY', 'PLATFORM_OWNER_EMAILS', 'SELF_SERVE_DAILY_INVITES'];

  beforeAll(() => { getApp(); pool = getTestPool(); });
  beforeEach(async () => {
    for (const name of ENV) delete process.env[name];
    process.env.LIST_IMPORT = 'on';
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    standing.refresh();
    invalidateAll();
    yearId = (await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [SCHOOL])).school_year_id;
  });
  afterAll(() => { for (const name of ENV) { if (env[name] === undefined) delete process.env[name]; else process.env[name] = env[name]; } });

  const rows = async (sql, params) => (await pool.query(sql, params)).rows;
  const one = async (sql, params) => (await rows(sql, params))[0];
  const ok = async (sending, status = 200) => {
    const res = await sending;
    expect({ status: res.status, body: res.body }).toMatchObject({ status, body: { status: 'success' } });
    return res.body.data;
  };
  const student = async (name, grade, more = {}) => {
    const values = { name, grade, school: SCHOOL, school_year_id: yearId, ...more };
    const keys = Object.keys(values);
    return (await one(`INSERT INTO students (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING student_id`, Object.values(values))).student_id;
  };
  const account = async (email, role = 'PARENT', { school = SCHOOL, password = 'hashed', archived = false, name = ['Known', 'Person'] } = {}) => (await one(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school, is_archived)
     VALUES (gen_random_uuid(), $1, 'Known Person', $4, $6, $7, $2, $3, true, true, $5) RETURNING user_id`, [email, school, role, password, archived, ...name])).user_id;
  /** Who is linked to whom: ["amina l@example.test Mother"] */
  const linked = async () => (await rows(`SELECT s.name || ' ' || u.email || ' ' || ps.relation AS line FROM parent_students ps JOIN students s USING (student_id) JOIN users u ON u.user_id = ps.parent_id ORDER BY 1`)).map((r) => r.line);
  const sentTo = () => mockSend.mock.calls.map(([mail]) => [mail.to].flat()[0]);

  const call = (method, url, body, who) => authenticatedRequest(method, `/api/list-import${url}`, who).send(body);
  const drop = async (lines, expected = 'parents') => {
    const req = authenticatedRequest('post', '/api/list-import/batches');
    if (expected) req.field('expected', expected);
    return ok(req.attach('files', Buffer.from(lines.join('\n')), 'list.csv'), 201);
  };
  const check = (id) => ok(call('post', `/batches/${id}/check`));
  const bringIn = async (lines) => {
    const { batchId } = await drop(lines);
    const { checkToken } = await check(batchId);
    return { id: batchId, applied: await ok(call('post', `/batches/${batchId}/apply`, { checkToken })) };
  };

  describe('a list of parents', () => {
    const LIST = ['Student Name,Grade,Mother Name,Mother Email,Mother Phone,Father Name,Father Email',
      'Amina Test,4,Mrs. Layla Test,l@example.test,416-555-0100,Sami Test,s@example.test', 'Omar Test,2,Layla Test,L@example.test,,,', 'Nobody Known,2,Huda Sample,h@example.test,,,'];

    it('makes one account for each parent, links their children and emails nobody until asked', async () => {
      await student('Amina Test', '4');
      await student('Omar Test', '2');
      const batch = await drop(LIST);
      expect(batch.sheets[0]).toMatchObject({ kind: 'parents', nameOrder: 'first_last' });
      expect(await check(batch.batchId)).toMatchObject({
        ready: true, counts: { students: { create: 0 }, parents: { create: 2, linked: 0, already: 0, problems: 1 } }, newParentsTotal: 2,
        newParents: [{ name: 'Layla Test', email: 'l@example.test', hasAccount: false, children: ['Amina Test', 'Omar Test'] }, { name: 'Sami Test', children: ['Amina Test'] }],
        problems: [{ row: 4, field: 'childName', code: 'CHILD_NOT_FOUND', value: 'Nobody Known', rowComesIn: false }],
      });
      const { id, applied } = await bringIn(LIST);
      expect(applied).toEqual({ counts: { students: { created: 0 }, staff: { created: 0 }, parents: { created: 2 }, classes: { created: 0 } }, invitesPending: 2 });
      expect(await linked()).toEqual(['Amina Test l@example.test Mother', 'Amina Test s@example.test Father', 'Omar Test l@example.test Mother']);
      expect(await rows("SELECT first_name, last_name, phone, role::text, password, is_verified_school FROM users WHERE email = 'l@example.test'"))
        .toEqual([{ first_name: 'Layla', last_name: 'Test', phone: '416-555-0100', role: 'PARENT', password: '!', is_verified_school: true }]);
      expect(mockSend).not.toHaveBeenCalled();

      expect(await ok(call('post', `/batches/${id}/invites`, { most: 1 }))).toEqual({ sent: 1, refused: 0, left: 1, full: false });
      expect(await ok(call('post', `/batches/${id}/invites`, { most: 1 }))).toEqual({ sent: 1, refused: 0, left: 0, full: false });
      expect(sentTo().sort()).toEqual(['l@example.test', 's@example.test']);

      // The same list again has nothing to do.
      const again = await drop(LIST);
      expect((await check(again.batchId)).counts.parents).toEqual({ create: 0, linked: 0, already: 2, problems: 1 });
    });

    it("links who has an account, keeps the file's other parent, and never touches another school or a student's login", async () => {
      await student('Amina Test', '4', { mother_name: 'Layla Test', mother_email: 'L@example.test', father_name: 'Sami Test', father_email: 's@example.test' });
      const known = await account('l@example.test', 'PARENT', { name: ['Layla', 'Test'] });
      await account('t@example.test', 'TEACHER');
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground') ON CONFLICT DO NOTHING");
      await account('away@example.test', 'PARENT', { school: OTHER });
      await account('kid@example.test', 'STUDENT');
      const { id, applied } = await bringIn(['Parent,Email,Child', 'Layla Test,l@example.test,Amina Test', 'Known Person,t@example.test,Amina Test', 'Away Person,away@example.test,Amina Test', 'Kid Person,kid@example.test,Amina Test']);
      expect(applied).toMatchObject({ counts: { parents: { created: 0 } }, linkedParents: 2, invitesPending: 0 });
      // The mother's row came from the file and keeps its relation; the father is on a row of his own, so he still gets the emails.
      expect(await linked()).toEqual(['Amina Test l@example.test Mother', 'Amina Test t@example.test Guardian']);
      expect(await rows('SELECT parent_email, source FROM parent_students WHERE parent_id IS NULL')).toEqual([{ parent_email: 's@example.test', source: 'file' }]);
      expect(await ok(call('get', `/batches/${id}`))).toMatchObject({ summary: { linkedParents: 2, leftOut: { rows: 2 } } });

      // Undone: nobody is linked any more, and the accounts that were there stay.
      expect(await ok(call('post', `/batches/${id}/undo`))).toEqual({ removed: { students: 0, staff: 0, parents: 2, classes: 0 }, kept: [], status: 'undone' });
      expect(await linked()).toEqual([]);
      expect(await one('SELECT password FROM users WHERE user_id = $1', [known])).toEqual({ password: 'hashed' });
      expect((await rows('SELECT parent_email FROM parent_students ORDER BY 1')).map((r) => r.parent_email)).toEqual(['L@example.test', 's@example.test']);
    });

    it('is undone: unused accounts go; one who has signed in stays with their child', async () => {
      await student('Amina Test', '4');
      const { id } = await bringIn(LIST.slice(0, 2));
      await pool.query("UPDATE users SET last_login_at = NOW() WHERE email = 's@example.test'");
      expect(await ok(call('post', `/batches/${id}/undo`))).toEqual({ removed: { students: 0, staff: 0, parents: 1, classes: 0 }, kept: [{ entity: 'user', name: 'Sami Test', reason: 'HAS_SIGNED_IN' }], status: 'undone' });
      expect(await linked()).toEqual(['Amina Test s@example.test Father']);
      expect(await one("SELECT count(*)::int AS n FROM users WHERE email = 'l@example.test'")).toEqual({ n: 0 });
    });

    it('comes in with the students it names, and both are undone together', async () => {
      const req = authenticatedRequest('post', '/api/list-import/batches').attach('files', Buffer.from('Student Name,Grade,Mother Email\nNew Child,3,l@example.test'), 'students.csv')
        .attach('files', Buffer.from('Parent,Email,Child\nLayla Test,l@example.test,New Child'), 'parents.csv');
      const { batchId, sheets } = await ok(req, 201);
      expect(sheets.map((s) => s.kind)).toEqual(['students', 'parents']);
      const { checkToken } = await check(batchId);
      expect(await ok(call('post', `/batches/${batchId}/apply`, { checkToken }))).toMatchObject({ counts: { students: { created: 1 }, parents: { created: 1 } } });
      expect(await linked()).toEqual(['New Child l@example.test Mother']);
      expect(await ok(call('post', `/batches/${batchId}/undo`))).toEqual({ removed: { students: 1, staff: 0, parents: 1, classes: 0 }, kept: [], status: 'undone' });
      expect(await rows("SELECT 1 FROM students WHERE name = 'New Child'")).toEqual([]);
    });

    it('a parent somebody linked to another child since is kept', async () => {
      await student('Amina Test', '4');
      const omar = await student('Omar Test', '2');
      const { id } = await bringIn(['Parent,Email,Child', 'Layla Test,l@example.test,Amina Test']);
      await pool.query("INSERT INTO parent_students (student_id, parent_id, relation, school) SELECT $1, user_id, 'Mother', $2 FROM users WHERE email = 'l@example.test'", [omar, SCHOOL]);
      expect(await ok(call('post', `/batches/${id}/undo`))).toMatchObject({ removed: { parents: 1 }, kept: [{ entity: 'user', name: 'Layla Test', reason: 'CHANGED' }] });
      expect(await linked()).toEqual(['Omar Test l@example.test Mother']);
    });

    it('an address the office took off a child stays off it, until somebody puts it back by hand', async () => {
      const amina = await student('Amina Test', '4', { mother_email: 'l@example.test' });
      await student('Omar Test', '2');
      await pool.query("INSERT INTO guardian_removals (student_id, email) VALUES ($1, 'l@example.test')", [amina]);
      const { id } = await bringIn(['Parent,Email,Children', 'Layla Test,l@example.test,Amina Test; Omar Test']);
      expect([await linked(), await rows('SELECT email FROM guardian_removals')]).toEqual([['Omar Test l@example.test Guardian'], [{ email: 'l@example.test' }]]);
      expect((await ok(call('get', `/batches/${id}`))).summary.makeSure).toMatchObject([{ code: 'PARENT_TAKEN_OFF', value: 'Layla Test' }]);

      await ok(authenticatedRequest('post', '/api/admin/users').send({ firstName: 'Layla', lastName: 'Test', email: 'l@example.test', role: 'PARENT', children: [{ studentId: amina, relation: 'Mother' }] }));
      expect([await linked(), await rows('SELECT 1 FROM guardian_removals')]).toEqual([['Amina Test l@example.test Mother', 'Omar Test l@example.test Guardian'], []]);
    });

    it('undone, a student who stays keeps the other parent on their file', async () => {
      const both = () => authenticatedRequest('post', '/api/list-import/batches').attach('files', Buffer.from('Student Name,Grade,Mother Email,Father Email\nNew Child,3,l@example.test,s@example.test'), 'students.csv')
        .attach('files', Buffer.from('Parent,Email,Child\nLayla Test,l@example.test,New Child'), 'parents.csv');
      const { batchId } = await ok(both(), 201);
      const { checkToken } = await check(batchId);
      await ok(call('post', `/batches/${batchId}/apply`, { checkToken }));
      await pool.query("UPDATE users SET last_login_at = NOW() WHERE email = 'l@example.test'");
      // She has signed in, so she stays, and so does her child. The father still gets the emails.
      expect(await ok(call('post', `/batches/${batchId}/undo`))).toMatchObject({ removed: { students: 0, parents: 0 } });
      expect(await linked()).toEqual(['New Child l@example.test Mother']);
      expect(await rows('SELECT parent_email FROM parent_students WHERE parent_id IS NULL')).toEqual([{ parent_email: 's@example.test' }]);
    });

    it('a kind nobody has is refused, and the place is free again', async () => {
      const res = await authenticatedRequest('post', '/api/list-import/batches').field('expected', 'dragons').attach('files', Buffer.from('Name,Grade\nA B,1'), 'x.csv');
      expect([res.status, res.body.code]).toEqual([400, 'BAD_KIND']);
      await drop(['Name,Grade', 'Amina Test,1'], null);
    });
  });

  describe('the parents on the student files', () => {
    const onFile = () => ok(authenticatedRequest('get', '/api/admin/users/parents-on-file'));
    const invite = async (emails) => (await ok(authenticatedRequest('post', '/api/admin/users/invite-parents').send({ emails }))).results.map((r) => `${r.email} ${r.status}`);

    it('lists everybody once with their children, and says who cannot be invited', async () => {
      const amina = await student('Amina Test', '4', { mother_name: 'Layla Test', mother_email: 'L@example.test', father_email: 'sami@example.test' });
      await student('Omar Test', '2', { mother_name: 'Layla Test', mother_email: 'l@example.test ', father_email: 'not an address' });
      await student('Sara Sample', '5');
      await student('Left School', '3', { mother_email: 'gone@example.test', is_archived: true });
      await pool.query("INSERT INTO guardian_removals (student_id, email) VALUES ($1, 'sami@example.test')", [amina]);
      const typed = await student('Dina Sample', '1', { mother_email: 'd@example.test', father_email: 'old@example.test' });
      await pool.query("INSERT INTO parent_students (student_id, parent_name, parent_email, relation, school, source) VALUES ($1, 'Aunt Huda', 'aunt@example.test', 'Aunt', $2, 'typed')", [typed, SCHOOL]);
      await account('d@example.test');
      await account('old@example.test', 'PARENT', { archived: true });
      expect(await onFile()).toEqual({
        studentsWithoutEmail: 1, invitesLeft: null,
        parents: [
          { email: 'aunt@example.test', name: 'Aunt Huda', hasAccount: false, blocked: null, children: [{ name: 'Dina Sample', grade: '1' }] },
          { email: 'd@example.test', name: 'd', hasAccount: true, blocked: null, children: [{ name: 'Dina Sample', grade: '1' }] },
          { email: 'l@example.test', name: 'Layla Test', hasAccount: false, blocked: null, children: expect.arrayContaining([{ name: 'Amina Test', grade: '4' }, { name: 'Omar Test', grade: '2' }]) },
          { email: 'old@example.test', name: 'old', hasAccount: false, blocked: 'CLOSED', children: [{ name: 'Dina Sample', grade: '1' }] },
        ],
      });
    });

    it('invites them once, links their children, and links who has an account without an email', async () => {
      await student('Amina Test', '4', { mother_name: 'Layla Test', mother_email: 'l@example.test', mother_number: '416-555-0100', father_email: 's@example.test' });
      await student('Omar Test', '2', { mother_name: 'Layla Test', mother_email: 'L@example.test' });
      await account('s@example.test');
      expect(await invite(['L@example.test', 's@example.test', 'stranger@example.test'])).toEqual(['l@example.test invited', 's@example.test linked', 'stranger@example.test skipped']);
      expect(await linked()).toEqual(['Amina Test l@example.test Mother', 'Amina Test s@example.test Father', 'Omar Test l@example.test Mother']);
      expect(sentTo()).toEqual(['l@example.test']);
      expect(await one("SELECT first_name, last_name, phone FROM users WHERE email = 'l@example.test'")).toEqual({ first_name: 'Layla', last_name: 'Test', phone: '416-555-0100' });
      expect(await invite(['l@example.test', 's@example.test'])).toEqual(['l@example.test skipped', 's@example.test skipped']);
      expect((await onFile()).parents).toEqual([]);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it("leaves out an address on somebody else's account, and a student's own", async () => {
      await student('Amina Test', '4', { mother_name: 'Huda Sample', mother_email: 't@example.test', father_name: 'Amina Test', father_email: 'kid@example.test', student_email: 'Kid@example.test' });
      await account('t@example.test');
      expect((await onFile()).parents.map((p) => `${p.email} ${p.blocked}`)).toEqual(['kid@example.test STUDENT', 't@example.test OTHER_NAME']);
      expect(await invite(['t@example.test', 'kid@example.test'])).toEqual(['t@example.test skipped', 'kid@example.test skipped']);
      expect([await linked(), sentTo()]).toEqual([[], []]);
    });

    it('two presses at once make each row and each link once', async () => {
      await student('Amina Test', '4', { mother_email: 'l@example.test', father_email: 's@example.test' });
      await account('l@example.test');
      await account('s@example.test');
      await Promise.all([invite(['l@example.test']), invite(['s@example.test']), invite(['l@example.test', 's@example.test'])]);
      expect(await linked()).toEqual(['Amina Test l@example.test Mother', 'Amina Test s@example.test Father']);
      expect(await one('SELECT count(*)::int AS n FROM parent_students')).toEqual({ n: 2 });
    });

    it('the account stays when its email could not be sent, and can be invited again from its row', async () => {
      await student('Amina Test', '4', { mother_name: 'Layla Test', mother_email: 'l@example.test' });
      mockSend.mockResolvedValueOnce({ data: null, error: { name: 'x', message: 'no' } });
      expect(await invite(['l@example.test'])).toEqual(['l@example.test not_sent']);
      const { user_id: id } = await one("SELECT user_id FROM users WHERE email = 'l@example.test'");
      await ok(authenticatedRequest('post', `/api/admin/users/${id}/resend-invite`));
      expect(sentTo()).toEqual(['l@example.test', 'l@example.test']);
    });

    it('for the office only, a few at a time, and as many as a trial school has left today', async () => {
      await student('Amina Test', '4', { mother_email: 'a@example.test', father_email: 'b@example.test' });
      for (const [method, url] of [['get', 'parents-on-file'], ['post', 'invite-parents']]) expect((await authenticatedRequest(method, `/api/admin/users/${url}`, TEACHER).send({ emails: ['a@example.test'] })).status).toBe(403);
      for (const emails of [undefined, [], 'a@example.test', [1], Array.from({ length: 11 }, (_, i) => `x${i}@example.test`)]) {
        expect((await authenticatedRequest('post', '/api/admin/users/invite-parents').send({ emails })).status).toBe(400);
      }
      process.env.SELF_SERVE_DAILY_INVITES = '1';
      await pool.query("UPDATE schools SET origin = 'self_serve', trial_ends_at = NOW() + INTERVAL '10 days' WHERE school_code = $1", [SCHOOL]);
      standing.refresh();
      expect((await onFile()).invitesLeft).toBe(1);
      expect(await invite(['a@example.test', 'b@example.test'])).toEqual(['a@example.test invited', 'b@example.test full']);
      expect(await linked()).toEqual(['Amina Test a@example.test Mother']);
    });
  });

  describe('a parent with their children, on the Users page', () => {
    const add = (body, who) => authenticatedRequest('post', '/api/admin/users', who).send({ firstName: 'Layla', lastName: 'Test', email: 'l@example.test', role: 'PARENT', ...body });

    it('makes the account, links the children and invites', async () => {
      const [amina, omar] = [await student('Amina Test', '4', { mother_email: 'l@example.test', father_email: 's@example.test' }), await student('Omar Test', '2')];
      const data = await ok(add({ phone: '416-555-0100', children: [{ studentId: amina, relation: 'Mother' }, { studentId: omar, relation: ' Mother ' }] }), 201);
      expect(data).toMatchObject({ email: 'l@example.test', role: 'PARENT', phone: '416-555-0100', inviteSent: true, invitePending: true });
      expect(await linked()).toEqual(['Amina Test l@example.test Mother', 'Omar Test l@example.test Mother']);
      // The father is still on Amina, as a row of his own.
      expect(await rows('SELECT parent_email FROM parent_students WHERE parent_id IS NULL')).toEqual([{ parent_email: 's@example.test' }]);
    });

    it('somebody who has an account here gets the children; anybody else with the address is refused', async () => {
      const amina = await student('Amina Test', '4');
      const children = [{ studentId: amina, relation: 'Mother' }];
      await account('l@example.test', 'PARENT', { name: ['Layla', 'Test'] });
      expect((await add({})).status).toBe(409);
      expect(await ok(add({ children }))).toMatchObject({ email: 'l@example.test', firstName: 'Layla', linkedExisting: true, inviteSent: false });
      await ok(add({ children })); // again: nothing twice
      expect(await linked()).toEqual(['Amina Test l@example.test Mother']);
      expect(mockSend).not.toHaveBeenCalled();
      await account('kid@example.test', 'STUDENT');
      expect((await add({ email: 'kid@example.test', children })).status).toBe(409);
    });

    it("a mistyped email never gives the children to whoever has it", async () => {
      const amina = await student('Amina Test', '4', { student_email: 'amina@example.test' });
      const children = [{ studentId: amina, relation: 'Mother' }];
      await account('l@example.test');
      const wrong = await add({ firstName: 'Huda', lastName: 'Sample', children });
      expect([wrong.status, wrong.body.message]).toEqual([409, `This email is on Known Person's account. If that is who you mean, link them with "Link an account" in Parent Relations.`]);
      const own = await add({ email: 'Amina@example.test', children });
      expect([own.status, own.body.message]).toEqual([409, "This is a student's own email. A parent needs theirs."]);
      expect([await linked(), await rows("SELECT 1 FROM users WHERE email = 'amina@example.test'")]).toEqual([[], []]);
    });

    it('refuses children who are not here, and children for anybody but a parent, and makes nothing', async () => {
      await pool.query("INSERT INTO schools (school_code, name) VALUES ('PLAYGROUND', 'Playground') ON CONFLICT DO NOTHING");
      const away = await student('Away Child', '4', { school: OTHER, school_year_id: null }).catch(() => '00000000-0000-4000-8000-000000000001');
      const amina = await student('Amina Test', '4');
      expect((await add({ children: [{ studentId: amina, relation: 'Mother' }, { studentId: away, relation: 'Mother' }] })).status).toBe(404);
      expect((await add({ role: 'TEACHER', children: [{ studentId: amina, relation: 'Mother' }] })).status).toBe(400);
      for (const children of ['x', [{}], [{ studentId: 'x', relation: 'Mother' }], [{ studentId: amina, relation: ' ' }]]) expect((await add({ children })).status).toBe(400);
      expect(await rows("SELECT 1 FROM users WHERE email = 'l@example.test'")).toEqual([]);
    });
  });
});
