// Integration: free timetable workspaces saved with a 6-digit email code, no
// password, against the real test database. Resend is mocked (nothing is ever
// sent); every person, school and address is made up.

const mockSend = jest.fn();
jest.mock('../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));

const crypto = require('crypto');
const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const logger = require('../../../logger');
const { mapleSetup, leagueSetup } = require('../../unit/services/timetable/setupFixtures');

const OWNER = 'owner@example.test';
const ENDED = { ok: false, message: 'Your session ended. Sign in with your email to see your timetables.' };
const NO_TIMETABLES = "We don't have any timetables for this email yet. Describe your week to make your first one.";
const WRONG = "That code didn't work. Check it, or send a new one.";
const LEAD_KEYS = [
  'id', 'orgName', 'contactName', 'role', 'email', 'template', 'runsUsed', 'scheduleCount',
  'marketingConsent', 'moveRequestedAt', 'wantMoreAt', 'createdAt', 'lastActiveAt',
].sort();

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `198.51.100.${ipCounter}`;
};

const app = () => getApp();
const post = (url, ip = nextIp()) => request(app()).post(url).set('X-Real-IP', ip);
const withToken = (method, url, token, ip = nextIp()) => {
  const req = request(app())[method](url).set('X-Real-IP', ip);
  return token ? req.set('X-Workspace-Token', token) : req;
};

const sentTo = (email) => mockSend.mock.calls.map(([msg]) => msg).filter((m) => [].concat(m.to).includes(email));
const lastCode = (email) => {
  const mails = sentTo(email).filter((m) => m.subject === 'Your SchoolMule timetable code');
  const m = /\b(\d{6})\b/.exec(mails.at(-1)?.text || '');
  return m && m[1];
};
const ownerMails = () => sentTo(OWNER);
const waitFor = async (check, ms = 2000) => {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error('Timed out waiting');
    await new Promise((r) => setTimeout(r, 20));
  }
};

const requestCode = (email, ip) => post('/api/timetable/auth/request-code', ip).send({ email });
const verify = (body, ip) => post('/api/timetable/auth/verify', ip).send(body);

const details = (extra = {}) => ({
  schoolName: 'Maple Grove Academy',
  personName: 'Test Teacher',
  role: 'Principal',
  marketingConsent: false,
  template: 'school',
  ...extra,
});

/** A new workspace through the real code flow: { token, workspace, res }. */
async function makeWorkspace(email, extra = {}, ip = nextIp()) {
  const asked = await requestCode(email, ip);
  expect(asked.status).toBe(200);
  const res = await verify({ email, code: lastCode(email), ...details(extra) }, ip);
  expect(res.status).toBe(200);
  return { token: res.body.token, workspace: res.body.workspace, res };
}

const rowFor = async (email) => (await getTestPool().query('SELECT * FROM timetable_workspaces WHERE email = $1', [email])).rows[0];
const codeRows = async (email) => (await getTestPool().query('SELECT * FROM timetable_email_codes WHERE email = $1', [email])).rows;
const sha256 = (v) => crypto.createHash('sha256').update(v).digest('hex');

const LEVELS = ['info', 'warn', 'error', 'debug', 'fatal', 'trace'];
const spyLogs = () => LEVELS.map((level) => jest.spyOn(logger, level));
const logged = (spies) => JSON.stringify(spies.flatMap((s) => s.mock.calls));

let savedEnv;
beforeAll(() => {
  getApp();
  savedEnv = { owners: process.env.PLATFORM_OWNER_EMAILS, pepper: process.env.TIMETABLE_CODE_PEPPER };
  process.env.PLATFORM_OWNER_EMAILS = OWNER;
  process.env.TIMETABLE_CODE_PEPPER = 'integration-test-pepper-not-a-real-secret';
});
afterAll(() => {
  for (const [key, value] of [['PLATFORM_OWNER_EMAILS', savedEnv.owners], ['TIMETABLE_CODE_PEPPER', savedEnv.pepper]]) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});
beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
});
afterEach(() => jest.restoreAllMocks());

describe('POST /api/timetable/auth/request-code', () => {
  it('emails a 6-digit code through the email helper and answers {sent:true}', async () => {
    const res = await requestCode('new.person@example.test');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: true });
    const [mail] = sentTo('new.person@example.test');
    expect(mail.subject).toBe('Your SchoolMule timetable code');
    expect(mail.from).toMatch(/SchoolMule/);
    expect(mail.html).toContain(lastCode('new.person@example.test'));
    expect(mail.text).toContain('It works for 10 minutes.');
    expect(mail.text).toContain("If you didn't ask for this, you can ignore this email.");
    expect(mail.html).not.toMatch(/unsubscribe|tips|news/i);
  });

  it('answers the same for an email that has a workspace and one that does not', async () => {
    await makeWorkspace('known.person@example.test');
    const known = await requestCode('known.person@example.test');
    const unknown = await requestCode('nobody.yet@example.test');
    expect(known.status).toBe(200);
    expect(unknown.status).toBe(200);
    expect(known.body).toEqual(unknown.body);
    expect(sentTo('nobody.yet@example.test')).toHaveLength(1);
  });

  it('trims and lowercases the email', async () => {
    await requestCode('  Mixed.Case@Example.TEST ');
    expect(sentTo('mixed.case@example.test')).toHaveLength(1);
    expect(await codeRows('mixed.case@example.test')).toHaveLength(1);
  });

  it('stores only a hash of the code, good for 10 minutes', async () => {
    await requestCode('hash.check@example.test');
    const code = lastCode('hash.check@example.test');
    const [row] = await codeRows('hash.check@example.test');
    expect(row.code_hash).toMatch(/^[0-9a-f]{64}$/);
    expect(JSON.stringify(row)).not.toContain(code);
    expect(row.attempts).toBe(0);
    const minutes = (new Date(row.expires_at) - new Date(row.created_at)) / 60000;
    expect(minutes).toBeCloseTo(10, 1);
  });

  it('never logs the code or the email', async () => {
    const spies = spyLogs();
    await requestCode('quiet.person@example.test');
    const code = lastCode('quiet.person@example.test');
    await verify({ email: 'quiet.person@example.test', code: code === '000000' ? '111111' : '000000' });
    const res = await verify({ email: 'quiet.person@example.test', code, ...details() });
    expect(res.status).toBe(200);
    const text = logged(spies);
    expect(text).not.toContain(code);
    expect(text).not.toContain('quiet.person@example.test');
    expect(text).not.toContain(res.body.token);
  });

  it('refuses an email that does not look right', async () => {
    const res = await requestCode('not-an-email');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: "That email doesn't look right. Check it and try again." });
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('a new request supersedes the old code', async () => {
    const ip = nextIp();
    await requestCode('two.codes@example.test', ip);
    const first = lastCode('two.codes@example.test');
    await requestCode('two.codes@example.test', ip);
    const second = lastCode('two.codes@example.test');
    expect(await codeRows('two.codes@example.test')).toHaveLength(1);
    if (first !== second) {
      const old = await verify({ email: 'two.codes@example.test', code: first, ...details() }, ip);
      expect(old.status).toBe(401);
    }
    const fresh = await verify({ email: 'two.codes@example.test', code: second, ...details() }, ip);
    expect(fresh.status).toBe(200);
  });

  it('clears codes that ran out over a day ago, and keeps the rest', async () => {
    await getTestPool().query(
      `INSERT INTO timetable_email_codes (email, code_hash, expires_at)
       VALUES ('long.gone@example.test', 'x', now() - interval '2 days'), ('just.gone@example.test', 'y', now() - interval '1 hour')`,
    );
    require('../../../services/timetable/emailCode')._resetCleanupClock();
    await requestCode('cleaner@example.test');
    const gone = async () => (await codeRows('long.gone@example.test')).length === 0;
    for (let i = 0; i < 50 && !(await gone()); i += 1) await new Promise((r) => setTimeout(r, 20));
    expect(await codeRows('long.gone@example.test')).toHaveLength(0);
    expect(await codeRows('just.gone@example.test')).toHaveLength(1);
  });

  it('answers 502 when the code email cannot be sent', async () => {
    mockSend.mockResolvedValue({ data: null, error: { name: 'application_error', message: 'Resend is down' } });
    const res = await requestCode('unlucky.person@example.test');
    expect(res.status).toBe(502);
    expect(res.body.ok).toBe(false);
    expect(res.body.message).toMatch(/couldn't send/i);
  });

  it('keeps the code you already have working when a resend fails', async () => {
    const ip = nextIp();
    await requestCode('resend.fails@example.test', ip);
    const first = lastCode('resend.fails@example.test');
    const before = await codeRows('resend.fails@example.test');
    mockSend.mockResolvedValue({ data: null, error: { name: 'application_error', message: 'Resend is down' } });
    expect((await requestCode('resend.fails@example.test', ip)).status).toBe(502);
    const after = await codeRows('resend.fails@example.test');
    expect(after).toHaveLength(1);
    expect(after[0].code_hash).toBe(before[0].code_hash);
    mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
    const res = await verify({ email: 'resend.fails@example.test', code: first, ...details() }, ip);
    expect(res.status).toBe(200);
  });

  const seedToday = (key, count) => getTestPool().query(
    `INSERT INTO timetable_limit_counters (key, window_start, count)
     VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 86400) * 86400), $2)`,
    [key, count],
  );

  it('is limited to 10 codes a day per email, in its own counter', async () => {
    const { emailKey } = require('../../../services/timetable/emailCode');
    await seedToday(`codeRequest:email@86400:${emailKey('daily.person@example.test')}`, 10);
    const res = await requestCode('daily.person@example.test');
    expect(res.status).toBe(429);
    expect(res.body.message).toMatch(/Try again/);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('stops sending codes for everyone after 3000 in a day', async () => {
    await seedToday('codeRequest:global:all', 3000);
    const res = await requestCode('late.person@example.test');
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('is limited to 5 codes an hour per email, keyed without the email itself', async () => {
    for (let i = 0; i < 5; i += 1) expect((await requestCode('busy.person@example.test')).status).toBe(200);
    const res = await requestCode('busy.person@example.test');
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) });
    expect(res.body.message).toMatch(/Try again in/);
    const { rows } = await getTestPool().query("SELECT key FROM timetable_limit_counters WHERE key LIKE 'codeRequest:email:%'");
    expect(rows.length).toBeGreaterThan(0);
    expect(JSON.stringify(rows)).not.toContain('busy.person');
  });
});

describe('POST /api/timetable/auth/verify: a new email', () => {
  it('makes the workspace and answers {token, workspace}', async () => {
    const { res } = await makeWorkspace('first.save@example.test', { setup: mapleSetup() });
    expect(Object.keys(res.body).sort()).toEqual(['token', 'workspace']);
    expect(res.body.token).toMatch(/^[A-Za-z0-9_-]{43,}$/);
    expect(res.body.workspace).toMatchObject({
      email: 'first.save@example.test',
      schoolName: 'Maple Grove Academy',
      personName: 'Test Teacher',
      role: 'Principal',
      template: 'school',
      runsUsed: 0,
      runsLeft: 3,
      marketingConsent: false,
      moveRequestedAt: null,
      wantMoreAt: null,
    });
    expect(res.body.workspace.setup).toEqual(mapleSetup());
    expect(res.body.workspace).not.toHaveProperty('tokenHash');
    expect(res.body.workspace).not.toHaveProperty('token_hash');
  });

  it('stores the token hashed, never in plain text, for 90 days', async () => {
    const { token } = await makeWorkspace('hashed.token@example.test');
    const row = await rowFor('hashed.token@example.test');
    expect(row.token_hash).toBe(sha256(token));
    expect(JSON.stringify(row)).not.toContain(token);
    const days = (new Date(row.token_expires_at) - Date.now()) / 86400000;
    expect(days).toBeGreaterThan(89.9);
    expect(days).toBeLessThan(90.1);
  });

  it('uses the code once', async () => {
    const ip = nextIp();
    await requestCode('once.only@example.test', ip);
    const code = lastCode('once.only@example.test');
    expect((await verify({ email: 'once.only@example.test', code, ...details() }, ip)).status).toBe(200);
    expect(await codeRows('once.only@example.test')).toHaveLength(0);
    const again = await verify({ email: 'once.only@example.test', code }, ip);
    expect(again.status).toBe(401);
    expect(again.body).toEqual({ ok: false, message: WRONG });
  });

  it('leaves marketing consent off by default, with no consent time', async () => {
    await makeWorkspace('no.tips@example.test');
    const row = await rowFor('no.tips@example.test');
    expect(row.marketing_consent).toBe(false);
    expect(row.consent_at).toBeNull();
  });

  it('stores consent with its time only when the box was ticked', async () => {
    const { workspace } = await makeWorkspace('yes.tips@example.test', { marketingConsent: true });
    expect(workspace.marketingConsent).toBe(true);
    const row = await rowFor('yes.tips@example.test');
    expect(row.marketing_consent).toBe(true);
    expect(Math.abs(new Date(row.consent_at) - Date.now())).toBeLessThan(60000);

    await makeWorkspace('string.tips@example.test', { marketingConsent: 'true' });
    expect((await rowFor('string.tips@example.test')).marketing_consent).toBe(false);
  });

  it('keeps a valid setup, and with a broken one still makes the workspace and says what is wrong', async () => {
    const broken = { ...mapleSetup(), defaultMinutes: 0 };
    const { res } = await makeWorkspace('broken.setup@example.test', { setup: broken });
    expect(res.body.token).toBeTruthy();
    expect(typeof res.body.setupError).toBe('string');
    expect(res.body.setupError.length).toBeGreaterThan(0);
    expect(res.body.workspace.setup).toBeNull();
    expect((await rowFor('broken.setup@example.test')).setup).toBeNull();
  });

  it('takes its template from the request, e.g. a league', async () => {
    const { workspace } = await makeWorkspace('league.person@example.test', {
      schoolName: 'Riverside Youth Soccer', role: 'Organizer', template: 'league', setup: leagueSetup(),
    });
    expect(workspace.template).toBe('league');
  });

  it('tells the owner about the new workspace, with no setup in the email', async () => {
    await makeWorkspace('owner.hears@example.test', { setup: mapleSetup() });
    await waitFor(() => ownerMails().length === 1);
    const [mail] = ownerMails();
    for (const shown of ['Maple Grove Academy', 'Test Teacher', 'Principal', 'owner.hears@example.test']) expect(mail.html).toContain(shown);
    expect(mail.html).not.toContain('Other Teacher');
    expect(mail.html).not.toContain('Grade 4');
  });

  it('still answers when the owner email fails', async () => {
    mockSend.mockImplementation(async (msg) => {
      if ([].concat(msg.to).includes(OWNER)) throw new Error('Resend is down');
      return { data: { id: 'email-1' }, error: null };
    });
    const error = jest.spyOn(logger, 'error');
    const { res } = await makeWorkspace('owner.down@example.test');
    expect(res.status).toBe(200);
    await waitFor(() => error.mock.calls.some(([obj]) => obj && obj.kind === 'new_workspace'));
  });

  it('refuses a sign-in for an email with no workspace, and makes nothing', async () => {
    const ip = nextIp();
    await requestCode('stranger@example.test', ip);
    const res = await verify({ email: 'stranger@example.test', code: lastCode('stranger@example.test') }, ip);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: NO_TIMETABLES });
    expect(await rowFor('stranger@example.test')).toBeUndefined();
    // The code still works for making the workspace.
    const made = await verify({ email: 'stranger@example.test', code: lastCode('stranger@example.test'), ...details() }, ip);
    expect(made.status).toBe(200);
  });

  it('asks for a name when making a workspace without one', async () => {
    const ip = nextIp();
    await requestCode('nameless@example.test', ip);
    const res = await verify({ email: 'nameless@example.test', code: lastCode('nameless@example.test'), ...details({ personName: '  ' }) }, ip);
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(await rowFor('nameless@example.test')).toBeUndefined();
  });

  it('is limited to 5 new workspaces a day per address; signing in is not', async () => {
    const ip = nextIp();
    for (let i = 0; i < 5; i += 1) await makeWorkspace(`maker.${i}@example.test`, {}, ip);
    await requestCode('maker.5@example.test', ip);
    const sixth = await verify({ email: 'maker.5@example.test', code: lastCode('maker.5@example.test'), ...details() }, ip);
    expect(sixth.status).toBe(429);
    expect(sixth.body.error).toBe('RATE_LIMITED');
    expect(await rowFor('maker.5@example.test')).toBeUndefined();

    await requestCode('maker.0@example.test', ip);
    const signIn = await verify({ email: 'maker.0@example.test', code: lastCode('maker.0@example.test') }, ip);
    expect(signIn.status).toBe(200);
  });
});

describe('POST /api/timetable/auth/verify: codes', () => {
  it('locks a code after 5 wrong tries, even for the right code', async () => {
    const ip = nextIp();
    await requestCode('five.tries@example.test', ip);
    const code = lastCode('five.tries@example.test');
    const wrong = String((Number(code) + 1) % 1000000).padStart(6, '0');
    for (let i = 0; i < 5; i += 1) {
      const res = await verify({ email: 'five.tries@example.test', code: wrong, ...details() }, ip);
      expect(res.status).toBe(401);
      expect(res.body).toEqual({ ok: false, message: WRONG });
    }
    const right = await verify({ email: 'five.tries@example.test', code, ...details() }, ip);
    expect(right.status).toBe(401);
    expect(right.body.message).toMatch(/send a new one/i);
    expect(right.body.message).not.toBe(WRONG);
    expect(await rowFor('five.tries@example.test')).toBeUndefined();

    // A new code starts over.
    await requestCode('five.tries@example.test', ip);
    const fresh = await verify({ email: 'five.tries@example.test', code: lastCode('five.tries@example.test'), ...details() }, ip);
    expect(fresh.status).toBe(200);
  });

  it('refuses an expired code', async () => {
    const ip = nextIp();
    await requestCode('too.late@example.test', ip);
    await getTestPool().query("UPDATE timetable_email_codes SET expires_at = now() - interval '1 second' WHERE email = 'too.late@example.test'");
    const res = await verify({ email: 'too.late@example.test', code: lastCode('too.late@example.test'), ...details() }, ip);
    expect(res.status).toBe(401);
    expect(res.body.message).toMatch(/expired/i);
    expect(await rowFor('too.late@example.test')).toBeUndefined();
  });

  it('refuses a code that is not 6 digits without counting a try', async () => {
    const ip = nextIp();
    await requestCode('short.code@example.test', ip);
    const res = await verify({ email: 'short.code@example.test', code: '12345', ...details() }, ip);
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'Type the 6 digits from the email.' });
    expect((await codeRows('short.code@example.test'))[0].attempts).toBe(0);
  });

  it('is limited per address', async () => {
    const ip = nextIp();
    let last;
    for (let i = 0; i < 31; i += 1) last = await verify({ email: 'guesser@example.test', code: '000000' }, ip);
    expect(last.status).toBe(429);
    expect(last.body.error).toBe('RATE_LIMITED');
  });
});

describe('POST /api/timetable/auth/verify: signing in again', () => {
  it('rotates the token: the old one stops working', async () => {
    const ip = nextIp();
    const { token: first } = await makeWorkspace('two.devices@example.test', {}, ip);
    await requestCode('two.devices@example.test', ip);
    const res = await verify({ email: 'two.devices@example.test', code: lastCode('two.devices@example.test') }, ip);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['token', 'workspace']);
    expect(res.body.token).not.toBe(first);
    expect((await withToken('get', '/api/timetable/workspace', first)).status).toBe(401);
    expect((await withToken('get', '/api/timetable/workspace', res.body.token)).status).toBe(200);
  });

  it('never changes consent or the stored names, and sends the owner nothing', async () => {
    const ip = nextIp();
    await makeWorkspace('steady.person@example.test', { marketingConsent: false }, ip);
    await waitFor(() => ownerMails().length === 1);
    mockSend.mockClear();
    await requestCode('steady.person@example.test', ip);
    const res = await verify({
      email: 'steady.person@example.test',
      code: lastCode('steady.person@example.test'),
      ...details({ schoolName: 'Another Name Academy', personName: 'Other Person', role: 'Teacher', marketingConsent: true, template: 'camp' }),
      setup: leagueSetup(),
    }, ip);
    expect(res.status).toBe(200);
    expect(res.body.workspace).toMatchObject({ schoolName: 'Maple Grove Academy', personName: 'Test Teacher', role: 'Principal', template: 'school', marketingConsent: false });
    const row = await rowFor('steady.person@example.test');
    expect(row.marketing_consent).toBe(false);
    expect(row.consent_at).toBeNull();
    expect(row.setup).toBeNull();
    await new Promise((r) => setTimeout(r, 100));
    expect(ownerMails()).toHaveLength(0);
  });

  it('signs in whatever case the email is typed in', async () => {
    const ip = nextIp();
    await makeWorkspace('case.person@example.test', {}, ip);
    await requestCode('CASE.Person@Example.test', ip);
    const res = await verify({ email: ' Case.Person@EXAMPLE.test', code: lastCode('case.person@example.test') }, ip);
    expect(res.status).toBe(200);
    expect(res.body.workspace.email).toBe('case.person@example.test');
  });
});

describe('requireWorkspace', () => {
  it('answers 401 with the plain message for a missing, unknown or expired token', async () => {
    const missing = await withToken('get', '/api/timetable/workspace', null);
    expect(missing.status).toBe(401);
    expect(missing.body).toEqual(ENDED);

    const unknown = await withToken('get', '/api/timetable/workspace', crypto.randomBytes(32).toString('base64url'));
    expect(unknown.status).toBe(401);
    expect(unknown.body).toEqual(ENDED);

    const junk = await withToken('get', '/api/timetable/workspace', "' OR 1=1 --");
    expect(junk.status).toBe(401);

    const { token } = await makeWorkspace('expired.token@example.test');
    await getTestPool().query("UPDATE timetable_workspaces SET token_expires_at = now() - interval '1 second' WHERE email = 'expired.token@example.test'");
    const expired = await withToken('get', '/api/timetable/workspace', token);
    expect(expired.status).toBe(401);
    expect(expired.body).toEqual(ENDED);
  });

  it('never takes a SchoolMule session instead', async () => {
    const res = await authenticatedRequest('get', '/api/timetable/workspace');
    expect(res.status).toBe(401);
  });

  it('updates last_active_at', async () => {
    const { token } = await makeWorkspace('active.person@example.test');
    await getTestPool().query("UPDATE timetable_workspaces SET last_active_at = now() - interval '3 days' WHERE email = 'active.person@example.test'");
    expect((await withToken('get', '/api/timetable/workspace', token)).status).toBe(200);
    const row = await rowFor('active.person@example.test');
    expect(Math.abs(new Date(row.last_active_at) - Date.now())).toBeLessThan(60000);
  });

  it('allows the X-Workspace-Token header across origins', async () => {
    const res = await request(app())
      .options('/api/timetable/workspace')
      .set('Origin', 'http://localhost:3000')
      .set('Access-Control-Request-Method', 'PUT')
      .set('Access-Control-Request-Headers', 'content-type,x-workspace-token');
    expect(res.status).toBeLessThan(300);
    expect(String(res.headers['access-control-allow-headers']).toLowerCase()).toContain('x-workspace-token');
  });
});

describe('workspace paths that are not there yet', () => {
  const NOT_YET = { ok: false, message: "That isn't available yet." };

  it('answer 404 in plain words, with a token or without, never the sign-in 401', async () => {
    const { token } = await makeWorkspace('early.caller@example.test');
    for (const [method, url] of [['get', '/api/timetable/workspace/not-a-route'], ['post', '/api/timetable/workspace/later/thing'], ['patch', '/api/timetable/workspace']]) {
      for (const t of [token, null]) {
        const res = await withToken(method, url, t);
        expect(res.status).toBe(404);
        expect(res.body).toEqual(NOT_YET);
      }
    }
  });

  it('leave the real workspace routes alone', async () => {
    expect((await withToken('get', '/api/timetable/workspace', null)).status).toBe(401);
  });
});

describe('GET and PUT /api/timetable/workspace', () => {
  it('reads the workspace with its setup', async () => {
    const { token } = await makeWorkspace('reader@example.test', { setup: mapleSetup() });
    const res = await withToken('get', '/api/timetable/workspace', token);
    expect(res.status).toBe(200);
    expect(res.body.workspace).toMatchObject({ email: 'reader@example.test', schoolName: 'Maple Grove Academy', runsLeft: 3 });
    expect(res.body.workspace.setup).toEqual(mapleSetup());
  });

  it('saves a valid setup', async () => {
    const { token } = await makeWorkspace('saver@example.test');
    const res = await withToken('put', '/api/timetable/workspace/setup', token).send({ setup: mapleSetup() });
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect((await rowFor('saver@example.test')).setup).toEqual(mapleSetup());
  });

  it('refuses an invalid setup with the plain errors and keeps the old one', async () => {
    const { token } = await makeWorkspace('fixer@example.test', { setup: mapleSetup() });
    const res = await withToken('put', '/api/timetable/workspace/setup', token).send({ setup: { ...mapleSetup(), defaultMinutes: 0 } });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(typeof res.body.message).toBe('string');
    expect(Array.isArray(res.body.errors)).toBe(true);
    expect(res.body.errors.length).toBeGreaterThan(0);
    expect((await rowFor('fixer@example.test')).setup).toEqual(mapleSetup());

    const none = await withToken('put', '/api/timetable/workspace/setup', token).send({});
    expect(none.status).toBe(400);
  });

  it('reads no body before the token is checked', async () => {
    const res = await withToken('put', '/api/timetable/workspace/setup', null)
      .set('Content-Type', 'application/json')
      .send('{not json');
    expect(res.status).toBe(401);
    expect(res.body).toEqual(ENDED);
  });
});

describe('DELETE /api/timetable/workspace', () => {
  it('removes the workspace and its codes; the token stops working', async () => {
    const ip = nextIp();
    const { token } = await makeWorkspace('leaving@example.test', { setup: mapleSetup() }, ip);
    await requestCode('leaving@example.test', ip);
    expect(await codeRows('leaving@example.test')).toHaveLength(1);
    const other = await makeWorkspace('staying@example.test');

    const res = await withToken('delete', '/api/timetable/workspace', token);
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ok: true });
    expect(await rowFor('leaving@example.test')).toBeUndefined();
    expect(await codeRows('leaving@example.test')).toHaveLength(0);
    expect((await withToken('get', '/api/timetable/workspace', token)).status).toBe(401);
    expect((await withToken('get', '/api/timetable/workspace', other.token)).status).toBe(200);
  });

  it('keeps the free timetables used: the same email signing up again has none left', async () => {
    const ip = nextIp();
    const email = 'used.them.all@example.test';
    const { token, workspace } = await makeWorkspace(email, {}, ip);
    await getTestPool().query('UPDATE timetable_workspaces SET runs_used = 3 WHERE id = $1', [workspace.id]);
    expect((await withToken('delete', '/api/timetable/workspace', token)).status).toBe(200);
    expect(await rowFor(email)).toBeUndefined();

    await requestCode(email, ip);
    const again = await verify({ email, code: lastCode(email), ...details({ schoolName: 'Fresh Start Academy' }) }, ip);
    expect(again.status).toBe(200);
    expect(again.body.workspace).toMatchObject({ schoolName: 'Fresh Start Academy', runsUsed: 3, runsLeft: 0 });
  });

  it('keeps only a keyed hash of the email and the count: no email and no name', async () => {
    const ip = nextIp();
    const email = 'gone.for.good@example.test';
    const { token, workspace } = await makeWorkspace(email, { personName: 'Leaving Person' }, ip);
    await getTestPool().query('UPDATE timetable_workspaces SET runs_used = 2 WHERE id = $1', [workspace.id]);
    expect((await withToken('delete', '/api/timetable/workspace', token)).status).toBe(200);

    const { emailKey } = require('../../../services/timetable/emailCode');
    const { rows } = await getTestPool().query('SELECT * FROM timetable_email_runs');
    expect(rows).toEqual([{ email_key: emailKey(email), runs_used: 2, updated_at: expect.any(Date) }]);
    const stored = JSON.stringify(rows);
    for (const words of [email, 'gone.for.good', 'Leaving Person', 'Maple Grove Academy']) expect(stored).not.toContain(words);
  });

  it('never lowers the count kept: a second delete with fewer used keeps the higher one', async () => {
    const ip = nextIp();
    const email = 'came.back@example.test';
    const first = await makeWorkspace(email, {}, ip);
    await getTestPool().query('UPDATE timetable_workspaces SET runs_used = 2 WHERE id = $1', [first.workspace.id]);
    await withToken('delete', '/api/timetable/workspace', first.token);
    await requestCode(email, ip);
    const second = await verify({ email, code: lastCode(email), ...details() }, ip);
    expect(second.body.workspace).toMatchObject({ runsUsed: 2, runsLeft: 1 });
    // Brought down by hand: the kept count stays the higher of the two.
    await getTestPool().query('UPDATE timetable_workspaces SET runs_used = 1 WHERE id = $1', [second.body.workspace.id]);
    await withToken('delete', '/api/timetable/workspace', second.body.token);
    const { rows } = await getTestPool().query('SELECT runs_used FROM timetable_email_runs');
    expect(rows).toEqual([{ runs_used: 2 }]);
  });

  it('keeps nothing for an email that never used a free timetable', async () => {
    const { token } = await makeWorkspace('never.built@example.test');
    expect((await withToken('delete', '/api/timetable/workspace', token)).status).toBe(200);
    expect((await getTestPool().query('SELECT * FROM timetable_email_runs')).rows).toEqual([]);
  });

  it('its migration can run again, and makes the same table as the test database has', async () => {
    const pool = getTestPool();
    const sql = require('fs').readFileSync(require('path').join(__dirname, '../../../database/migrations/timetable_email_runs_migration.sql'), 'utf8');
    await pool.query(sql);
    await pool.query(sql);
    const { rows } = await pool.query(
      `SELECT column_name, data_type, is_nullable FROM information_schema.columns
        WHERE table_name = 'timetable_email_runs' ORDER BY ordinal_position`,
    );
    expect(rows).toEqual([
      { column_name: 'email_key', data_type: 'text', is_nullable: 'NO' },
      { column_name: 'runs_used', data_type: 'integer', is_nullable: 'NO' },
      { column_name: 'updated_at', data_type: 'timestamp with time zone', is_nullable: 'NO' },
    ]);
  });
});

describe('move-request and want-more', () => {
  it('sets the move request time and tells the owner, once a day at most', async () => {
    const { token } = await makeWorkspace('mover@example.test');
    await waitFor(() => ownerMails().length === 1);
    mockSend.mockClear();
    const res = await withToken('post', '/api/timetable/workspace/move-request', token);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(true);
    expect((await rowFor('mover@example.test')).move_requested_at).not.toBeNull();
    await waitFor(() => ownerMails().length === 1);
    const [mail] = ownerMails();
    expect(mail.html).toContain('Maple Grove Academy');
    expect(mail.html).toContain('mover@example.test');

    expect((await withToken('post', '/api/timetable/workspace/move-request', token)).status).toBe(200);
    await new Promise((r) => setTimeout(r, 100));
    expect(ownerMails()).toHaveLength(1);
  });

  it('sets the wants more time and tells the owner', async () => {
    const { token } = await makeWorkspace('more.please@example.test', { schoolName: 'Lakeside Day Camp', role: 'Director', template: 'camp' });
    await waitFor(() => ownerMails().length === 1);
    mockSend.mockClear();
    const res = await withToken('post', '/api/timetable/workspace/want-more', token);
    expect(res.status).toBe(200);
    expect((await rowFor('more.please@example.test')).wants_more_at).not.toBeNull();
    await waitFor(() => ownerMails().length === 1);
    expect(ownerMails()[0].html).toContain('Lakeside Day Camp');
    expect(ownerMails()[0].html).toContain('more.please@example.test');
  });

  it('needs a workspace token', async () => {
    for (const url of ['/api/timetable/workspace/move-request', '/api/timetable/workspace/want-more']) {
      const res = await withToken('post', url, null);
      expect(res.status).toBe(401);
      expect(res.body).toEqual(ENDED);
    }
  });
});

describe('GET /api/observe/timetable-workspaces', () => {
  const ownerToken = { userId: '550e8400-e29b-41d4-a716-4466554400aa', email: OWNER, role: 'ADMIN' };

  it('is for the platform owner only', async () => {
    const res = await authenticatedRequest('get', '/api/observe/timetable-workspaces', { email: 'admin@example.test' });
    expect(res.status).toBe(403);
  });

  it('lists the leads newest first, without the setup', async () => {
    await makeWorkspace('older.lead@example.test', { setup: mapleSetup() });
    await getTestPool().query("UPDATE timetable_workspaces SET created_at = now() - interval '2 days' WHERE email = 'older.lead@example.test'");
    const { token } = await makeWorkspace('newer.lead@example.test', { schoolName: 'Lakeside Day Camp', role: 'Director', template: 'camp', marketingConsent: true });
    await withToken('post', '/api/timetable/workspace/want-more', token);

    const res = await authenticatedRequest('get', '/api/observe/timetable-workspaces', ownerToken);
    expect(res.status).toBe(200);
    const { workspaces } = res.body;
    expect(workspaces.map((w) => w.email)).toEqual(['newer.lead@example.test', 'older.lead@example.test']);
    for (const w of workspaces) expect(Object.keys(w).sort()).toEqual(LEAD_KEYS);
    expect(workspaces[0]).toMatchObject({
      orgName: 'Lakeside Day Camp',
      contactName: 'Test Teacher',
      role: 'Director',
      template: 'camp',
      runsUsed: 0,
      scheduleCount: 0,
      marketingConsent: true,
      moveRequestedAt: null,
    });
    expect(workspaces[0].wantMoreAt).toEqual(expect.any(String));
    expect(workspaces[0].createdAt).toEqual(expect.any(String));
    expect(JSON.stringify(res.body)).not.toContain('"setup"');
    expect(JSON.stringify(res.body)).not.toContain('Other Teacher');
  });
});
