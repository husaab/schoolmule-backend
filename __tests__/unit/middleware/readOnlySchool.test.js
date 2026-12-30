// middleware/readOnlySchool.js: a school that stopped paying can read and not
// write. The three things it must never do: stop a school that was here
// before, stop anybody while BILLING is off, or ask the database again.
jest.mock('../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
const db = require('../../../config/database'); // mapped to the mock
const standing = require('../../../services/schools/standing');
const readOnlySchool = require('../../../middleware/readOnlySchool');

const ME = '550e8400-e29b-41d4-a716-446655440001';
const OTHER = '550e8400-e29b-41d4-a716-446655440002';
const OVER = { status: 'active', origin: 'self_serve', billing_exempt: false, trial_ends_at: new Date('2020-01-01T04:59:59.999Z'), subscription_status: null };
const REFUSED = {
  success: false, status: 'failed', code: 'SCHOOL_READ_ONLY',
  message: "Your school's plan has ended, so SchoolMule is read-only. An administrator can choose a plan to carry on.",
};

const answer = (row) => db.query.mockImplementation(async (sql) => (
  sql.includes('/* access:owner */') ? { rows: [{ holds: true }] } : { rows: row ? [row] : [] }));

/** What the middleware did: 'next', or the answer it gave. */
async function run(method, path, user = {}) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  const req = { method, originalUrl: path, user: { userId: ME, school: 'MAPLEGROVE', role: 'ADMIN', email: 'admin@example.test', ...user } };
  await readOnlySchool(req, res, next);
  if (next.mock.calls.length) {
    expect(next.mock.calls).toEqual([[]]);
    expect(res.json).not.toHaveBeenCalled();
    return 'next';
  }
  return { status: res.status.mock.calls[0][0], body: res.json.mock.calls[0][0] };
}
const refused = { status: 402, body: REFUSED };

describe('readOnlySchool', () => {
  const owners = process.env.PLATFORM_OWNER_EMAILS;
  beforeEach(() => { process.env.BILLING = 'on'; standing.refresh(); answer(OVER); });
  afterEach(() => {
    delete process.env.BILLING;
    if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners;
    standing.refresh();
  });

  it.each(['POST', 'PUT', 'PATCH', 'DELETE'])('refuses %s with 402, whoever asks', async (method) => {
    for (const role of ['ADMIN', 'TEACHER', 'PARENT', 'STUDENT']) expect(await run(method, '/api/students', { role })).toEqual(refused);
  });

  it.each(['GET', 'HEAD', 'OPTIONS'])('lets %s through without asking anything', async (method) => {
    expect(await run(method, '/api/students')).toBe('next');
    expect(db.query).not.toHaveBeenCalled();
  });

  it('asks the database once for many writes', async () => {
    for (let i = 0; i < 5; i += 1) await run('POST', '/api/students');
    expect(db.query).toHaveBeenCalledTimes(1);
  });

  it('does nothing, and asks nothing, while BILLING is off', async () => {
    delete process.env.BILLING;
    expect(await run('POST', '/api/students')).toBe('next');
    expect(db.query).not.toHaveBeenCalled();
  });

  it.each([
    ['a founder school', { ...OVER, origin: 'founder' }],
    ['an exempt school', { ...OVER, billing_exempt: true }],
    ['a trial', { ...OVER, trial_ends_at: new Date('2100-01-01T04:59:59.999Z') }],
    ['a school that pays', { ...OVER, stripe_subscription_id: 'sub_1', subscription_status: 'active' }],
    ['a school with no record', null],
  ])('never stops %s', async (_name, row) => {
    answer(row);
    expect(await run('POST', '/api/students')).toBe('next');
  });

  it("lets everything through when the standing can't be read", async () => {
    db.query.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await run('POST', '/api/students')).toBe('next');
  });

  it("never stops the platform owner, but does stop another account holding the address, and a preview of the owner", async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    const owner = { userId: '550e8400-e29b-41d4-a716-4466554400aa', email: 'owner@example.test' };
    expect(await run('POST', '/api/observe/schools', owner)).toBe('next');
    expect(await run('POST', '/api/students', { ...owner, impersonator: { userId: ME } })).toEqual(refused);
    db.query.mockImplementation(async (sql) => (sql.includes('/* access:owner */') ? { rows: [{ holds: false }] } : { rows: [OVER] }));
    expect(await run('POST', '/api/students', { userId: OTHER, email: 'OWNER@example.test' })).toEqual(refused);
  });

  it("lets through paying, signing out, the person's own account and their own notes of what they saw", async () => {
    for (const [method, path] of [
      ['POST', '/api/billing/checkout'], ['POST', '/api/billing/portal'],
      ['POST', '/api/auth/logout'], ['POST', '/api/auth/view'],
      ['PUT', `/api/users/${ME}`], ['PUT', `/api/users/${ME}/password`], ['DELETE', `/api/users/${ME}`], ['PUT', `/api/users/${ME}/password?x=1`],
      ['PUT', '/api/profile/phone'], ['POST', '/api/profile/photo'], ['DELETE', '/api/profile/photo'], ['PUT', '/api/profile/push-device'],
      ['POST', '/api/ai-usage/record'],
      ['POST', '/api/patch-notes/dismiss'], ['POST', '/api/tours/welcome/event'],
    ]) expect([method, path, await run(method, path)]).toEqual([method, path, 'next']);
  });

  it('lets through what only reads or prints but is sent as a POST', async () => {
    for (const path of [
      `/api/reports/student-summary/${OTHER}`, `/api/reports/student-summary/${OTHER}/${ME}?orientation=vertical`,
      `/api/meetings/events/${OTHER}/print?dayId=x`, `/api/meetings/events/${OTHER}/print-day?dayId=all`,
      '/api/student-views/preview', `/api/student-views/${OTHER}/evaluate`, `/api/student-views/${OTHER}/certificates.pdf`,
      '/api/certificate-templates/preview', '/api/certificate-templates/preview.pdf', '/api/certificate-templates/preview.png',
      '/api/report-templates/preview/pdf',
      '/api/media-library/links', '/api/media-library/manifest', '/api/media-library/sharing/look',
    ]) {
      expect([path, await run('POST', path)]).toEqual([path, 'next']);
      expect([path, await run('PUT', path)]).toEqual([path, refused]);
    }
  });

  it('lets nothing through that only looks like one of those', async () => {
    for (const [method, path] of [
      ['PUT', `/api/users/${OTHER}`], ['PUT', `/api/users/${OTHER}/password`], ['DELETE', `/api/users/${OTHER}`],
      ['PUT', `/api/users/${ME}x`], ['PUT', `/api/users/${OTHER}/${ME}`], ['POST', '/api/users'],
      ['POST', '/api/billingx'], ['POST', '/api/students/api/billing'], ['POST', '/api/students?next=/api/billing'], ['POST', '/api/students#/api/billing'],
      ['POST', '/api/authx/logout'], ['POST', '/api/profiles'],
      ['POST', '/api/ai-usage/start'], ['POST', '/api/ai-usage/record/more'],
      ['POST', '/api/patch-notes/create'], ['PATCH', '/api/patch-notes/dismiss'],
      ['POST', '/api/reports'], ['POST', `/api/student-views/${OTHER}/email`], ['POST', '/api/student-views'],
      ['POST', '/api/certificate-templates'], ['POST', '/api/certificate-templates/uploads'],
      ['POST', '/api/media-library/open'], ['POST', '/api/media-library/sharing/add'],
      ['POST', '/api/admin/student-accounts/cards.pdf'], // printing a QR card voids the old one
      ['POST', '/api/assistant/turns'], ['POST', '/api/messaging/conversations'],
      ['POST', `/api/admin/users/${OTHER}/impersonate`],
    ]) expect([method, path, await run(method, path)]).toEqual([method, path, refused]);
  });
});
