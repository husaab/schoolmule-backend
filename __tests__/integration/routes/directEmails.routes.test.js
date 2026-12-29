// The emails a signed-in person sends at once, past the queues: a certificate to
// typed addresses, certificates to a list of students' parents, and an
// announcement preview. For a self-made school on a trial they count against the
// same daily cap as its queued email; every other school sends as it always
// has. Made-up people and schools only.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../utils/pdfGenerator', () => ({
  ...jest.requireActual('../../../utils/pdfGenerator'),
  createPDFBuffer: jest.fn(async () => Buffer.from('pdf')),
  createPDFBuffers: jest.fn(async (htmls) => htmls.map(() => Buffer.from('pdf'))),
}));
// Who qualifies for a view is not what is tested here.
const mockStudents = [];
jest.mock('../../../services/studentViewCache', () => ({
  ...jest.requireActual('../../../services/studentViewCache'), evaluateViewCached: jest.fn(async () => ({ students: mockStudents })),
}));

const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { setSchoolStatus } = require('../../../services/schools/schools');
const { createPDFBuffer, createPDFBuffers } = require('../../../utils/pdfGenerator');

const TRIAL = 'PLAYGROUND';
const FOUNDER = 'ALHAADIACADEMY';
const FULL = { status: 429, body: { status: 'failed', code: 'EMAILS_FULL', message: "Your school has reached today's email limit. Try again tomorrow." } };
const TOO_MANY = { status: 400, body: { status: 'failed', code: 'TOO_MANY_RECIPIENTS', message: 'Send to at most 10 addresses at a time.' } };
const addresses = (n, name = 'to') => Array.from({ length: n }, (_, i) => `${name}${i}@example.test`);

describe('Integration: emails sent at once', () => {
  let pool;
  const views = {}; // school -> { viewId, studentIds }
  const KEYS = ['SELF_SERVE_DAILY_EMAIL_CAP', 'PLATFORM_OWNER_EMAILS'];
  const env = { ...process.env };

  beforeAll(() => { getApp(); pool = getTestPool(); });
  afterAll(() => KEYS.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }));

  const admin = (school) => ({ userId: school === TRIAL ? '550e8400-e29b-41d4-a716-446655440061' : '550e8400-e29b-41d4-a716-446655440062', email: `admin.${school.toLowerCase()}@example.test`, username: 'Test Admin', school, role: 'ADMIN' });
  const post = async (school, path, body) => {
    const res = await authenticatedRequest('post', path, admin(school)).send(body);
    return { status: res.status, body: res.body };
  };
  const single = (school, body) => post(school, `/api/student-views/${views[school].viewId}/email/student/${views[school].studentIds[0]}`, body);
  const bulk = (school, body = {}) => post(school, `/api/student-views/${views[school].viewId}/email`, { studentIds: views[school].studentIds, ...body });
  const preview = (school, to) => post(school, '/api/announcements/preview-email', { scope: 'school', title: 'Hello', body: 'Hello', to });
  const counted = async () => (await pool.query('SELECT school, sent FROM school_email_daily')).rows;

  beforeEach(async () => {
    KEYS.forEach((k) => delete process.env[k]);
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    createPDFBuffer.mockClear();
    createPDFBuffers.mockClear();
    await pool.query(
      `INSERT INTO schools (school_code, name, origin, trial_ends_at) VALUES ($1, 'Maple Grove Academy', 'self_serve', NOW() + interval '20 days')`, [TRIAL]);
    mockStudents.length = 0;
    for (const school of [TRIAL, FOUNDER]) {
      const { rows: students } = await pool.query(
        `INSERT INTO students (name, grade, school, school_year_id, mother_email, father_email)
         SELECT 'Test Student ' || n, '5', $1, (SELECT school_year_id FROM school_years WHERE school = $1 AND is_active), 'mother' || n || '@example.test', 'father' || n || '@example.test'
         FROM generate_series(1, 2) n RETURNING student_id, name`, [school]);
      const { rows: [view] } = await pool.query(
        "INSERT INTO student_views (school, name, is_shared, criteria) VALUES ($1, 'Honour Roll', true, '{}') RETURNING view_id", [school]);
      views[school] = { viewId: view.view_id, studentIds: students.map((s) => s.student_id) };
      mockStudents.push(...students.map((s) => ({ studentId: s.student_id, studentName: s.name, grade: '5', displayMetric: 91.234, terms: [] })));
    }
  });

  it("a trial school's typed certificate counts every address, and past the cap nothing is made or sent", async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '5';
    expect((await single(TRIAL, { emailAddresses: addresses(2), ccAddresses: addresses(1, 'cc') })).status).toBe(200);
    expect(await counted()).toEqual([{ school: TRIAL, sent: 3 }]);
    expect(await single(TRIAL, { emailAddresses: addresses(2), ccAddresses: addresses(1, 'cc') })).toEqual(FULL);
    expect(mockSend).toHaveBeenCalledTimes(1);
    expect(createPDFBuffer).toHaveBeenCalledTimes(1);
    expect(await counted()).toEqual([{ school: TRIAL, sent: 3 }]);
    expect((await single(TRIAL, { emailAddresses: addresses(2) })).status).toBe(200); // the two that are left
    await pool.query('UPDATE school_email_daily SET day = day - 1');
    expect((await single(TRIAL, { emailAddresses: addresses(2) })).status).toBe(200);
  });

  it('a list of certificates goes out whole or not at all', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '5';
    // Two emails, each to two parents and one address in cc.
    expect(await bulk(TRIAL, { ccAddresses: addresses(1, 'cc') })).toEqual(FULL);
    expect(createPDFBuffers).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '6';
    expect((await bulk(TRIAL, { ccAddresses: addresses(1, 'cc') })).body.summary).toMatchObject({ sent: 2, failed: 0 });
    expect(await counted()).toEqual([{ school: TRIAL, sent: 6 }]);
  });

  it('an announcement preview counts each address', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '4';
    expect((await preview(TRIAL, addresses(3))).status).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(3);
    expect(await preview(TRIAL, addresses(2))).toEqual(FULL);
    expect(mockSend).toHaveBeenCalledTimes(3);
  });

  it('several at once never pass the cap together', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '4';
    await authenticatedRequest('get', '/api/student-views', admin(TRIAL)); // makes the admin's account
    const all = await Promise.all([1, 2, 3, 4].map(() => single(TRIAL, { emailAddresses: addresses(2) })));
    expect(all.map((r) => r.status).sort()).toEqual([200, 200, 429, 429]);
    expect(await counted()).toEqual([{ school: TRIAL, sent: 4 }]);
  });

  it('a trial school types at most ten addresses at a time', async () => {
    expect(await single(TRIAL, { emailAddresses: addresses(8), ccAddresses: addresses(3, 'cc') })).toEqual(TOO_MANY);
    expect(await bulk(TRIAL, { ccAddresses: addresses(11, 'cc') })).toEqual(TOO_MANY);
    expect(mockSend).not.toHaveBeenCalled();
    expect(await counted()).toEqual([]);
    expect((await single(TRIAL, { emailAddresses: addresses(8), ccAddresses: addresses(2, 'cc') })).status).toBe(200);
  });

  it('a trial school types one address in each box: several in one string are not one', async () => {
    const ONE_EACH = { status: 400, body: { status: 'failed', code: 'BAD_INPUT', message: 'Enter one email address in each box.' } };
    for (const box of ['a@x.example.test, b@x.example.test', 'a@x.example.test,b@x.example.test', 'a@x.example.test;b@x.example.test', 'a@x.example.test b@x.example.test', 'nobody', 'nobody@', 42, ['a@x.example.test', 'b@x.example.test']]) {
      expect([box, await single(TRIAL, { emailAddresses: ['to@example.test', box] })]).toEqual([box, ONE_EACH]);
      expect([box, await single(TRIAL, { emailAddresses: ['to@example.test'], ccAddresses: [box] })]).toEqual([box, ONE_EACH]);
      expect([box, await bulk(TRIAL, { ccAddresses: [box] })]).toEqual([box, ONE_EACH]);
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect(await counted()).toEqual([]);
    // Spaces around an address and an empty box are no mistake.
    expect((await single(TRIAL, { emailAddresses: [' to@example.test ', ''], ccAddresses: ['  '] })).status).toBe(200);
    expect(await counted()).toEqual([{ school: TRIAL, sent: 1 }]);
  });

  it("several addresses in one box of a student's file count as several", async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '5';
    await pool.query("UPDATE students SET mother_email = 'a@example.test, b@example.test, c@example.test', father_email = NULL WHERE school = $1", [TRIAL]);
    expect(await bulk(TRIAL)).toEqual(FULL); // two students, three addresses each
    expect(mockSend).not.toHaveBeenCalled();
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '6';
    expect((await bulk(TRIAL)).status).toBe(200);
    expect(await counted()).toEqual([{ school: TRIAL, sent: 6 }]);
  });

  it('a founder school types what it always could', async () => {
    const box = 'a@x.example.test, b@x.example.test';
    expect((await single(FOUNDER, { emailAddresses: [box, 'nobody'], ccAddresses: [box] })).status).toBe(200);
    expect(mockSend.mock.calls[0][0]).toMatchObject({ to: [box], cc: [box] });
    expect((await bulk(FOUNDER, { ccAddresses: [box, 'nobody'] })).body.summary).toMatchObject({ sent: 2, failed: 0 });
    expect(await counted()).toEqual([]);
  });

  it('a founder school sends as before: any number, never counted', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
    expect((await single(FOUNDER, { emailAddresses: addresses(12), ccAddresses: addresses(3, 'cc') })).status).toBe(200);
    expect(mockSend.mock.calls[0][0]).toMatchObject({ to: addresses(12), cc: addresses(3, 'cc') });
    expect((await bulk(FOUNDER, { ccAddresses: addresses(11, 'cc') })).body.summary).toMatchObject({ sent: 2, failed: 0 });
    expect((await preview(FOUNDER, addresses(5))).status).toBe(200);
    expect(mockSend).toHaveBeenCalledTimes(8);
    expect(await counted()).toEqual([]);
  });

  it("nothing goes out from a suspended school, not even for the platform owner, whom it doesn't lock out", async () => {
    process.env.PLATFORM_OWNER_EMAILS = admin(FOUNDER).email;
    await authenticatedRequest('get', '/api/student-views', admin(FOUNDER));
    await setSchoolStatus(FOUNDER, { status: 'suspended' });
    const PAUSED = { status: 403, body: { status: 'failed', code: 'SCHOOL_SUSPENDED', message: "This school's account is paused. Contact SchoolMule to restore it." } };
    expect(await single(FOUNDER, { emailAddresses: addresses(1) })).toEqual(PAUSED);
    expect(await bulk(FOUNDER)).toEqual(PAUSED);
    expect(await preview(FOUNDER, addresses(1))).toEqual(PAUSED);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
