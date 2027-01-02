// middleware/readOnlySchool.js: a school that stopped paying can read and not
// write. The three things it must never do: stop a school that was here
// before, stop anybody while BILLING is off, or ask the database again.
jest.mock('../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
const db = require('../../../config/database'); // mapped to the mock
const standing = require('../../../services/schools/standing');
const fs = require('fs');
const path = require('path');
const readOnlySchool = require('../../../middleware/readOnlySchool');
const { AREAS, ROUTES, QUIET, ASKS_AI } = require('../../../config/readOnlyAllowed');
const { inventory } = require('../../helpers/routeInventory');

const { isOpen } = readOnlySchool;

const ME = '550e8400-e29b-41d4-a716-446655440001';
const OTHER = '550e8400-e29b-41d4-a716-446655440002';
const OVER = { status: 'active', origin: 'self_serve', billing_exempt: false, trial_ends_at: new Date('2020-01-01T04:59:59.999Z'), subscription_status: null };
const REFUSED = {
  success: false, status: 'failed', code: 'SCHOOL_READ_ONLY',
  message: "SchoolMule is read-only for your school right now, so this wasn't saved.",
};

const answer = (row) => db.query.mockImplementation(async (sql) => (
  sql.includes('/* access:owner */') ? { rows: [{ holds: true }] } : { rows: row ? [row] : [] }));

/** What the middleware did: 'next', or the answer it gave. */
async function run(method, url, user = {}) {
  const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
  const next = jest.fn();
  const req = { method, originalUrl: url, user: { userId: ME, school: 'MAPLEGROVE', role: 'ADMIN', email: 'admin@example.test', ...user } };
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

  it('lets everything through when the check itself fails, whatever it is that fails, and says so once', async () => {
    const logger = require('../../../logger');
    const said = () => logger.error.mock.calls.filter(([, line]) => /read-only/.test(line));
    const spy = jest.spyOn(standing, 'standingOf');
    logger.error.mockClear();
    // Nothing the check asks may reject; should it, or a request be one nobody foresaw, the school goes on working.
    for (let i = 0; i < 3; i += 1) {
      const next = jest.fn();
      await readOnlySchool({ method: 'POST', originalUrl: '/api/students', get user() { throw new TypeError('no such thing'); } }, {}, next);
      expect(next.mock.calls).toEqual([[]]);
    }
    expect(said()).toHaveLength(1);
    expect(said()[0][0].err).not.toBeInstanceOf(Error); // bare: without what a database adds to its errors
    // Once it works again, the next failure is news.
    expect(await run('POST', '/api/students')).toEqual(refused);
    await readOnlySchool({ method: 'POST', originalUrl: '/api/students', get user() { throw new TypeError('again'); } }, {}, jest.fn());
    expect(said()).toHaveLength(2);
    spy.mockRestore();
  });

  it("never stops the platform owner, but does stop another account holding the address, and a preview of the owner", async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    const owner = { userId: '550e8400-e29b-41d4-a716-4466554400aa', email: 'owner@example.test' };
    expect(await run('POST', '/api/observe/schools', owner)).toBe('next');
    expect(await run('POST', '/api/students', { ...owner, impersonator: { userId: ME } })).toEqual(refused);
    db.query.mockImplementation(async (sql) => (sql.includes('/* access:owner */') ? { rows: [{ holds: false }] } : { rows: [OVER] }));
    expect(await run('POST', '/api/students', { userId: OTHER, email: 'OWNER@example.test' })).toEqual(refused);
  });

  it("lets through paying, signing out and the person's own account", async () => {
    for (const [method, url] of [
      ['POST', '/api/billing/checkout'], ['POST', '/api/billing/payment-method/confirm'], ['POST', '/api/billing/pay-now'], ['PUT', '/api/billing/details'],
      ['PUT', `/api/users/${ME}`], ['PUT', `/api/users/${ME}/password`], ['DELETE', `/api/users/${ME}`], ['PUT', `/api/users/${ME}/password?x=1`],
      ['PUT', '/api/profile/phone'], ['POST', '/api/profile/photo'], ['DELETE', '/api/profile/photo'], ['PUT', '/api/profile/push-device'],
    ]) expect([method, url, await run(method, url)]).toEqual([method, url, 'next']);
  });

  describe('the allow-list (config/readOnlyAllowed.js)', () => {
    const read = (rel) => fs.readFileSync(path.join(__dirname, '../../..', rel), 'utf8');
    const { routes } = inventory({ serverSrc: read('server.js'), readRouter: (file) => read(`routes/${file}.js`) });
    const writes = routes.filter((r) => r.guarded && r.method !== 'GET');
    const shape = (method, route) => `${method} ${route.replace(/:\w+/g, ':x')}`;
    const inArea = (route) => AREAS.some(([area]) => route === area || route.startsWith(`${area}/`));
    // Ahead of the global guard, and so of the check: a browser's own error reports. (So is the message to
    // SchoolMule; it is on the list all the same, so that no change of order closes it.)
    const AHEAD = ['POST /api/observe/client-events'];

    it('gives each line a reason, once', () => {
      for (const line of [...AREAS, ...ROUTES]) expect(line.at(-1).length).toBeGreaterThan(5);
      const paths = ROUTES.map(([method, route]) => shape(method, route));
      expect(new Set(paths).size).toBe(paths.length);
      expect(ROUTES.every(([method]) => method !== 'GET')).toBe(true);
    });

    it('found the whole API (parser sanity)', () => expect(writes.length).toBeGreaterThan(300));

    it('what is answered quietly is real routes too, and none of the open ones', () => {
      const real = new Set(writes.map((r) => shape(r.method, r.path)));
      for (const [method, route] of QUIET) {
        expect(real.has(shape(method, route))).toBe(true);
        expect(isOpen({ method, user: { userId: ME } }, route)).toBe(false);
      }
    });

    it('of all the routes that are not a GET, opens exactly the ones it lists: each is real, and none comes along', () => {
      const open = writes
        .filter((r) => !inArea(r.path) && !AHEAD.includes(`${r.method} ${r.path}`))
        .filter((r) => isOpen({ method: r.method, user: { userId: ME } }, r.path.replace(/:\w+/g, OTHER)))
        .map((r) => shape(r.method, r.path));
      expect([...open].sort()).toEqual(ROUTES.map(([method, route]) => shape(method, route)).sort());
    });

    it('lets each one through the check, and nothing but its own method', async () => {
      for (const [method, route] of ROUTES) {
        const url = `${route.replace(/:\w+/g, OTHER)}?a=1`;
        expect([url, await run(method, url)]).toEqual([url, 'next']);
        expect([url, await run('PUT', url)]).toEqual([url, refused]);
        expect([url, await run(method, `${url.split('?')[0]}/more/of/it`)]).toEqual([url, refused]);
      }
    });
  });

  // server.js mounts /api/auth ahead of the check. What there changes a
  // school's people asks it itself; signing in, out and up must not.
  it('/api/auth: exactly the routes that decide about a school\'s people ask the check', () => {
    const source = fs.readFileSync(path.join(__dirname, '../../../routes/auth.routes.js'), 'utf8');
    const asking = [...source.matchAll(/router\.(\w+)\(\s*['"]([^'"]+)['"][^;]*\breadOnlySchool\b/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(asking.sort()).toEqual(['post /approve-school', 'post /decline-school', 'post /resend-approval-email']);
    expect(AREAS.map(([area]) => area)).not.toContain('/api/auth');
    for (const [, route] of [...ROUTES, ...QUIET]) expect(route.startsWith('/api/auth')).toBe(false);
  });

  // Spends money on answers, and there is none coming in. Nobody was saving anything.
  it('a question to an AI is refused in words about the AI, with the code the clients know', async () => {
    const real = new Set(inventory({
      serverSrc: fs.readFileSync(path.join(__dirname, '../../../server.js'), 'utf8'),
      readRouter: (file) => fs.readFileSync(path.join(__dirname, `../../../routes/${file}.js`), 'utf8'),
    }).routes.map((r) => `${r.method} ${r.path}`));
    expect(ASKS_AI).toEqual(expect.arrayContaining(['/api/assistant/turns', '/api/assistant/transcribe', '/api/assistant/notice', '/api/ai-usage/start']));
    for (const route of ASKS_AI) {
      expect(real.has(`POST ${route}`)).toBe(true);
      expect(await run('POST', route)).toEqual({
        status: 429, body: { success: false, status: 'failed', code: 'AI_LIMIT_SCHOOL_PAUSED', message: "AI features aren't available at your school right now." },
      });
      expect(await run('PUT', route)).toEqual(refused);
    }
  });

  describe('what the apps send on their own', () => {
    it('is answered as done, without reaching its handler, at a read-only school alone', async () => {
      expect(QUIET.length).toBeGreaterThan(0);
      for (const [method, route, why] of QUIET) {
        expect(why.length).toBeGreaterThan(5);
        expect(await run(method, route)).toEqual({ status: 200, body: { status: 'success', data: null } });
        expect(await run('PUT', route)).toEqual(refused);
        expect(await run(method, `${route}/more`)).toEqual(refused);
      }
      answer({ ...OVER, trial_ends_at: new Date('2100-01-01T04:59:59.999Z') });
      standing.refresh();
      for (const [method, route] of QUIET) expect(await run(method, route)).toBe('next');
    });
  });

  it('lets nothing through that only looks like one of those', async () => {
    for (const [method, url] of [
      ['PUT', `/api/users/${OTHER}`], ['PUT', `/api/users/${OTHER}/password`], ['DELETE', `/api/users/${OTHER}`],
      ['PUT', `/api/users/${ME}x`], ['PUT', `/api/users/${OTHER}/${ME}`], ['POST', '/api/users'],
      ['POST', '/api/billingx'], ['POST', '/api/students/api/billing'], ['POST', '/api/students?next=/api/billing'], ['POST', '/api/students#/api/billing'],
      ['POST', '/api/authx/logout'], ['POST', '/api/profiles'],
      // Printing a sheet of sign-in cards makes new ones: the cards in use would stop working.
      ['POST', '/api/admin/student-accounts/cards.pdf'], ['POST', `/api/classroom/classes/${OTHER}/qr-cards.pdf`],
      ['POST', '/api/staff-check-in/tap'], ['POST', '/api/staff-check-in/seen/x'],
      ['POST', '/api/ai-usage/record/more'],
      ['POST', '/api/patch-notes/create'], ['PATCH', '/api/patch-notes/dismiss'],
      ['POST', '/api/reports'], ['POST', `/api/student-views/${OTHER}/email`], ['POST', '/api/student-views'],
      ['POST', '/api/certificate-templates'], ['POST', '/api/certificate-templates/uploads'],
      ['POST', '/api/media-library/open'], ['POST', '/api/media-library/sharing/add'],
      ['POST', '/api/admin/student-accounts/cardsXpdf'], ['POST', '/api/admin/student-accounts/qr/void'],
      // What Muley prepared is saved, and files are kept, by routes of their own.
      ['POST', `/api/assistant/actions/${OTHER}/apply`], ['POST', '/api/assistant/attachments'],
      // Queues work, or sends an email.
      ['POST', '/api/report-generation/runs'], ['POST', '/api/report-cards/generate'], ['POST', '/api/report-cards/generate/bulk'],
      ['POST', '/api/jk/report-card/generate'], ['POST', '/api/sk/progress-report/generate/bulk'], ['POST', '/api/progress-reports/generate'],
      ['POST', `/api/agendas/${OTHER}/generate`], ['POST', '/api/announcements/preview-email'], ['POST', `/api/assessment-publications/classes/${OTHER}/preview-email`],
      ['POST', '/api/messaging/conversations'], ['POST', `/api/messaging/conversations/${OTHER}/messages`], ['POST', `/api/announcements/${OTHER}/ack`],
      ['POST', `/api/admin/users/${OTHER}/impersonate`],
      // Tuition statements: what writes to families or to the person, and the school's own words and records.
      ['POST', '/api/finance/statements/send'], ['POST', `/api/finance/statements/families/${OTHER}/test`], ['POST', `/api/finance/statements/runs/${OTHER}/retry`],
      ['POST', `/api/finance/statements/runs/${OTHER}/items/${OTHER}/resend`], ['POST', `/api/finance/statements/runs/${OTHER}/cancel`], ['DELETE', `/api/finance/statements/runs/${OTHER}`],
      ['PUT', '/api/finance/statements/settings'], ['POST', '/api/finance/statements/settings/reset'],
      ['PUT', '/api/students/homeroom'], ['POST', '/api/email/contact'],
    ]) expect([method, url, await run(method, url)]).toEqual([method, url, refused]);
  });
});
