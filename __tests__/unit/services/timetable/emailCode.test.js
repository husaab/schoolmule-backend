// Unit: the free workspace's 6-digit email code, with the database and the
// email helper mocked. The SQL behaviour (attempts, expiry, superseding) is
// covered against real Postgres in integration/timetable/workspaces.int.test.js.

const crypto = require('crypto');

const mockSend = jest.fn();
jest.mock('../../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));
jest.mock('../../../../logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn(), trace: jest.fn(),
}));

const db = require('../../../../config/database');
const logger = require('../../../../logger');
const emailCode = require('../../../../services/timetable/emailCode');

const EMAIL = 'test.teacher@example.test';
const PEPPER = 'unit-test-pepper-not-a-real-secret';

const loggedText = () =>
  JSON.stringify(['info', 'warn', 'error', 'debug', 'fatal', 'trace'].flatMap((level) => logger[level].mock.calls));

let savedPepper;
beforeAll(() => {
  savedPepper = process.env.TIMETABLE_CODE_PEPPER;
  process.env.TIMETABLE_CODE_PEPPER = PEPPER;
});
afterAll(() => {
  if (savedPepper === undefined) delete process.env.TIMETABLE_CODE_PEPPER;
  else process.env.TIMETABLE_CODE_PEPPER = savedPepper;
});

beforeEach(() => {
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  db.query.mockReset();
  db.query.mockImplementation(async () => ({ rows: [], rowCount: 0 }));
  for (const level of ['info', 'warn', 'error', 'debug', 'fatal', 'trace']) logger[level].mockClear();
});

afterEach(() => jest.restoreAllMocks());

describe('normalizeEmail', () => {
  it('trims and lowercases', () => {
    expect(emailCode.normalizeEmail('  Test.Teacher@Example.TEST ')).toBe(EMAIL);
  });

  it('takes ordinary addresses, plus tags and accented names', () => {
    for (const good of ['first.last+tt@example.test', "o'neil@example.test", 'élise@école.example.test', 'a_b-c@sub.example.test']) {
      expect(emailCode.normalizeEmail(good)).toBe(good);
    }
  });

  it('refuses what is not an email', () => {
    for (const bad of [
      undefined, null, 42, {}, '', '   ', 'no-at-sign', 'a@b', 'a b@example.test', '@example.test', `${'a'.repeat(250)}@example.test`, 'a@exa\nmple.test',
      'one@example.test,two@example.test', 'one,two@example.test', 'a;b@example.test', '"Name" <a@example.test>', 'a@example.test>', 'a@@example.test',
    ]) {
      expect(emailCode.normalizeEmail(bad)).toBeNull();
    }
  });
});

describe('newCode', () => {
  it('is 6 digits from crypto.randomInt, keeping leading zeros', () => {
    const spy = jest.spyOn(crypto, 'randomInt').mockReturnValue(42);
    expect(emailCode.newCode()).toBe('000042');
    expect(spy).toHaveBeenCalledWith(0, 1000000);
  });

  it('gives 6 digits every time', () => {
    for (let i = 0; i < 200; i += 1) expect(emailCode.newCode()).toMatch(/^\d{6}$/);
  });
});

describe('hashCode and sameHash', () => {
  it('is a keyed hash: never the code, different per email and per pepper', () => {
    const h = emailCode.hashCode(EMAIL, '123456');
    expect(h).toMatch(/^[0-9a-f]{64}$/);
    expect(h).not.toContain('123456');
    expect(emailCode.hashCode(EMAIL, '123456')).toBe(h);
    expect(emailCode.hashCode('other.person@example.test', '123456')).not.toBe(h);
    expect(h).not.toBe(crypto.createHash('sha256').update('123456').digest('hex'));

    process.env.TIMETABLE_CODE_PEPPER = 'a-different-test-pepper-also-not-real';
    expect(emailCode.hashCode(EMAIL, '123456')).not.toBe(h);
    process.env.TIMETABLE_CODE_PEPPER = PEPPER;
  });

  it('refuses a pepper shorter than 32 characters with a clear config error that never shows it', () => {
    process.env.TIMETABLE_CODE_PEPPER = 'too-short-test-pepper';
    try {
      let thrown;
      try { emailCode.hashCode(EMAIL, '123456'); } catch (err) { thrown = err; }
      expect(thrown).toBeInstanceOf(Error);
      expect(thrown.message).toMatch(/TIMETABLE_CODE_PEPPER must be at least 32 characters/);
      expect(thrown.message).not.toContain('too-short');
      expect(() => emailCode.emailKey(EMAIL)).toThrow(/at least 32 characters/);
    } finally {
      process.env.TIMETABLE_CODE_PEPPER = PEPPER;
    }
  });

  it('works without its own pepper by deriving a key from JWT_SECRET', () => {
    delete process.env.TIMETABLE_CODE_PEPPER;
    try {
      expect(emailCode.hashCode(EMAIL, '123456')).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      process.env.TIMETABLE_CODE_PEPPER = PEPPER;
    }
  });

  it('compares in constant time', () => {
    const spy = jest.spyOn(crypto, 'timingSafeEqual');
    const h = emailCode.hashCode(EMAIL, '123456');
    expect(emailCode.sameHash(h, emailCode.hashCode(EMAIL, '123456'))).toBe(true);
    expect(spy).toHaveBeenCalled();
    expect(emailCode.sameHash(h, emailCode.hashCode(EMAIL, '654321'))).toBe(false);
    expect(emailCode.sameHash(h, 'short')).toBe(false);
    expect(emailCode.sameHash(null, h)).toBe(false);
  });
});

describe('emailKey', () => {
  it('stands for an email in limit keys and logs without showing it', () => {
    const key = emailCode.emailKey('  Test.Teacher@Example.TEST ');
    expect(key).toMatch(/^[0-9a-f]{32}$/);
    expect(key).toBe(emailCode.emailKey(EMAIL));
    expect(key).not.toContain('test.teacher');
    expect(emailCode.emailKey('not an email')).toBeNull();
  });
});

describe('codeEmail', () => {
  it('is plain: the code, how long it works, and what to do if you did not ask', () => {
    const { subject, html, text } = emailCode.codeEmail({ code: '042917' });
    expect(subject).toBe('Your SchoolMule timetable code');
    for (const body of [html, text]) {
      expect(body).toContain('042917');
      expect(body).toContain('It works for 10 minutes.');
      expect(body).toContain("If you didn't ask for this, you can ignore this email.");
      expect(body).not.toMatch(/tips|news|unsubscribe|newsletter/i);
      expect(body).not.toContain('—');
    }
  });
});

describe('sendCode', () => {
  it('supersedes the email\'s old code, stores only a hash and emails the code', async () => {
    jest.spyOn(crypto, 'randomInt').mockReturnValue(271828);
    const out = await emailCode.sendCode({ email: EMAIL, ip: '203.0.113.9' });
    expect(out).toEqual({ sent: true });

    const writes = db.query.mock.calls.filter(([sql]) => /INSERT INTO timetable_email_codes/.test(sql));
    expect(writes).toHaveLength(1);
    const [sql, params] = writes[0];
    expect(sql).toMatch(/ON CONFLICT \(email\) DO UPDATE/);
    expect(sql).toMatch(/attempts\s*=\s*0/);
    expect(params).toContain(EMAIL);
    expect(params).toContain(emailCode.hashCode(EMAIL, '271828'));
    expect(params).toContain(10);
    expect(JSON.stringify(params)).not.toContain('271828');

    expect(mockSend).toHaveBeenCalledTimes(1);
    const [payload] = mockSend.mock.calls[0];
    expect(payload.to).toBe(EMAIL);
    expect(payload.subject).toBe('Your SchoolMule timetable code');
    expect(payload.html).toContain('271828');
    expect(payload.text).toContain('271828');
    expect(payload.from).toMatch(/SchoolMule/);
  });

  it('never logs the code or the email', async () => {
    jest.spyOn(crypto, 'randomInt').mockReturnValue(314159);
    await emailCode.sendCode({ email: EMAIL, ip: '203.0.113.9' });
    expect(loggedText()).not.toContain('314159');
    expect(loggedText()).not.toContain(EMAIL);
  });

  it('throws CodeNotSent when the email fails, and logs it without the code or the email', async () => {
    jest.spyOn(crypto, 'randomInt').mockReturnValue(161803);
    mockSend.mockResolvedValue({ data: null, error: { name: 'validation_error', message: `Invalid \`to\` field: ${EMAIL}` } });
    await expect(emailCode.sendCode({ email: EMAIL, ip: '203.0.113.9' })).rejects.toBeInstanceOf(emailCode.CodeNotSent);
    expect(logger.error).toHaveBeenCalled();
    expect(loggedText()).not.toContain('161803');
    expect(loggedText()).not.toContain(EMAIL);
    expect(loggedText()).toContain(emailCode.emailKey(EMAIL));
  });

  it('emails the code first and stores it only once the email went out', async () => {
    await emailCode.sendCode({ email: EMAIL, ip: '203.0.113.9' });
    const insertAt = db.query.mock.calls.findIndex(([sql]) => /INSERT INTO timetable_email_codes/.test(sql));
    expect(insertAt).toBeGreaterThanOrEqual(0);
    expect(mockSend.mock.invocationCallOrder[0]).toBeLessThan(db.query.mock.invocationCallOrder[insertAt]);
  });

  it('leaves the old code working when a resend fails: nothing is stored', async () => {
    mockSend.mockResolvedValue({ data: null, error: { name: 'application_error', message: 'Resend is down' } });
    await expect(emailCode.sendCode({ email: EMAIL, ip: '203.0.113.9' })).rejects.toBeInstanceOf(emailCode.CodeNotSent);
    expect(db.query.mock.calls.filter(([sql]) => /timetable_email_codes/.test(sql) && !/DELETE/.test(sql))).toHaveLength(0);
  });

  it('keeps a bad address out of the database', async () => {
    await expect(emailCode.sendCode({ email: 'nope', ip: null })).rejects.toThrow();
    expect(db.query).not.toHaveBeenCalled();
    expect(mockSend).not.toHaveBeenCalled();
  });
});

describe('checkCode', () => {
  const answer = ({ attempt, state }) =>
    db.query.mockImplementation(async (sql) => {
      if (/UPDATE timetable_email_codes/.test(sql)) return { rows: attempt ? [attempt] : [], rowCount: attempt ? 1 : 0 };
      if (/SELECT/.test(sql)) return { rows: state ? [state] : [], rowCount: state ? 1 : 0 };
      return { rows: [], rowCount: 0 };
    });

  it('counts the attempt before comparing, at most 5 per code, and only while it is fresh', async () => {
    answer({ attempt: { id: 'c1', code_hash: emailCode.hashCode(EMAIL, '123456') } });
    await emailCode.checkCode({ email: EMAIL, code: '123456' });
    const [sql, params] = db.query.mock.calls.find(([s]) => /UPDATE timetable_email_codes/.test(s));
    expect(sql).toMatch(/attempts\s*=\s*attempts \+ 1/);
    expect(sql).toMatch(/attempts < \$2/);
    expect(sql).toMatch(/expires_at > now\(\)/);
    expect(params).toEqual([EMAIL, 5]);
  });

  it('says ok with the code row when the code matches', async () => {
    const codeHash = emailCode.hashCode(EMAIL, '123456');
    answer({ attempt: { id: 'c1', code_hash: codeHash } });
    expect(await emailCode.checkCode({ email: EMAIL, code: '123456' })).toEqual({ ok: true, id: 'c1', codeHash });
  });

  it('says wrong when it does not', async () => {
    answer({ attempt: { id: 'c1', code_hash: emailCode.hashCode(EMAIL, '123456') } });
    expect(await emailCode.checkCode({ email: EMAIL, code: '123457' })).toEqual({ ok: false, reason: 'wrong' });
  });

  it('tells a used-up code and an expired one apart from no code at all', async () => {
    answer({ state: { attempts: 5, expired: false } });
    expect(await emailCode.checkCode({ email: EMAIL, code: '123456' })).toEqual({ ok: false, reason: 'locked' });
    answer({ state: { attempts: 1, expired: true } });
    expect(await emailCode.checkCode({ email: EMAIL, code: '123456' })).toEqual({ ok: false, reason: 'expired' });
    answer({});
    expect(await emailCode.checkCode({ email: EMAIL, code: '123456' })).toEqual({ ok: false, reason: 'wrong' });
  });

  it('never logs the code', async () => {
    answer({ attempt: { id: 'c1', code_hash: emailCode.hashCode(EMAIL, '123456') } });
    await emailCode.checkCode({ email: EMAIL, code: '987654' });
    expect(loggedText()).not.toContain('987654');
  });
});
