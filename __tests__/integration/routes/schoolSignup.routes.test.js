// Starting a school from the website: /api/public/school-signup. Nothing may be
// made for an address nobody proved, and a code or ticket may never show up
// where the person can't already see it. Made-up people and schools only.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/google/googleSignIn', () => {
  const actual = jest.requireActual('../../../services/google/googleSignIn');
  return { ...actual, verifySignInCode: jest.fn() };
});
const mockPushes = jest.fn();
jest.mock('../../../services/push/expoClient', () => ({
  ...jest.requireActual('../../../services/push/expoClient'),
  sendBatch: (...args) => mockPushes(...args),
}));

const request = require('supertest');
const jwt = require('jsonwebtoken');
const bcrypt = require('bcrypt');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const logger = require('../../../logger');
const nameCache = require('../../../services/schools/nameCache');
const { checkLinkName } = require('../../../services/schools/schools');
const { verifySignInCode, GoogleSignInError } = require('../../../services/google/googleSignIn');
const { hashCode, signupFor, startWithCode } = require('../../../services/schoolSignup/signups');
const { signTicket } = require('../../../services/schoolSignup/ticket');
const db = require('../../../config/database');
const { createSchoolFromSignup } = require('../../../services/schoolSignup/create');
const adminUserQueries = require('../../../queries/adminUser.queries');
const { settled } = require('../../../controllers/schoolSignup.controller');

const BASE = '/api/public/school-signup';
const FOUNDER = 'founder@example.test';
const OWNER = 'owner@example.test';
const NO_SUCH_ID = '7d9f1c1e-0000-4000-8000-000000000001';
const PASSWORD = 'quiet Lantern 47';
const SCHOOL = {
  schoolName: 'Maple Grove Academy', linkName: 'maplegrove', grades: ['2', 'JK', '1'], sizeBand: '50_150', acceptTerms: true, password: PASSWORD,
};

// A second school in one test: every school needs a name of its own.
const another = (linkName) => ({ ...SCHOOL, linkName, schoolName: `Test ${linkName}` });

describe('Integration: starting a school from the website', () => {
  let app, pool, network;
  let networks = 0;
  const answers = []; // every answer of a test, for the leak check
  const env = { ...process.env };

  beforeAll(() => {
    app = getApp();
    pool = getTestPool();
  });
  beforeEach(() => {
    process.env.SELF_SERVE_SIGNUP = 'on';
    process.env.PLATFORM_OWNER_EMAILS = OWNER;
    delete process.env.SELF_SERVE_MAX_SCHOOLS_PER_DAY;
    delete process.env.SELF_SERVE_MAX_CODES_PER_DAY;
    networks += 1;
    network = `198.51.100.${networks}`; // the limiters' counters live for the whole file
    answers.length = 0;
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    mockPushes.mockReset().mockResolvedValue([]);
    verifySignInCode.mockReset();
  });
  afterEach(() => nameCache.clear());
  afterAll(() => {
    for (const key of ['SELF_SERVE_SIGNUP', 'PLATFORM_OWNER_EMAILS', 'SELF_SERVE_MAX_SCHOOLS_PER_DAY', 'SELF_SERVE_MAX_CODES_PER_DAY']) {
      if (env[key] === undefined) delete process.env[key]; else process.env[key] = env[key];
    }
  });

  const call = async (method, path, body, from = network) => {
    const res = await request(app)[method](`${BASE}${path}`).set('X-Forwarded-For', from)
      // A browser may still carry an old session: these routes must not look at it.
      .set('Authorization', 'Bearer an-old-session')
      .send(body);
    await settled(); // the emails that go out after the answer
    answers.push({ path, status: res.status, body: res.body });
    expect(res.status).not.toBe(401);
    if (res.status >= 400) {
      expect(res.body).toMatchObject({ status: 'failed', code: expect.any(String), message: expect.any(String) });
    }
    return res;
  };
  const post = (path, body, from) => call('post', path, body, from);
  const isOpen = async () => (await call('get', '/status')).body.data;

  const emailsTo = (address) => mockSend.mock.calls.map(([payload]) => payload).filter((p) => [].concat(p.to).includes(address));
  const codeIn = (payload) => />(\d{6})</.exec(payload.html)[1];
  const refusal = (res) => ({ status: res.status, code: res.body.code });
  const rowsOf = async (sql, params) => (await pool.query(sql, params)).rows;
  const signIn = (password, email = FOUNDER) => request(app).post('/api/auth/login').set('X-Forwarded-For', network).send({ email, password });
  const signupRow = async (id) => (await rowsOf('SELECT * FROM school_signups WHERE signup_id = $1', [id]))[0];
  const schoolsCalled = async (code) => (await rowsOf('SELECT count(*)::int AS n FROM schools WHERE school_code::text = $1', [code]))[0].n;
  const accountsOf = async (email) => (await rowsOf('SELECT count(*)::int AS n FROM users WHERE lower(email) = lower($1)', [email]))[0].n;
  const labels = async () => (await rowsOf('SELECT unnest(enum_range(NULL::school))::text AS label')).map((r) => r.label);
  // As if the last email to every address went out this long ago.
  const waitFor = (interval) => pool.query('UPDATE school_signups SET last_sent_at = last_sent_at - $1::interval', [interval]);
  const addAccount = (email, school = 'ALHAADIACADEMY') => pool.query(
    `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ($1, 'Test Person', 'hashed', 'Test', 'Person', $2, 'TEACHER', true, true)`, [email, school]);

  const askForCode = async (email = FOUNDER, from = network) => {
    const res = await post('/code', { fullName: 'Test Founder', email, website: '' }, from);
    expect(res.status).toBe(200);
    return { signupId: res.body.data.signupId, code: codeIn(emailsTo(email.toLowerCase()).at(-1)) };
  };
  const prove = async (email = FOUNDER, from = network) => {
    const res = await post('/verify', await askForCode(email, from), from);
    expect(res.status).toBe(200);
    return res.body.data.ticket;
  };
  // Another server: its own copy of the code, so nothing in memory is shared.
  const anotherServer = () => {
    let other;
    jest.isolateModules(() => {
      other = { ...require('../../../services/schoolSignup/create'), ...require('../../../services/schoolSignup/signups') };
    });
    return other;
  };
  /** Two servers each make a school at the same moment. -> what the one that lost was told */
  const onTwoServers = async (requests) => {
    const servers = [createSchoolFromSignup, anotherServer().createSchoolFromSignup];
    const both = await Promise.allSettled(requests.map(([ticket, linkName], i) => signupFor(ticket)
      .then((signup) => servers[i]({ signup, ...another(linkName), ip: network }))));
    expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
    expect(await rowsOf("SELECT 1 FROM schools WHERE origin = 'self_serve'")).toHaveLength(1);
    expect(await rowsOf("SELECT 1 FROM users WHERE role = 'ADMIN'")).toHaveLength(1);
    const { status, code, data } = both.find((r) => r.status === 'rejected').reason;
    return { status, code, ...(data && { data }) };
  };

  /** Presses "Create my school", and does `meanwhile` after every check before the transaction has passed. */
  const pressWhile = async (ticket, meanwhile) => {
    const holder = await pool.connect();
    try {
      await holder.query("SELECT pg_advisory_lock(hashtext('schools.signup_position'))");
      const answered = post('/school', { ...SCHOOL, ticket });
      const waiting = `SELECT 1 FROM pg_locks WHERE locktype = 'advisory' AND NOT granted
                         AND database = (SELECT oid FROM pg_database WHERE datname = current_database())`;
      while (!(await rowsOf(waiting)).length) await new Promise((resolve) => { setTimeout(resolve, 10); });
      await meanwhile();
      await holder.query('SELECT pg_advisory_unlock_all()');
      return await answered;
    } finally {
      await holder.query('SELECT pg_advisory_unlock_all()');
      holder.release();
    }
  };

  describe('closed', () => {
    it('is closed until it is switched on, for every way in', async () => {
      const ticket = await prove();
      for (const value of [undefined, 'true', 'ON', '']) {
        if (value === undefined) delete process.env.SELF_SERVE_SIGNUP; else process.env.SELF_SERVE_SIGNUP = value;
        expect(await isOpen()).toEqual({ open: false });
        const closed = { status: 403, code: 'SIGNUPS_CLOSED' };
        expect(refusal(await post('/code', { fullName: 'Test Founder', email: 'second@example.test' }))).toEqual(closed);
        expect(refusal(await post('/google', { code: 'popup-code' }))).toEqual(closed);
        expect(refusal(await post('/school', { ...SCHOOL, ticket }))).toEqual(closed);
      }
      expect(verifySignInCode).not.toHaveBeenCalled();
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
    });

    it('closes when today\'s limit on new schools is reached', async () => {
      process.env.SELF_SERVE_MAX_SCHOOLS_PER_DAY = '1';
      const [first, second] = [await prove(), await prove('second@example.test')];
      expect(await isOpen()).toEqual({ open: true });
      expect((await post('/school', { ...SCHOOL, ticket: first })).status).toBe(200);
      expect(await isOpen()).toEqual({ open: false });
      expect(emailsTo(OWNER).map((mail) => mail.subject)).toEqual(['New school: Maple Grove Academy', "Today's limit on new schools is reached"]);
      const before = await labels();
      const res = await post('/school', { ...another('capbirchhill'), ticket: second });
      expect(refusal(res)).toEqual({ status: 429, code: 'SIGNUPS_FULL' });
      expect(res.body.message).toBe("We've reached today's limit for new schools. Try again tomorrow, or book a demo.");
      expect(await labels()).toEqual(before);
      expect(await accountsOf('second@example.test')).toBe(0);
      expect(emailsTo(OWNER)).toHaveLength(2);

      await pool.query("UPDATE school_signups SET completed_at = completed_at - interval '1 day'");
      expect(await isOpen()).toEqual({ open: true });
    });
  });

  it('from an email address to a signed-in admin of a new school', async () => {
    expect(await isOpen()).toEqual({ open: true });
    const asked = await post('/code', { fullName: '  Test  Al Founder ', email: ' Founder@Example.TEST ', website: '' });
    expect(asked.body).toEqual({ status: 'success', data: { signupId: expect.any(String), resendInSeconds: 60 } });
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(mockSend.mock.calls[0][0].to).toBe(FOUNDER);
    const { signupId } = asked.body.data;
    const code = codeIn(mockSend.mock.calls[0][0]);
    expect(await signupRow(signupId)).toMatchObject({
      email: FOUNDER, full_name: 'Test Al Founder', method: 'code', code_hash: hashCode(signupId, code), code_sends: 1,
      has_account: false, verified_at: null, completed_at: null, ip: network,
    });

    const proved = await post('/verify', { signupId, code });
    expect(proved.body).toEqual({ status: 'success', data: { ticket: expect.any(String), email: FOUNDER, fullName: 'Test Al Founder' } });
    const { ticket } = proved.body.data;
    expect(await signupRow(signupId)).toMatchObject({ code_hash: null, code_expires_at: null, verified_at: expect.any(Date) });

    const check = await post('/check', { ticket, name: SCHOOL.schoolName });
    expect(check.body.data).toEqual({ linkName: 'maplegroveacademy', available: true, reason: null, suggestion: null });
    expect(await accountsOf(FOUNDER)).toBe(0);

    const made = await post('/school', { ...SCHOOL, ticket });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({
      status: 'success',
      data: {
        email: FOUNDER, fullName: 'Test Al Founder', username: 'Test Al Founder', school: 'MAPLEGROVE', schoolName: 'Maple Grove Academy',
        role: 'ADMIN', roles: ['ADMIN'], isVerified: true, isVerifiedSchool: true, isFullAdmin: true, hasPassword: true,
        activeTerm: expect.any(String), activeSchoolYear: { label: expect.any(String) },
      },
    });

    // It is a real session.
    const { token, userId } = made.body.data;
    const me = await request(app).get('/api/auth/me').set('Authorization', `Bearer ${token}`).set('X-Forwarded-For', network);
    expect(me.status).toBe(200);
    expect((await request(app).get('/api/students').set('Authorization', `Bearer ${token}`)).status).toBe(200);
    expect(jwt.verify(token, process.env.JWT_SECRET)).toMatchObject({ userId, school: 'MAPLEGROVE', role: 'ADMIN' });

    const [school] = await rowsOf("SELECT * FROM schools WHERE school_code::text = 'MAPLEGROVE'");
    expect(school).toMatchObject({
      name: 'Maple Grove Academy', origin: 'self_serve', status: 'active', signup_listed: false, size_band: '50_150',
      grades_offered: ['JK', '1', '2'], created_by_user_id: userId,
    });
    // The end of the Toronto day 30 days from now.
    const [trial] = await rowsOf(
      `SELECT ((NOW() AT TIME ZONE 'America/Toronto')::date + 30)::text || ' 23:59:59.999' AS wanted,
              to_char(trial_ends_at AT TIME ZONE 'America/Toronto', 'YYYY-MM-DD HH24:MI:SS.MS') AS stored
       FROM schools WHERE school_code::text = 'MAPLEGROVE'`);
    expect(trial.stored).toBe(trial.wanted);
    const users = await rowsOf("SELECT * FROM users WHERE school::text = 'MAPLEGROVE'");
    expect(users).toHaveLength(1);
    expect(users[0]).toMatchObject({
      user_id: userId, email: FOUNDER, username: 'Test Al Founder', first_name: 'Test Al', last_name: 'Founder', role: 'ADMIN',
      password_set_at: expect.any(Date), is_verified: true, is_verified_school: true, google_sub: null, staff_role_id: null,
    });
    expect(await bcrypt.compare(PASSWORD, users[0].password)).toBe(true);
    expect(bcrypt.getRounds(users[0].password)).toBe(10); // as everywhere else
    expect(await signupRow(signupId)).toMatchObject({ school_code: 'MAPLEGROVE', completed_at: expect.any(Date), terms_accepted_at: expect.any(Date) });

    const [welcome] = emailsTo(FOUNDER).slice(1);
    expect(welcome.subject).toBe('Maple Grove Academy is ready');
    expect(welcome.html).toContain(`sign in with ${FOUNDER} and the password you chose`);
    expect(welcome.html).not.toMatch(/reset-password|Choose a password/);
    expect(await rowsOf('SELECT 1 FROM password_reset_tokens')).toHaveLength(0);
    const [notice] = emailsTo(OWNER);
    expect(notice.subject).toBe('New school: Maple Grove Academy');
    for (const fact of [FOUNDER, 'maplegrove', '50 to 150', 'JK, 1, 2']) expect(notice.html).toContain(fact);
    expect(mockSend).toHaveBeenCalledTimes(3);

    const audit = await rowsOf("SELECT * FROM audit_log WHERE action = 'school.self_signup'");
    expect(audit).toHaveLength(1);
    expect(audit[0]).toMatchObject({ actor_user_id: userId, entity_type: 'school' });
    expect(audit[0].school).toBe('MAPLEGROVE');
    expect(JSON.stringify(audit[0])).not.toContain(FOUNDER);

    // And the way back in, on any device.
    const back = await signIn(PASSWORD);
    expect([back.status, back.body.data]).toEqual([200, expect.objectContaining({ userId, school: 'MAPLEGROVE', role: 'ADMIN', hasPassword: true })]);
    expect((await signIn(`${PASSWORD} `)).status).toBe(401);
  });

  it('has the terms the founder chose, two when the page sent nothing, and refuses any other number', async () => {
    const ticket = await prove();
    for (const termCount of [0, 1, 5, '3', null]) {
      const res = await post('/school', { ...SCHOOL, ticket, termCount });
      expect([termCount, res.status]).toEqual([termCount, 400]);
    }
    expect((await post('/school', { ...SCHOOL, ticket, termCount: 3 })).status).toBe(200);
    const terms = await rowsOf("SELECT name, is_active FROM terms WHERE school::text = 'MAPLEGROVE' ORDER BY start_date");
    expect(terms.map((t) => t.name)).toEqual(['Term 1', 'Term 2', 'Term 3']);
    expect(terms.filter((t) => t.is_active)).toHaveLength(1);
  });

  it('remembers where the founder heard of SchoolMule, and a page that sends nothing or nonsense still makes its school', async () => {
    const source = () => rowsOf('SELECT heard_from, came_from FROM school_signups WHERE completed_at IS NOT NULL ORDER BY completed_at');
    expect((await post('/school', { ...SCHOOL, ticket: await prove(), heardFrom: 'school', cameFrom: 'ofis' })).status).toBe(200);
    expect(await source()).toEqual([{ heard_from: 'school', came_from: 'ofis' }]);
    const second = { ...SCHOOL, schoolName: 'Cedar Hill Academy', linkName: 'cedarhill', ticket: await prove('second@example.test') };
    expect((await post('/school', { ...second, heardFrom: 'a friend', cameFrom: { $ne: 1 } })).status).toBe(200);
    expect((await source())[1]).toEqual({ heard_from: null, came_from: null });
  });

  it('a school whose founder could not be signed in: said plainly, and the password they chose is the way in', async () => {
    const ticket = await prove();
    const query = db.query.bind(db);
    const broken = jest.spyOn(db, 'query').mockImplementation((text, ...rest) => (
      /staff_roles/.test(text) ? Promise.reject(new Error('connection refused')) : query(text, ...rest)));
    try {
      const res = await post('/school', { ...SCHOOL, ticket });
      expect(res.status).toBe(409);
      expect(res.body).toEqual({ status: 'failed', code: 'SCHOOL_READY_SIGN_IN', message: 'Your school is ready. Check your email to sign in.' });
    } finally {
      broken.mockRestore();
    }
    expect(await schoolsCalled('MAPLEGROVE')).toBe(1);
    expect(emailsTo(FOUNDER).at(-1)).toMatchObject({ subject: 'Maple Grove Academy is ready', html: expect.stringContaining('the password you chose') });
    expect((await signIn(PASSWORD)).status).toBe(200);
  });

  describe('the password', () => {
    // Read only on a page from before the field was there: the page now has a sentence of its own for the code.
    const NEEDED = { status: 'failed', code: 'PASSWORD_NEEDED', message: 'Choose a password for your account. If there is no place for one, refresh this page: what you typed is kept.' };
    // The sentence of signing up at a school, and of Forgot password.
    const WEAK = { status: 'failed', code: 'PASSWORD_WEAK', message: 'Password must be at least 6 characters.' };
    const without = ({ password, ...rest }) => rest;

    it('is needed with a code: nothing is made without one, or with one that is too short, and the ticket still works', async () => {
      const ticket = await prove();
      const before = await labels();
      let tries = 0;
      const press = async (body) => { tries += 1; const res = await post('/school', { ticket, ...body }, `192.0.2.${100 + tries}`); return [res.status, res.body]; };
      expect(await press(without(SCHOOL))).toEqual([400, NEEDED]);
      for (const password of [null, '', '        ', 12345678, ['long enough'], { a: 1 }]) expect([password, await press({ ...SCHOOL, password })]).toEqual([password, [400, NEEDED]]);
      for (const password of ['x', '12345', ' a b ']) expect([password, await press({ ...SCHOOL, password })]).toEqual([password, [400, WEAK]]);
      // It is the last thing looked at: what is wrong above it on the page is said first.
      expect((await press({ ...SCHOOL, password: 'x', sizeBand: 'huge' }))[1].code).toBe('BAD_INPUT');
      expect([await labels(), await schoolsCalled('MAPLEGROVE'), await accountsOf(FOUNDER)]).toEqual([before, 0, 0]);
      expect(emailsTo(OWNER)).toHaveLength(0);
      expect((await press({ ...SCHOOL, password: '123456' }))[0]).toBe(200);
      expect((await signIn('123456')).status).toBe(200);
    });

    it.each([
      ['spaces at either end', '  two words  ', 'two words'], ['letters of any alphabet', 'كلمة-سر-٤٧', 'كلمة-سر-٤٨'], ['as many characters as they like', 'long '.repeat(60), 'long '], ['what looks like markup', '<b>"\'$1\\', '<b>'],
    ])('is taken as it was typed: %s', async (_name, password, other) => {
      expect((await post('/school', { ...SCHOOL, password, ticket: await prove() })).status).toBe(200);
      expect([(await signIn(password)).status, (await signIn(other)).status]).toEqual([200, 401]);
    });

    it('longer than a request may be: refused like any such request, and nothing is made', async () => {
      const ticket = await prove();
      const res = await post('/school', { ...SCHOOL, password: 'x'.repeat(11_000), ticket });
      expect(refusal(res)).toEqual({ status: 413, code: 'BAD_INPUT' });
      expect([await schoolsCalled('MAPLEGROVE'), await accountsOf(FOUNDER)]).toEqual([0, 0]);
    });

    it('can be asked about beforehand, when the page sends it along, and is never repeated', async () => {
      const ticket = await prove();
      const ask = async (body) => { const res = await post('/check', { ticket, name: 'Maple Grove Academy', linkName: 'maplegrove', ...body }); return [res.status, res.body]; };
      const fine = { status: 'success', data: { linkName: 'maplegrove', available: true, reason: null, suggestion: null } };
      expect(await ask({})).toEqual([200, fine]); // as before
      expect(await ask({ password: PASSWORD })).toEqual([200, fine]);
      expect(await ask({ password: '' })).toEqual([400, NEEDED]);
      expect(await ask({ password: '12345' })).toEqual([400, WEAK]);
      expect(await accountsOf(FOUNDER)).toBe(0);
    });

    it('of two presses, the one that made the school counts', async () => {
      const ticket = await prove();
      expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
      expect(refusal(await post('/school', { ...SCHOOL, password: 'another one 88', ticket }))).toEqual({ status: 409, code: 'SCHOOL_READY_SIGN_IN' });
      expect([(await signIn(PASSWORD)).status, (await signIn('another one 88')).status]).toEqual([200, 401]);
    });
  });

  it('the founder is signed in without waiting for the emails, however slow the mail is', async () => {
    const ticket = await prove();
    let deliver;
    const slow = new Promise((resolve) => { deliver = () => resolve({ data: { id: 'sent' }, error: null }); });
    mockSend.mockReturnValue(slow);
    const pressed = Date.now();
    const res = await request(app).post(`${BASE}/school`).set('X-Forwarded-For', network).send({ ...SCHOOL, ticket });
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ school: 'MAPLEGROVE', token: expect.any(String) });
    expect(Date.now() - pressed).toBeLessThan(5000);
    deliver();
    await settled();
    expect(emailsTo(FOUNDER).at(-1).subject).toBe('Maple Grove Academy is ready');
    expect(emailsTo(OWNER).map((mail) => mail.subject)).toEqual(['New school: Maple Grove Academy']);
  });

  it('nor for emails that fail', async () => {
    const ticket = await prove();
    mockSend.mockRejectedValue(new Error('mail is down'));
    expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
  });

  describe("a school's name", () => {
    const TAKEN = { status: 400, body: { status: 'failed', code: 'BAD_NAME', message: 'A school with this name is already on SchoolMule. Add your city or campus.' } };
    const answered = ({ status, body }) => ({ status, body });

    it("can't be another school's, however it is written, and the page hears it while the name is typed", async () => {
      const ticket = await prove();
      const before = await labels();
      for (const name of ['Al Haadi Academy', 'AL-HAADI  ACADEMY!', 'al haadi academy.', 'Al Ha\u00e1di Academy', 'Al Haadi Academy\u3164', 'Al\uFFA0 Haadi\u115F Academy']) {
        expect([name, answered(await post('/check', { ticket, name, linkName: 'freelink' }))]).toEqual([name, TAKEN]);
        expect([name, answered(await post('/school', { ...SCHOOL, schoolName: name, linkName: 'freelink', ticket }))]).toEqual([name, TAKEN]);
      }
      expect(await labels()).toEqual(before);
      expect((await post('/check', { ticket, name: 'Al Haadi Academy Ottawa', linkName: 'freelink' })).body.data.available).toBe(true);
      expect((await post('/school', { ...SCHOOL, schoolName: 'Al Haadi Academy Ottawa', linkName: 'freelink', ticket })).status).toBe(200);
    });

    it('a Persian name keeps its non-joiner, and is the same name without it', async () => {
      const name = 'دبستان کتاب\u200Cخانه';
      const made = await post('/school', { ...SCHOOL, schoolName: name, linkName: 'persianone', ticket: await prove() });
      expect(made.body.data.schoolName).toBe(name);
      expect(await rowsOf("SELECT name FROM schools WHERE school_code::text = 'PERSIANONE'")).toEqual([{ name }]);
      const ticket = await prove('second@example.test');
      expect(answered(await post('/check', { ticket, name: name.replace('\u200C', ''), linkName: 'persiantwo' }))).toEqual(TAKEN);
    });

    it('two founders with one name at once: one school', async () => {
      const tickets = [await prove(), await prove('second@example.test')];
      const servers = [createSchoolFromSignup, anotherServer().createSchoolFromSignup];
      const both = await Promise.allSettled(tickets.map((ticket, i) => signupFor(ticket)
        .then((signup) => servers[i]({ signup, ...SCHOOL, linkName: ['twinone', 'twintwo'][i], ip: network }))));
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(both.find((r) => r.status === 'rejected').reason).toMatchObject({ status: 400, code: 'BAD_NAME' });
      expect(await rowsOf("SELECT 1 FROM schools WHERE origin = 'self_serve'")).toHaveLength(1);
      expect(await rowsOf("SELECT 1 FROM users WHERE role = 'ADMIN'")).toHaveLength(1);
    });
  });

  describe('the code', () => {
    it('five wrong tries, then not even the right one works', async () => {
      const { signupId, code } = await askForCode();
      const wrong = code === '111111' ? '222222' : '111111';
      for (const left of [4, 3, 2, 1, 0]) {
        const res = await post('/verify', { signupId, code: wrong });
        expect(refusal(res)).toEqual({ status: 400, code: 'CODE_WRONG' });
        expect(res.body.data).toEqual({ attemptsLeft: left });
      }
      expect(refusal(await post('/verify', { signupId, code }))).toEqual({ status: 400, code: 'CODE_EXPIRED' });
      expect((await signupRow(signupId)).verified_at).toBeNull();
    });

    it('guesses sent all at once are still five', async () => {
      const { signupId, code } = await askForCode();
      const wrong = Array.from({ length: 12 }, (_, i) => String(100000 + i)).filter((c) => c !== code);
      const results = await Promise.all(wrong.map((guess) => post('/verify', { signupId, code: guess })));
      const left = results.filter((r) => r.body.code === 'CODE_WRONG').map((r) => r.body.data.attemptsLeft);
      expect(left.sort()).toEqual([0, 1, 2, 3, 4]);
      expect(results.filter((r) => r.body.code === 'CODE_EXPIRED')).toHaveLength(wrong.length - 5);
    });

    it('works once, even when it is sent twice at the same moment', async () => {
      const asked = await askForCode();
      const both = await Promise.all([post('/verify', asked), post('/verify', asked)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 400]);
      expect(refusal(await post('/verify', asked))).toEqual({ status: 400, code: 'CODE_EXPIRED' });
    });

    it('is taken with a space in the middle, as people type it', async () => {
      const { signupId, code } = await askForCode();
      expect((await post('/verify', { signupId, code: ` ${code.slice(0, 3)} ${code.slice(3)} ` })).status).toBe(200);
    });

    it('expired, unknown and malformed all get one answer', async () => {
      const asked = await askForCode();
      await pool.query("UPDATE school_signups SET code_expires_at = NOW() - interval '1 second'");
      const expired = await post('/verify', asked);
      expect(refusal(expired)).toEqual({ status: 400, code: 'CODE_EXPIRED' });
      for (const signupId of [NO_SUCH_ID, 'not-an-id', "' OR 1=1 --", null, undefined, { a: 1 }]) {
        expect((await post('/verify', { signupId, code: asked.code })).body).toEqual(expired.body);
      }
    });

    it('lasts 10 minutes', async () => {
      const { signupId } = await askForCode();
      const [{ minutes }] = await rowsOf(
        'SELECT extract(epoch FROM code_expires_at - last_sent_at) / 60 AS minutes FROM school_signups WHERE signup_id = $1', [signupId]);
      expect(Number(minutes)).toBe(10);
    });

    it('a new one replaces the old one on the same sign-up, with five new tries', async () => {
      const first = await askForCode();
      await post('/verify', { signupId: first.signupId, code: 'wrong!' });
      await waitFor('61 seconds');
      const second = await askForCode();
      expect(second.signupId).toBe(first.signupId);
      expect(await signupRow(first.signupId)).toMatchObject({ code_sends: 2, code_attempts: 0 });
      if (second.code !== first.code) expect((await post('/verify', first)).body.data).toEqual({ attemptsLeft: 4 });
      expect((await post('/verify', second)).status).toBe(200);
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(1);
    });

    it("a stranger who asked first can't spend the tries or change the name of the person whose address it is", async () => {
      const theirs = (await post('/code', { fullName: 'A Stranger', email: FOUNDER }, '203.0.113.20')).body.data;
      await waitFor('61 seconds');
      const mine = await askForCode();
      expect(mine.signupId).not.toBe(theirs.signupId);
      for (let i = 0; i < 6; i += 1) await post('/verify', { signupId: theirs.signupId, code: mine.code }, '203.0.113.20');
      await waitFor('61 seconds');
      await post('/code', { fullName: 'A Stranger', email: FOUNDER }, '203.0.113.20');
      const proved = await post('/verify', mine);
      expect(proved.status).toBe(200);
      expect(proved.body.data.fullName).toBe('Test Founder');
      // The address's own limit counts them all.
      await waitFor('61 seconds');
      expect(refusal(await post('/code', { fullName: 'Test Founder', email: FOUNDER }))).toEqual({ status: 429, code: 'TOO_MANY' });
    });

    it('a proved sign-up is never reopened: asking again starts another', async () => {
      const first = await askForCode();
      await post('/verify', first);
      await waitFor('61 seconds');
      const second = await askForCode();
      expect(second.signupId).not.toBe(first.signupId);
      expect((await signupRow(first.signupId)).code_hash).toBeNull();
    });

    it('a refused email is said to have failed, in the usual shape', async () => {
      mockSend.mockResolvedValue({ data: null, error: { message: 'refused' } });
      const res = await post('/code', { fullName: 'Test Founder', email: FOUNDER });
      expect(refusal(res)).toEqual({ status: 500, code: 'EMAIL_FAILED' });
      await addAccount('teacher@example.test');
      expect((await post('/code', { fullName: 'Test Founder', email: 'teacher@example.test' })).body).toEqual(res.body);
    });
  });

  describe('limits on codes', () => {
    const ask = (email, from) => post('/code', { fullName: 'Test Founder', email }, from);
    const tooMany = { status: 429, code: 'TOO_MANY' };

    it('one address: once a minute, three an hour, whatever the network or the capitals', async () => {
      await askForCode();
      expect(refusal(await ask(FOUNDER))).toEqual(tooMany);
      expect(refusal(await ask('FOUNDER@example.test', '203.0.113.9'))).toEqual(tooMany);
      await waitFor('61 seconds');
      await askForCode();
      await waitFor('61 seconds');
      await askForCode();
      await waitFor('61 seconds');
      const fourth = await ask(FOUNDER, '203.0.113.9');
      expect(refusal(fourth)).toEqual(tooMany);
      expect(fourth.body.message).toContain('in an hour');
      expect(emailsTo(FOUNDER)).toHaveLength(3);
      await waitFor('1 hour');
      expect((await ask(FOUNDER)).status).toBe(200);
    });

    it('one address: six a day', async () => {
      await askForCode();
      await pool.query("UPDATE school_signups SET code_sends = 6, last_sent_at = last_sent_at - interval '61 seconds'");
      const seventh = await ask(FOUNDER, '203.0.113.21');
      expect(refusal(seventh)).toEqual(tooMany);
      expect(seventh.body.message).toContain('tomorrow');
      await waitFor('1 day');
      expect((await ask(FOUNDER)).status).toBe(200);
    });

    it('one network: fifteen emails a day, however few the addresses', async () => {
      for (let round = 0; round < 2; round += 1) {
        for (let i = 0; i < 8; i += 1) {
          const res = await ask(`person${i}@example.test`);
          expect(refusal(res)).toEqual(round * 8 + i < 15 ? { status: 200, code: undefined } : tooMany);
        }
        await waitFor('61 seconds');
      }
      expect(mockSend).toHaveBeenCalledTimes(15);
      expect((await ask('person7@example.test', '203.0.113.22')).status).toBe(200);
    });

    it('two requests at once send one email', async () => {
      const both = await Promise.all([ask(FOUNDER), ask(FOUNDER)]);
      expect(both.map((r) => r.status).sort()).toEqual([200, 429]);
      expect(mockSend).toHaveBeenCalledTimes(1);
    });

    it('two servers asked at once make one code', async () => {
      const who = { fullName: 'Test Founder', email: FOUNDER, network, userAgent: null };
      const both = await Promise.allSettled([startWithCode(who), anotherServer().startWithCode(who)]);
      expect(both.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
      expect(both.find((r) => r.status === 'rejected').reason).toMatchObject(tooMany);
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(1);
    });

    it('one network: ten sign-ups a day, by code or by Google', async () => {
      for (let i = 0; i < 9; i += 1) expect((await ask(`person${i}@example.test`)).status).toBe(200);
      verifySignInCode.mockResolvedValue({ sub: 'g-10', email: 'tenth@example.test', emailVerified: true, name: 'Test Tenth' });
      expect((await post('/google', { code: 'popup' })).status).toBe(200);

      expect(refusal(await ask('eleventh@example.test'))).toEqual(tooMany);
      verifySignInCode.mockResolvedValue({ sub: 'g-11', email: 'eleventh@example.test', emailVerified: true, name: 'Test Eleventh' });
      expect(refusal(await post('/google', { code: 'popup' }))).toEqual(tooMany);
      expect((await ask('eleventh@example.test', '203.0.113.10')).status).toBe(200);
      // Someone already part-way through can still get a new code.
      await waitFor('61 seconds');
      expect((await ask('person0@example.test')).status).toBe(200);
    });

    it('an IPv6 network counts as one, whichever address in it asks', async () => {
      for (let i = 0; i < 10; i += 1) expect((await ask(`person${i}@example.test`, `2001:db8:1:2::${i + 1}`)).status).toBe(200);
      expect(refusal(await ask('eleventh@example.test', '2001:db8:1:2:aaaa::1'))).toEqual(tooMany);
      expect((await ask('eleventh@example.test', '2001:db8:1:3::1')).status).toBe(200);
    });

    it('the flood limit in front of them also counts an IPv6 network as one', async () => {
      const last = [];
      for (let i = 0; i < 31; i += 1) last.push(refusal(await ask('not an address', `2001:db8:9:9::${(i + 1).toString(16)}`)));
      expect(last[29]).toEqual({ status: 400, code: 'BAD_INPUT' });
      expect(last[30]).toEqual(tooMany);
    });

    it('a network whose address cannot be read is one network, not one without limits', async () => {
      const codes = [];
      for (let i = 0; i < 11; i += 1) codes.push(refusal(await ask(`person${i}@example.test`, 'no address')));
      expect(codes[9]).toEqual({ status: 200, code: undefined });
      expect(codes[10]).toEqual(tooMany);
      expect(await rowsOf('SELECT DISTINCT ip FROM school_signups')).toEqual([{ ip: 'unknown' }]);
    });

    it('the whole platform: a ceiling each day', async () => {
      process.env.SELF_SERVE_MAX_CODES_PER_DAY = '2';
      await askForCode('person1@example.test');
      await askForCode('person2@example.test', '203.0.113.11');
      expect(emailsTo(OWNER)).toHaveLength(1); // told as soon as it is reached
      for (const n of [12, 13]) expect(refusal(await ask('person3@example.test', `203.0.113.${n}`))).toEqual(tooMany);
      expect(mockSend).toHaveBeenCalledTimes(3);
      expect(emailsTo(OWNER)[0].subject).toBe("Today's limit on sign-up codes is reached");
      expect(emailsTo(OWNER)[0].html).toContain('SELF_SERVE_MAX_CODES_PER_DAY');

      // A new day, a new notice.
      await pool.query('UPDATE owner_notices SET day = day - 1');
      expect(refusal(await ask('person3@example.test', '203.0.113.12'))).toEqual(tooMany);
      expect(emailsTo(OWNER)).toHaveLength(2);
    });
  });

  describe('an address that already has an account', () => {
    it('gets the same answer on the page, and the truth in its inbox', async () => {
      await addAccount('Teacher@Example.test');
      const known = await post('/code', { fullName: 'Test Person', email: 'teacher@example.TEST' });
      const fresh = await post('/code', { fullName: 'Test Person', email: FOUNDER });
      const shape = (res) => ({ status: res.status, body: { ...res.body, data: { ...res.body.data, signupId: res.body.data.signupId.length } } });
      expect(shape(known)).toEqual(shape(fresh));

      const [email] = emailsTo('teacher@example.test');
      expect(email.subject).toBe('You already have a SchoolMule account');
      expect(email.html).toContain('/login');
      expect(email.html).not.toMatch(/>\s*\d{6}\s*</);
      expect(await signupRow(known.body.data.signupId)).toMatchObject({ email: 'teacher@example.test', has_account: true });
      expect(await signupRow(fresh.body.data.signupId)).toMatchObject({ has_account: false });

      // Guessing at a code says nothing either: side by side, the two answer alike to the end.
      const wrong = codeIn(emailsTo(FOUNDER)[0]) === '111111' ? '222222' : '111111';
      for (const left of [4, 3, 2, 1, 0, null]) {
        const [one, other] = [known, fresh].map((res) => res.body.data.signupId);
        const guess = await post('/verify', { signupId: one, code: wrong });
        expect(refusal(guess)).toEqual({ status: 400, code: left === null ? 'CODE_EXPIRED' : 'CODE_WRONG' });
        if (left !== null) expect(guess.body.data).toEqual({ attemptsLeft: left });
        expect((await post('/verify', { signupId: other, code: wrong })).body).toEqual(guess.body);
      }
      expect((await signupRow(known.body.data.signupId)).verified_at).toBeNull();

      // Asking again is held to the same limits, in the same words.
      const again = [await post('/code', { fullName: 'T', email: 'teacher@example.test' }), await post('/code', { fullName: 'T', email: FOUNDER })];
      expect(refusal(again[0])).toEqual({ status: 429, code: 'TOO_MANY' });
      expect(again[0].body).toEqual(again[1].body);
    });
  });

  // Whoever holds that address runs SchoolMule, so it never becomes a school's
  // admin here, even while no account has it. It looks like any taken address.
  describe("a platform owner's address that no account has yet", () => {
    it('is answered, and emailed, as an address with an account', async () => {
      const listed = await post('/code', { fullName: 'Test Person', email: 'Owner@Example.TEST' });
      const fresh = await post('/code', { fullName: 'Test Person', email: FOUNDER });
      const shape = (res) => ({ status: res.status, body: { ...res.body, data: { ...res.body.data, signupId: res.body.data.signupId.length } } });
      expect(shape(listed)).toEqual(shape(fresh));
      expect(emailsTo(OWNER).map((e) => e.subject)).toEqual(['You already have a SchoolMule account']);
      expect(emailsTo(OWNER)[0].html).not.toMatch(/>\s*\d{6}\s*</);
      expect(await signupRow(listed.body.data.signupId)).toMatchObject({ email: OWNER, has_account: true });

      verifySignInCode.mockResolvedValue({ sub: 'google-owner', email: 'Owner@Example.test', emailVerified: true, name: 'Test Owner' });
      expect(refusal(await post('/google', { code: 'popup-code' }))).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await accountsOf(OWNER)).toBe(0);
    });

    it('makes no school even when it was proved before it went on the list', async () => {
      const ticket = await prove();
      process.env.PLATFORM_OWNER_EMAILS = `${OWNER}, Founder@Example.test`;
      const res = await post('/school', { ...SCHOOL, ticket });
      expect(refusal(res)).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await accountsOf(FOUNDER)).toBe(0);
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
    });
  });

  it('no code can prove an address that already has an account, whatever is stored for it', async () => {
    await addAccount('teacher@example.test');
    const { signupId } = (await post('/code', { fullName: 'Test Person', email: 'teacher@example.test' })).body.data;
    await pool.query('UPDATE school_signups SET code_hash = $2 WHERE signup_id = $1', [signupId, hashCode(signupId, '123456')]);
    expect(refusal(await post('/verify', { signupId, code: '123456' }))).toEqual({ status: 400, code: 'CODE_WRONG' });
  });

  describe('Google', () => {
    const google = (over = {}) => verifySignInCode.mockResolvedValue({
      sub: 'google-founder-1', email: 'Founder@Example.test', emailVerified: true, givenName: 'Test', familyName: 'Founder', name: 'Test Founder', ...over,
    });

    it('proves the address at once, and the account is linked to it', async () => {
      google();
      const proved = await post('/google', { code: 'popup-code' });
      expect(proved.body).toEqual({ status: 'success', data: { ticket: expect.any(String), email: FOUNDER, fullName: 'Test Founder' } });
      expect(verifySignInCode).toHaveBeenCalledWith('popup-code');
      const { password: _none, ...school } = SCHOOL;
      const made = await post('/school', { ...school, ticket: proved.body.data.ticket });
      expect(made.body.data).toMatchObject({ role: 'ADMIN', email: FOUNDER, hasPassword: false });
      const [user] = await rowsOf('SELECT google_sub, password, password_set_at FROM users WHERE email = $1', [FOUNDER]);
      expect(user).toEqual({ google_sub: 'google-founder-1', password: '!', password_set_at: null });
      expect(emailsTo(FOUNDER)[0].html).not.toMatch(/reset-password|password/i);
      expect(emailsTo(FOUNDER)[0].html).toContain(`sign in with Continue with Google as ${FOUNDER}.`);
    });

    it('a password is theirs to choose: left out or left empty is none, one that is given has to be good', async () => {
      const ticketOf = async (email, sub) => { google({ email, sub }); return (await post('/google', { code: 'popup-code' })).body.data.ticket; };
      const ticket = await ticketOf(FOUNDER, 'google-founder-1');
      const weak = await post('/school', { ...SCHOOL, password: '12345', ticket });
      expect([weak.status, weak.body]).toEqual([400, { status: 'failed', code: 'PASSWORD_WEAK', message: 'Password must be at least 6 characters.' }]);
      for (const password of ['       ', 12345678]) expect(refusal(await post('/school', { ...SCHOOL, password, ticket }))).toEqual({ status: 400, code: 'PASSWORD_WEAK' });
      expect(refusal(await post('/check', { ticket, name: 'Maple Grove Academy', password: '12345' }))).toEqual({ status: 400, code: 'PASSWORD_WEAK' });
      expect((await post('/check', { ticket, name: 'Maple Grove Academy', password: '' })).status).toBe(200);
      expect([await schoolsCalled('MAPLEGROVE'), await accountsOf(FOUNDER)]).toEqual([0, 0]);

      const made = await post('/school', { ...SCHOOL, ticket });
      expect(made.body.data).toMatchObject({ hasPassword: true });
      const [user] = await rowsOf('SELECT google_sub, password_set_at FROM users WHERE email = $1', [FOUNDER]);
      expect(user).toEqual({ google_sub: 'google-founder-1', password_set_at: expect.any(Date) });
      expect((await signIn(PASSWORD)).status).toBe(200);
      expect(emailsTo(FOUNDER)[0].html).toContain(`sign in with Continue with Google, or with ${FOUNDER} and the password you chose.`);

      for (const [i, password] of [null, ''].entries()) {
        const email = `founder${i}@example.test`;
        const res = await post('/school', { ...another(`googleonly${'ab'[i]}`), password, ticket: await ticketOf(email, `google-${i}`) });
        expect([res.status, res.body.data.hasPassword]).toEqual([200, false]);
      }
    });

    it('refuses an address Google has not confirmed', async () => {
      for (const emailVerified of [false, undefined, 'true']) {
        google({ emailVerified });
        expect(refusal(await post('/google', { code: 'popup-code' }))).toEqual({ status: 400, code: 'GOOGLE_UNVERIFIED' });
      }
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(0);
    });

    it('says so when there is already an account, by address or by Google id', async () => {
      await addAccount('FOUNDER@example.test');
      google();
      const res = await post('/google', { code: 'popup-code' });
      expect(refusal(res)).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(res.body.message).toBe('You already have a SchoolMule account. Sign in instead.');

      await pool.query("UPDATE users SET email = 'elsewhere@example.test', google_sub = 'google-founder-1'");
      expect(refusal(await post('/google', { code: 'popup-code' }))).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(0);
    });

    it('a failed or missing popup code', async () => {
      verifySignInCode.mockRejectedValue(new GoogleSignInError());
      expect(refusal(await post('/google', { code: 'used' }))).toEqual({ status: 400, code: 'GOOGLE_FAILED' });
      for (const code of [undefined, '', 42, { a: 1 }]) {
        expect(refusal(await post('/google', { code }))).toEqual({ status: 400, code: 'GOOGLE_FAILED' });
      }
      expect(verifySignInCode).toHaveBeenCalledTimes(1);
    });

    it('a Google outage is logged without the popup code', async () => {
      const lines = jest.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        verifySignInCode.mockRejectedValue(Object.assign(new Error('Wrong number of segments in token: popup-secret'), { code: 'ERR_TOKEN', config: { body: 'code=popup-secret' } }));
        expect(refusal(await post('/google', { code: 'popup-secret' }))).toEqual({ status: 500, code: 'GOOGLE_FAILED' });
        expect(JSON.stringify(lines.mock.calls)).toContain('ERR_TOKEN');
        expect(JSON.stringify(lines.mock.calls)).not.toContain('popup-secret');
      } finally {
        lines.mockRestore();
      }
    });
  });

  describe('the ticket', () => {
    it('is needed, and must be ours, proved and unused', async () => {
      const { signupId } = await askForCode();
      const forged = [
        undefined, null, 'x', 42, {},
        signTicket({ sid: signupId, email: FOUNDER }), // not proved yet
        signTicket({ sid: NO_SUCH_ID, email: FOUNDER }),
        jwt.sign({ sid: signupId, email: FOUNDER }, process.env.JWT_SECRET),
      ];
      for (const ticket of forged) {
        expect(refusal(await post('/check', { ticket, name: 'Maple Grove' }))).toEqual({ status: 400, code: 'TICKET_EXPIRED' });
        expect(refusal(await post('/school', { ...SCHOOL, ticket }))).toEqual({ status: 400, code: 'TICKET_EXPIRED' });
      }
      await pool.query('UPDATE school_signups SET verified_at = NOW()');
      const otherAddress = signTicket({ sid: signupId, email: 'other@example.test' });
      expect(refusal(await post('/school', { ...SCHOOL, ticket: otherAddress }))).toEqual({ status: 400, code: 'TICKET_EXPIRED' });
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
    });

    it('makes one school', async () => {
      const ticket = await prove();
      expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
      expect(refusal(await post('/school', { ...another('ticketsecond'), ticket }))).toEqual({ status: 409, code: 'SCHOOL_READY_SIGN_IN' });
      const res = await post('/check', { ticket, name: 'Another School' });
      expect({ status: res.status, body: res.body }).toEqual({ status: 409, body: { status: 'failed', code: 'SCHOOL_READY_SIGN_IN', message: 'Your school is ready. Check your email to sign in.' } });
      expect(await schoolsCalled('TICKETSECOND')).toBe(0);
      expect(await accountsOf(FOUNDER)).toBe(1);
    });

    it('two presses at once make one school, and one new label', async () => {
      const ticket = await prove();
      const before = await labels();
      const both = await Promise.all(['presstwicea', 'presstwiceb'].map((linkName) => post('/school', { ...another(linkName), ticket })));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(both.find((r) => r.status === 409).body.code).toBe('SCHOOL_READY_SIGN_IN');
      expect((await rowsOf("SELECT 1 FROM schools WHERE origin = 'self_serve'"))).toHaveLength(1);
      expect(await accountsOf(FOUNDER)).toBe(1);
      expect((await labels()).length).toBe(before.length + 1);
    });

    it("a late second press is told their school is ready, not that their own name and link are taken", async () => {
      const ticket = await prove();
      const signup = await signupFor(ticket); // the second press got this far before the first one finished
      expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
      const late = await createSchoolFromSignup({ signup, ...SCHOOL, ip: network }).catch((err) => err);
      expect(late).toMatchObject({ status: 409, code: 'SCHOOL_READY_SIGN_IN' });
    });

    it('makes one school even when two servers get it at once', async () => {
      const ticket = await prove();
      expect(await onTwoServers([[ticket, 'serverone'], [ticket, 'servertwo']])).toEqual({ status: 409, code: 'SCHOOL_READY_SIGN_IN' });
    });

    it('nor two schools of one name', async () => {
      const ticket = await prove();
      expect(await onTwoServers([[ticket, 'oneserver'], [ticket, 'oneserver']])).toEqual({ status: 409, code: 'SCHOOL_READY_SIGN_IN' });
    });
  });

  describe('nothing is left behind', () => {
    it('an account made meanwhile: refused, and the link name is still free', async () => {
      const ticket = await prove();
      await addAccount('Founder@example.test');
      expect(refusal(await post('/school', { ...SCHOOL, ticket }))).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
      expect(emailsTo(OWNER)).toHaveLength(0);

      const next = await prove('second@example.test');
      expect((await post('/school', { ...SCHOOL, ticket: next })).status).toBe(200);
    });

    it('an account made in other capitals at the last moment: still refused', async () => {
      const res = await pressWhile(await prove(), () => addAccount('FOUNDER@Example.test'));
      expect(refusal(res)).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
      expect(await accountsOf(FOUNDER)).toBe(1);
    });

    it('a stranger who signs up under the new label at the last moment is not let into the school', async () => {
      const res = await pressWhile(await prove(), () => addAccount('stranger@example.test', 'MAPLEGROVE'));
      expect(refusal(res)).toEqual({ status: 409, code: 'LINK_TAKEN' });
      expect(res.body.data).toEqual({ suggestion: 'maplegrove2' });
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
      expect(await accountsOf(FOUNDER)).toBe(0);
    });

    it('a lock that never comes: given up after five seconds, and the next press works', async () => {
      const ticket = await prove();
      const stuck = async (lock, path, body) => {
        const holder = await pool.connect();
        try {
          await holder.query('SELECT pg_advisory_lock(hashtext($1))', [lock]);
          const from = Date.now();
          expect(refusal(await post(path, body))).toEqual({ status: 500, code: 'SERVER_ERROR' });
          return Date.now() - from;
        } finally {
          await holder.query('SELECT pg_advisory_unlock_all()');
          holder.release();
        }
      };
      const waits = await Promise.all([
        stuck('schools.signup_position', '/school', { ...SCHOOL, ticket }),
        stuck('school-signup:counts', '/code', { fullName: 'Test Second', email: 'second@example.test' }),
      ]);
      for (const wait of waits) expect(Math.round(wait / 1000)).toBe(5);
      expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
      expect((await post('/code', { fullName: 'Test Second', email: 'second@example.test' })).status).toBe(200);
    }, 20_000);

    it('two sign-ups of one address, finished at once: one account', async () => {
      const first = await prove();
      await waitFor('61 seconds');
      const second = await prove();
      expect(await onTwoServers([[first, 'sameaddressa'], [second, 'sameaddressb']])).toEqual({ status: 409, code: 'ACCOUNT_EXISTS' });
      expect(await accountsOf(FOUNDER)).toBe(1);
    });

    it('a failure after the label is made: the same ticket and name work on the next press', async () => {
      const ticket = await prove();
      await pool.query(`
        CREATE FUNCTION refuse_founder() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'no founder today'; END $$;
        CREATE TRIGGER refuse_founder BEFORE INSERT ON users FOR EACH ROW WHEN (NEW.email = '${FOUNDER}') EXECUTE FUNCTION refuse_founder();`);
      try {
        const res = await post('/school', { ...SCHOOL, ticket });
        expect(res.status).toBe(500);
        expect(res.body.message).not.toContain('founder today');
      } finally {
        await pool.query('DROP TRIGGER refuse_founder ON users; DROP FUNCTION refuse_founder();');
      }
      expect(await schoolsCalled('MAPLEGROVE')).toBe(0);
      expect(await rowsOf("SELECT 1 FROM terms WHERE school::text = 'MAPLEGROVE'")).toHaveLength(0);
      expect(emailsTo(FOUNDER)).toHaveLength(1);
      expect((await post('/school', { ...SCHOOL, ticket })).status).toBe(200);
    });

    it('today\'s limit holds for two at once', async () => {
      process.env.SELF_SERVE_MAX_SCHOOLS_PER_DAY = '1';
      const tickets = [await prove(), await prove('second@example.test')];
      expect(await onTwoServers([[tickets[0], 'lastplacea'], [tickets[1], 'lastplaceb']])).toEqual({ status: 429, code: 'SIGNUPS_FULL' });
    });

    it('one network makes three schools a day', async () => {
      for (const n of [1, 2, 3, 4]) {
        const ticket = await prove(`founder${n}@example.test`);
        const res = await post('/school', { ...another(`network${'abcd'[n]}`), ticket }, n === 3 ? '203.0.113.13' : network);
        expect(refusal(res)).toEqual(n < 4 ? { status: 200, code: undefined } : { status: 429, code: 'SIGNUPS_FULL' });
      }
      expect((await post('/school', { ...another('networke'), ticket: await prove('founder5@example.test', '203.0.113.14') }, '203.0.113.14')).status).toBe(200);
    });
  });

  describe('the link name', () => {
    it('taken: another is offered, and it works', async () => {
      const first = await prove();
      await post('/school', { ...SCHOOL, ticket: first });
      const ticket = await prove('second@example.test');
      const check = await post('/check', { ticket, name: 'Maple Grove', linkName: 'maplegrove' });
      expect(check.body.data).toEqual({ linkName: 'maplegrove', available: false, reason: 'taken', suggestion: 'maplegrove2' });

      const res = await post('/school', { ...another('maplegrove'), ticket });
      expect(refusal(res)).toEqual({ status: 409, code: 'LINK_TAKEN' });
      expect(res.body.data).toEqual({ suggestion: 'maplegrove2' });
      expect((await post('/school', { ...another(res.body.data.suggestion), ticket })).status).toBe(200);
    });

    it('two founders after one link name at once: one gets it, the other is offered another', async () => {
      const tickets = [await prove(), await prove('second@example.test')];
      const both = await Promise.all(tickets.map((ticket, i) => post('/school', { ...another('samename'), schoolName: `Test School ${'AB'[i]}`, ticket })));
      expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
      expect(both.find((r) => r.status === 409).body).toMatchObject({ code: 'LINK_TAKEN', data: { suggestion: 'samename2' } });
    });

    it('the same on two servers', async () => {
      const tickets = [await prove(), await prove('second@example.test')];
      expect(await onTwoServers(tickets.map((ticket) => [ticket, 'onename']))).toEqual({ status: 409, code: 'LINK_TAKEN', data: { suggestion: 'onename2' } });
    });

    it('is never called taken because another school has the address of its forms', async () => {
      await pool.query(`INSERT INTO schools (school_code, name, slug) VALUES ('PLAYGROUND', 'Another School', 'al-noor-ottawa')`);
      await pool.query("UPDATE schools SET slug = 'al-noor' WHERE school_code::text = 'ALHAADIACADEMY'");
      const res = await post('/school', { ...SCHOOL, schoolName: 'Al Noor', linkName: 'ottawa', ticket: await prove() });
      expect(refusal(res)).toEqual({ status: 200, code: undefined });
      expect((await rowsOf("SELECT slug FROM schools WHERE school_code::text = 'OTTAWA'"))[0].slug).toBe('al-noor-ottawa-2');
    });

    it('accounts under a label no school has: taken too, so nobody inherits them', async () => {
      await addAccount('stranger@example.test', 'PLAYGROUND');
      expect(await schoolsCalled('PLAYGROUND')).toBe(0);
      expect(await checkLinkName(pool, 'playground')).toEqual({ available: false, reason: 'taken', suggestion: 'playground2' });
      const ticket = await prove();
      expect((await post('/check', { ticket, name: 'Playground' })).body.data).toMatchObject({ available: false, reason: 'taken' });
      expect(refusal(await post('/school', { ...SCHOOL, linkName: 'playground', ticket }))).toEqual({ status: 409, code: 'LINK_TAKEN' });
      expect(await schoolsCalled('PLAYGROUND')).toBe(0);
    });

    it('a name that gives none: the founder types one', async () => {
      const ticket = await prove();
      for (const name of ['مدرسة النور', '1st Avenue School', undefined, { a: 1 }]) {
        expect((await post('/check', { ticket, name })).body.data).toMatchObject({ available: false, reason: 'invalid', suggestion: null });
      }
      expect((await post('/check', { ticket, name: 'مدرسة النور', linkName: 'alnoortest' })).body.data).toMatchObject({ linkName: 'alnoortest', available: true });
      expect((await post('/school', { ...SCHOOL, schoolName: 'مدرسة النور', linkName: 'alnoortest', ticket })).body.data)
        .toMatchObject({ school: 'ALNOORTEST', schoolName: 'مدرسة النور' });
    });

    it('reserved and malformed ones are refused before anything is made', async () => {
      const ticket = await prove();
      const before = await labels();
      expect((await post('/check', { ticket, name: 'x', linkName: 'admin' })).body.data).toEqual({ linkName: 'admin', available: false, reason: 'reserved', suggestion: 'admin2' });
      for (const linkName of ['admin', 'schoolmuleone', 'ab', 'Maple', 'maple-grove', "x'); DROP TABLE users; --", '', null, undefined, ['maplegrove']]) {
        expect(refusal(await post('/school', { ...SCHOOL, linkName, ticket }))).toEqual({ status: 400, code: 'BAD_INPUT' });
      }
      expect(await labels()).toEqual(before);
    });
  });

  describe('what was typed', () => {
    it('each field is checked, in the order of the page, and nothing is made', async () => {
      const ticket = await prove();
      const before = await labels();
      let tries = 0; // more than one network is allowed in a few minutes
      const refused = async (over) => {
        tries += 1;
        return refusal(await post('/school', { ...SCHOOL, linkName: 'neveradded', ticket, ...over }, `192.0.2.${tries}`));
      };
      const badInput = { status: 400, code: 'BAD_INPUT' };
      const badName = { status: 400, code: 'BAD_NAME' };
      for (const acceptTerms of [undefined, false, 'true', 1]) expect(await refused({ acceptTerms, schoolName: '' })).toEqual(badInput);
      for (const schoolName of ['', 'x', 'x'.repeat(121), null, 42, 'Maple\u0000 Grove', 'The School Mule Academy', 'SCHOOLMULE', 'School\u200bMule',
        'Sch\u043e\u043elMule Academy', 'M\u0430ple Grove']) {
        expect(await refused({ schoolName })).toEqual(badName);
      }
      for (const grades of [undefined, [], '1', ['13'], ['JK', 'jk'], [1], [null], { 0: '1' }]) expect(await refused({ grades })).toEqual(badInput);
      for (const sizeBand of [undefined, null, 'huge', '', ['50_150'], 'toString']) expect(await refused({ sizeBand })).toEqual(badInput);
      expect(await labels()).toEqual(before);
      expect(await accountsOf(FOUNDER)).toBe(0);
    });

    it('a repeated grade counts once', async () => {
      await post('/school', { ...SCHOOL, grades: ['8', '8', 'SK'], ticket: await prove() });
      expect((await rowsOf("SELECT grades_offered FROM schools WHERE school_code::text = 'MAPLEGROVE'"))[0].grades_offered).toEqual(['SK', '8']);
    });

    it('a school that picks Grade 9 or above starts with high school grades on; any other has no row at all', async () => {
      await post('/school', { ...SCHOOL, grades: ['8', '9', '10'], ticket: await prove() });
      expect(await rowsOf('SELECT school::text, enabled, top_grade FROM school_secondary_settings')).toEqual([{ school: 'MAPLEGROVE', enabled: true, top_grade: '10' }]);
      await post('/school', { ...SCHOOL, schoolName: 'Cedar Test School', linkName: 'cedartest', grades: ['JK', '8'], ticket: await prove('second@example.test') }, '192.0.2.77');
      expect(await rowsOf('SELECT school::text FROM school_secondary_settings')).toHaveLength(1);
    });

    it('a one-word name has no last name', async () => {
      const asked = await post('/code', { fullName: 'Founder', email: FOUNDER });
      const proved = await post('/verify', { signupId: asked.body.data.signupId, code: codeIn(emailsTo(FOUNDER)[0]) });
      await post('/school', { ...SCHOOL, ticket: proved.body.data.ticket });
      expect((await rowsOf('SELECT first_name, last_name FROM users WHERE email = $1', [FOUNDER]))[0]).toEqual({ first_name: 'Founder', last_name: '' });
    });

    it('a name and one plain address, or nothing is sent', async () => {
      const bad = [
        ['', FOUNDER], ['   ', FOUNDER], ['x'.repeat(101), FOUNDER], [undefined, FOUNDER], [42, FOUNDER], ['Test\u0000', FOUNDER],
        ...['', 'founder', 'founder@example', 'a@example.test, b@example.test', '"x" <founder@example.test>', 'x<founder@example.test>',
          'founder@example.test\r\nBcc: a@example.test', `${'x'.repeat(250)}@example.test`, 'fo under@example.test', undefined, [FOUNDER], { a: 1 }]
          .map((email) => ['Test Founder', email]),
      ];
      for (const [fullName, email] of bad) {
        expect(refusal(await post('/code', { fullName, email }))).toEqual({ status: 400, code: 'BAD_INPUT' });
      }
      expect(mockSend).not.toHaveBeenCalled();
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(0);
    });

    it('what a stranger typed as their name never reaches the address they typed', async () => {
      await post('/code', { fullName: 'Win a prize at evil.example', email: FOUNDER });
      expect(emailsTo(FOUNDER)[0].html).not.toContain('prize');
    });

    it('a filled hidden field gets a yes, and nothing happens', async () => {
      const res = await post('/code', { fullName: 'Test Bot', email: 'bot@example.test', website: 'https://spam.example' });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ status: 'success', data: { signupId: expect.stringMatching(/^[0-9a-f-]{36}$/), resendInSeconds: 60 } });
      expect(await rowsOf('SELECT 1 FROM school_signups')).toHaveLength(0);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe('requests that are not the page\'s', () => {
    it('a broken, oversized or missing body, a wrong address or method: the usual shape, never a 401', async () => {
      const raw = (body, type = 'application/json') => request(app).post(`${BASE}/verify`).set('X-Forwarded-For', network).set('Content-Type', type).send(body);
      const lines = jest.spyOn(logger, 'error').mockImplementation(() => {});
      try {
        for (const res of [
          await raw('{"signupId":"x","code":"048213"'), await raw(JSON.stringify({ code: 'x'.repeat(30_000) })), await raw('null'),
          await raw('code=048213', 'application/x-www-form-urlencoded'), await raw('[1]'),
          await request(app).post(`${BASE}/verify`).set('X-Forwarded-For', network),
          await request(app).get(`${BASE}/code`), await request(app).post(`${BASE}/nothing-here`).send({}), await request(app).delete(`${BASE}/school`),
        ]) {
          expect([400, 404, 413]).toContain(res.status);
          expect(res.body).toMatchObject({ status: 'failed', code: expect.any(String), message: expect.any(String) });
          expect(JSON.stringify(res.body)).not.toContain('048213');
        }
        expect(JSON.stringify(lines.mock.calls)).not.toContain('048213');
      } finally {
        lines.mockRestore();
      }
    });

    it('answers are never cached', async () => {
      expect((await call('get', '/status')).headers['cache-control']).toBe('no-store');
    });
  });

  it('no answer or log line carries a code, a password or a ticket, except the ticket when it is given', async () => {
    const lines = [];
    const spies = ['trace', 'debug', 'info', 'warn', 'error', 'fatal'].map((level) =>
      jest.spyOn(logger, level).mockImplementation((...args) => { lines.push(args.map((a) => (a instanceof Error ? { message: a.message, stack: a.stack, ...a } : a))); }));
    const written = jest.spyOn(process.stdout, 'write').mockImplementation((chunk) => { lines.push(String(chunk)); return true; });
    let asked, ticket;
    try {
      asked = await askForCode();
      await post('/verify', { signupId: asked.signupId, code: asked.code === '111111' ? '222222' : '111111' });
      ticket = (await post('/verify', asked)).body.data.ticket;
      await post('/verify', asked);
      await post('/check', { ticket, name: 'Maple Grove', password: PASSWORD });
      await post('/school', { ...SCHOOL, linkName: 'admin', ticket });
      // A fault in the middle: what Postgres says of a row it refused quotes the row.
      const connect = db.connect.bind(db);
      const broken = jest.spyOn(db, 'connect').mockImplementation(async (callback) => {
        if (callback) return connect(callback); // the pool's own query()
        const client = await connect();
        const run = client.query.bind(client);
        client.query = (text, values) => (/INSERT INTO users/.test(text)
          ? Promise.reject(Object.assign(new Error('violates check constraint'), { code: '23514', detail: `Failing row contains (${values.join(', ')}).` })) : run(text, values));
        const release = client.release.bind(client);
        client.release = (...args) => { client.query = run; client.release = release; return release(...args); };
        return client;
      });
      try { expect(refusal(await post('/school', { ...SCHOOL, ticket }))).toEqual({ status: 500, code: 'SERVER_ERROR' }); } finally { broken.mockRestore(); }
      mockSend.mockResolvedValue({ data: null, error: { message: 'refused' } });
      await post('/school', { ...SCHOOL, ticket });
      await post('/school', { ...SCHOOL, ticket });
    } finally {
      written.mockRestore();
      spies.forEach((spy) => spy.mockRestore());
    }
    const said = JSON.stringify(lines, (key, value) => (value instanceof Error ? { message: value.message, stack: value.stack, ...value } : value));
    expect(said).toContain('failed to send'); // the check below reads real lines
    expect(said).toContain('violates check constraint');
    for (const secret of [ticket, PASSWORD, '$2b$10$']) expect(said).not.toContain(secret);
    expect(said).not.toMatch(new RegExp(`(?<![0-9a-f-])${asked.code}(?![0-9a-f-])`));
    for (const { path, body, status } of answers) {
      const text = JSON.stringify(body);
      expect(text).not.toMatch(new RegExp(`(?<![0-9a-f-])${asked.code}(?![0-9a-f-])`));
      if (!(path === '/verify' && status === 200)) expect(text).not.toContain(ticket);
      for (const secret of [PASSWORD, '$2b$10$']) expect(text).not.toContain(secret);
    }
    const stored = JSON.stringify(await rowsOf('SELECT * FROM school_signups')) + JSON.stringify(await rowsOf('SELECT * FROM audit_log'));
    expect(stored).not.toContain(ticket);
    expect(stored).not.toContain(`"${asked.code}"`);
    for (const secret of [PASSWORD, '$2b$10$']) expect(stored).not.toContain(secret);
    expect(JSON.stringify(mockSend.mock.calls)).not.toContain(PASSWORD);
  });

  describe('coming back later', () => {
    const passwordLink = () => /reset-password\?token=([0-9a-f-]{36})/.exec(emailsTo(FOUNDER).at(-1).html)[1];
    const check = (token) => request(app).get(`/api/auth/validate-reset-token?token=${token}`).set('X-Forwarded-For', network);

    // What the page shows beside the form. It speaks of an invitation only when the link says invite=1.
    const details = {
      schoolName: 'Maple Grove Academy', schoolCode: 'MAPLEGROVE', schoolLogoUrl: null, email: FOUNDER, firstName: 'Test', role: 'ADMIN',
    };

    /** A founder from before a password was chosen on the page: none, and a link to choose one in the welcome email. -> its token */
    const asBefore = async () => {
      await post('/school', { ...SCHOOL, ticket: await prove() });
      const [{ user_id: userId }] = await rowsOf("UPDATE users SET password = '!', password_set_at = NULL WHERE email = $1 RETURNING user_id", [FOUNDER]);
      return (await rowsOf(adminUserQueries.createInviteToken, [userId]))[0].token;
    };

    it('a founder from before, without a password, still chooses one by the link in their welcome email', async () => {
      const token = await asBefore();
      expect((await signIn(PASSWORD)).status).toBe(401);
      const [{ days }] = await rowsOf('SELECT extract(epoch FROM expires_at - NOW()) / 86400 AS days FROM password_reset_tokens WHERE token = $1', [token]);
      expect(Math.round(days)).toBe(7);
      expect((await check(token)).body.data).toEqual({ passwordRule: 'standard', invite: details });

      const set = await request(app).post('/api/auth/reset-password').set('X-Forwarded-For', network).send({ token, newPassword: 'long-enough' });
      expect(set.body.data).toMatchObject({ school: 'MAPLEGROVE', role: 'ADMIN', hasPassword: true });
      expect((await signIn('long-enough')).status).toBe(200);
    });

    it('a week later, Forgot password still lets them in', async () => {
      const token = await asBefore();
      await pool.query("UPDATE password_reset_tokens SET expires_at = NOW() - interval '1 minute'");
      expect((await check(token)).status).toBe(400);
      const forgot = (email) => request(app).post('/api/auth/request-password-reset').set('X-Forwarded-For', network).send({ email });
      expect((await forgot(FOUNDER)).status).toBe(200);
      expect((await check(passwordLink())).body.data).toEqual({ passwordRule: 'standard', invite: details });
      // They never had a password, so the email doesn't speak of a new one.
      const first = emailsTo(FOUNDER).at(-1);
      expect(first.subject).toBe('Choose your SchoolMule password');
      expect(first.html).not.toMatch(/reset your|new password|invited/i);

      await addAccount('teacher@example.test');
      await forgot('teacher@example.test');
      expect(emailsTo('teacher@example.test')[0]).toMatchObject({ subject: 'Reset your password', html: expect.stringContaining('choose a new one') });
    });
  });
});
