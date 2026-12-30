// Unit: the counter service and the limit middleware, with the database mocked.

jest.mock('../../../../logger', () => ({ warn: jest.fn(), error: jest.fn(), info: jest.fn() }));
const db = require('../../../../config/database');
const limits = require('../../../../services/timetable/limits');
const { LIMITS } = require('../../../../config/timetableLimits');
const { timetableLimit, limitIp } = require('../../../../middleware/timetableLimit');

const okRow = (count, windowStart = new Date('2026-01-01T00:00:00Z')) => ({
  rows: [{ count, window_start: windowStart, retry_after: 100 }],
});
const refused = (retry) => [{ rows: [] }, { rows: [{ retry_after: retry }] }];

beforeEach(() => {
  limits._resetCleanupClock();
});

// Answers by SQL text: the clean-up runs in the background, so a queue of
// answers would depend on timing.
const answer = ({ consume: c, retry, cleanup }) => {
  db.query.mockReset();
  db.query.mockImplementation(async (sql, params) => {
    if (/DELETE FROM/.test(sql)) return cleanup ? cleanup() : { rows: [] };
    if (/INSERT INTO timetable_limit_counters/.test(sql)) return typeof c === 'function' ? c(params) : c;
    if (/SELECT GREATEST/.test(sql)) return retry;
    return { rows: [] };
  });
};
const calls = (re) => db.query.mock.calls.filter(([sql]) => re.test(sql));

describe('consume', () => {
  it('counts a use and says how many are left', async () => {
    answer({ consume: okRow(3) });
    const r = await limits.consume('read:ip:1.2.3.4', { limit: 5, windowSeconds: 3600 });
    expect(r).toMatchObject({ ok: true, remaining: 2, retryAfterSeconds: 0 });
    const [sql, params] = calls(/INSERT INTO/)[0];
    expect(sql).toMatch(/ON CONFLICT \(key, window_start\) DO UPDATE/);
    expect(sql).toMatch(/now\(\)/);
    expect(params).toEqual(['read:ip:1.2.3.4', 5, 3600, 1]);
  });

  it('refuses when the limit is used up, with a wait above zero', async () => {
    answer({ consume: { rows: [] }, retry: { rows: [{ retry_after: 420 }] } });
    const r = await limits.consume('read:ip:1.2.3.4', { limit: 5, windowSeconds: 3600 });
    expect(r).toMatchObject({ ok: false, remaining: 0, retryAfterSeconds: 420 });
  });

  it('passes the cost through', async () => {
    answer({ consume: okRow(4) });
    await limits.consume('k', { limit: 5, windowSeconds: 60 }, { cost: 4 });
    expect(calls(/INSERT INTO/)[0][1]).toEqual(['k', 5, 60, 4]);
  });

  it('cleans up old rows at most once a minute', async () => {
    answer({ consume: okRow(1) });
    await limits.consume('a', { limit: 5, windowSeconds: 60 });
    await limits.consume('b', { limit: 5, windowSeconds: 60 });
    await new Promise((r) => setImmediate(r));
    expect(calls(/DELETE FROM timetable_limit_counters/)).toHaveLength(1);
  });

  it('does not fail the call when the clean-up fails', async () => {
    answer({ consume: okRow(1), cleanup: () => { throw new Error('boom'); } });
    await expect(limits.consume('a', { limit: 5, windowSeconds: 60 })).resolves.toMatchObject({ ok: true });
  });
});

describe('retryMessage', () => {
  const p = "You've hit the limit for now. ";
  it('rounds up to minutes under an hour', () => {
    expect(limits.retryMessage(1)).toBe(`${p}Try again in 1 minute.`);
    expect(limits.retryMessage(60)).toBe(`${p}Try again in 1 minute.`);
    expect(limits.retryMessage(61)).toBe(`${p}Try again in 2 minutes.`);
    expect(limits.retryMessage(12 * 60)).toBe(`${p}Try again in 12 minutes.`);
    expect(limits.retryMessage(3599)).toBe(`${p}Try again in 60 minutes.`);
  });
  it('rounds up to hours under a day', () => {
    expect(limits.retryMessage(3600)).toBe(`${p}Try again in 1 hour.`);
    expect(limits.retryMessage(3 * 3600 - 5)).toBe(`${p}Try again in 3 hours.`);
    expect(limits.retryMessage(86399)).toBe(`${p}Try again in 24 hours.`);
  });
  it('says tomorrow from a day on', () => {
    expect(limits.retryMessage(86400)).toBe(`${p}Try again tomorrow.`);
    expect(limits.retryMessage(200000)).toBe(`${p}Try again tomorrow.`);
  });
  it('has no em dash', () => {
    expect(limits.retryMessage(500)).not.toMatch(/\u2014/);
  });
});

describe('LIMITS', () => {
  it('has the agreed numbers', () => {
    expect(LIMITS.read).toEqual([
      { scope: 'ip', limit: 10, windowSeconds: 3600 },
      { scope: 'ip', limit: 30, windowSeconds: 86400 },
      { scope: 'global', limit: 2000, windowSeconds: 86400 },
    ]);
    expect(LIMITS.appGenerate).toEqual([
      { scope: 'school', limit: 60, windowSeconds: 3600 },
      { scope: 'user', limit: 20, windowSeconds: 600 },
    ]);
    expect(LIMITS.appExport).toEqual([{ scope: 'school', limit: 120, windowSeconds: 3600 }]);
    // Revise asks the model: capped for everyone a day too (spec 9). Check is code only, with its own budget.
    expect(LIMITS.revise).toEqual([
      { scope: 'ip', limit: 30, windowSeconds: 3600 },
      { scope: 'global', limit: 3000, windowSeconds: 86400 },
    ]);
    expect(LIMITS.check).toEqual([{ scope: 'ip', limit: 120, windowSeconds: 3600 }]);
    // Reading, saving and deleting a free workspace, per workspace token.
    expect(LIMITS.workspace).toEqual([{ scope: 'workspace', limit: 600, windowSeconds: 3600 }]);
    // Codes: per email an hour and a day, per address a day, and for everyone a day.
    // Builds: per workspace and address a day, and for everyone a day (the owner hears when it's hit).
    expect(LIMITS.build).toEqual([
      { scope: 'workspace', limit: 20, windowSeconds: 86400 },
      { scope: 'ip', limit: 40, windowSeconds: 86400 },
      { scope: 'global', limit: 1500, windowSeconds: 86400 },
    ]);
    expect(LIMITS.checkSwap).toEqual([{ scope: 'workspace', limit: 600, windowSeconds: 3600 }]);
    expect(LIMITS.appCheckSwap).toEqual([{ scope: 'user', limit: 600, windowSeconds: 3600 }]);
    // Saving a whole setup into the planner, and a person's own timetable as a PDF: per person.
    expect(LIMITS.appApplySetup).toEqual([{ scope: 'user', limit: 60, windowSeconds: 3600 }]);
    expect(LIMITS.appMySchedulePdf).toEqual([{ scope: 'user', limit: 30, windowSeconds: 3600 }]);
    expect(LIMITS.codeRequest).toEqual([
      { scope: 'email', limit: 5, windowSeconds: 3600 },
      { scope: 'email', limit: 10, windowSeconds: 86400 },
      { scope: 'ip', limit: 20, windowSeconds: 86400 },
      { scope: 'global', limit: 3000, windowSeconds: 86400 },
    ]);
    // Downloads: per workspace an hour, and for everyone a day. A share link:
    // viewing per address, and a download per address plus the owning
    // workspace's own download limits.
    expect(LIMITS.export).toEqual([
      { scope: 'workspace', limit: 60, windowSeconds: 3600 },
      { scope: 'global', limit: 2000, windowSeconds: 86400 },
    ]);
    expect(LIMITS.shareView).toEqual([{ scope: 'ip', limit: 300, windowSeconds: 3600 }]);
    expect(LIMITS.shareExport).toEqual([{ scope: 'ip', limit: 30, windowSeconds: 3600 }]);
    expect(Object.keys(LIMITS).sort()).toEqual([
      'appApplySetup', 'appCheckSwap', 'appExport', 'appGenerate', 'appMySchedulePdf', 'appRead', 'build', 'check', 'checkSwap',
      'codeRequest', 'codeVerify', 'export', 'read', 'revise', 'shareExport', 'shareView', 'workspace', 'workspaceCreate',
    ]);
  });
});

describe('timetableLimit middleware', () => {
  const makeRes = () => {
    const res = { headers: {} };
    res.status = jest.fn(() => res);
    res.json = jest.fn(() => res);
    res.set = jest.fn((k, v) => { res.headers[k] = v; return res; });
    return res;
  };
  const reqWith = (extra = {}) => ({ ip: '203.0.113.7', user: { school: 'S', userId: 'u1' }, ...extra });
  const keys = () => db.query.mock.calls
    .filter(([sql]) => /INSERT INTO timetable_limit_counters/.test(sql))
    .map(([, params]) => params[0]);

  beforeEach(() => {
    // Skip clean-up noise: pretend it already ran.
    limits.consume.mockClear?.();
    db.query.mockReset();
    limits._resetCleanupClock();
  });

  it('builds keys <name>:<scope>:<id> and lets a request through', async () => {
    db.query.mockResolvedValue(okRow(1));
    const res = makeRes();
    const next = jest.fn();
    await timetableLimit('appGenerate', {
      school: (r) => r.user.school, user: (r) => r.user.userId,
    })(reqWith(), res, next);
    expect(keys()).toEqual(['appGenerate:school:S', 'appGenerate:user:u1']);
    expect(next).toHaveBeenCalledWith();
  });

  it('uses req.ip for ip and "all" for global by default', async () => {
    db.query.mockResolvedValue(okRow(1));
    await timetableLimit('read')(reqWith(), makeRes(), jest.fn());
    expect(keys()).toEqual(['read:ip:203.0.113.7', 'read:ip@86400:203.0.113.7', 'read:global:all']);
  });

  it('counts an IPv6 visitor by their /64, so rotating within it shares one counter', async () => {
    db.query.mockResolvedValue(okRow(1));
    for (const ip of ['2001:db8:85a3:12:1::7', '2001:DB8:85A3:0012:ffff:0:0:1', '2001:db8:85a3:12:abcd:ef01:2345:6789']) {
      await timetableLimit('check')(reqWith({ ip }), makeRes(), jest.fn());
    }
    expect(keys()).toEqual(Array(3).fill('check:ip:2001:db8:85a3:12::/64'));
  });

  it('keeps an IPv4 address, and an IPv4-mapped IPv6 one, as the IPv4 address', async () => {
    db.query.mockResolvedValue(okRow(1));
    for (const ip of ['203.0.113.7', '::ffff:203.0.113.7', '::FFFF:cb00:7107']) {
      await timetableLimit('check')(reqWith({ ip }), makeRes(), jest.fn());
    }
    expect(keys()).toEqual(Array(3).fill('check:ip:203.0.113.7'));
  });

  it('keeps a second window on the same scope in its own counter', async () => {
    // An hour and a day start together at midnight UTC: one shared key would
    // count both windows in one row for that hour.
    db.query.mockResolvedValue(okRow(1));
    await timetableLimit('codeRequest', { email: () => 'k1' })(reqWith(), makeRes(), jest.fn());
    const ks = keys();
    expect(ks).toEqual(['codeRequest:email:k1', 'codeRequest:email@86400:k1', 'codeRequest:ip:203.0.113.7', 'codeRequest:global:all']);
    expect(new Set(ks).size).toBe(ks.length);
  });

  it('skips a scope whose key function returns null or undefined', async () => {
    db.query.mockResolvedValue(okRow(1));
    await timetableLimit('codeRequest', { email: () => undefined })(reqWith(), makeRes(), jest.fn());
    expect(keys()).toEqual(['codeRequest:ip:203.0.113.7', 'codeRequest:global:all']);
  });

  it('refuses a missing key function at start-up', () => {
    expect(() => timetableLimit('appGenerate', {})).toThrow(/scope school/);
    expect(() => timetableLimit('nope', {})).toThrow(/Unknown/);
  });

  it('answers 429 with the largest wait and refunds what it already counted', async () => {
    const res = makeRes();
    const next = jest.fn();
    db.query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO timetable_limit_counters/.test(sql)) {
        // read: ip 10/h ok, ip 30/d refused, global ok
        return params[1] === 30 ? { rows: [] } : okRow(1, new Date('2026-01-01T00:00:00Z'));
      }
      if (/SELECT GREATEST/.test(sql)) return { rows: [{ retry_after: params[0] === 86400 ? 7200 : 60 }] };
      return { rows: [] };
    });
    await timetableLimit('read')(reqWith(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(429);
    expect(res.json).toHaveBeenCalledWith({
      error: 'RATE_LIMITED',
      message: "You've hit the limit for now. Try again in 2 hours.",
      retryAfterSeconds: 7200,
    });
    const refunds = db.query.mock.calls.filter(([sql]) => /UPDATE timetable_limit_counters/.test(sql));
    expect(refunds.map(([, p]) => p[0]).sort()).toEqual(['read:global:all', 'read:ip:203.0.113.7']);
  });

  it('tells onRefused which limits refused, in the background, and never on a pass', async () => {
    db.query.mockImplementation(async (sql, params) => {
      if (/INSERT INTO timetable_limit_counters/.test(sql)) return params[0].startsWith('build:global') ? { rows: [] } : okRow(1);
      if (/SELECT GREATEST/.test(sql)) return { rows: [{ retry_after: 3600 }] };
      return { rows: [] };
    });
    const onRefused = jest.fn(() => { throw new Error('ignored'); });
    const res = makeRes();
    const req = reqWith({ workspace: { id: 'w1' } });
    await timetableLimit('build', { workspace: (r) => r.workspace.id }, { onRefused })(req, res, jest.fn());
    await new Promise((r) => setImmediate(r));
    expect(res.status).toHaveBeenCalledWith(429);
    expect(onRefused).toHaveBeenCalledWith([{ scope: 'global', limit: 1500, windowSeconds: 86400 }], req);

    db.query.mockReset();
    db.query.mockResolvedValue(okRow(1));
    onRefused.mockClear();
    const next = jest.fn();
    await timetableLimit('build', { workspace: (r) => r.workspace.id }, { onRefused })(req, makeRes(), next);
    await new Promise((r) => setImmediate(r));
    expect(next).toHaveBeenCalledWith();
    expect(onRefused).not.toHaveBeenCalled();
  });

  it('fails open when the database is down and failOpen is true', async () => {
    db.query.mockRejectedValue(new Error('db down'));
    const next = jest.fn();
    const res = makeRes();
    await timetableLimit('appExport', { school: (r) => r.user.school }, { failOpen: true })(reqWith(), res, next);
    expect(next).toHaveBeenCalledWith();
    expect(res.status).not.toHaveBeenCalled();
  });

  it('fails closed with a 503 when the database is down and failOpen is false', async () => {
    db.query.mockRejectedValue(new Error('db down'));
    const next = jest.fn();
    const res = makeRes();
    await timetableLimit('revise', {}, { failOpen: false })(reqWith(), res, next);
    expect(next).not.toHaveBeenCalled();
    expect(res.status).toHaveBeenCalledWith(503);
  });
});

describe('limitIp: the address a per-address limit counts', () => {
  it('is an IPv4 address as it is', () => {
    expect(limitIp('198.51.100.23')).toBe('198.51.100.23');
  });

  it('is an IPv6 address by its first 64 bits, however it is written', () => {
    const net = '2001:db8:0:5::/64';
    for (const ip of ['2001:db8:0:5::1', '2001:0db8:0000:0005:0000:0000:0000:0001', '2001:DB8::5:aaaa:bbbb:cccc:dddd', '2001:db8:0:5:1:2:3:4%en0']) {
      expect(limitIp(ip)).toBe(net);
    }
    expect(limitIp('2001:db8:0:6::1')).toBe('2001:db8:0:6::/64');
    expect(limitIp('::1')).toBe('0:0:0:0::/64');
    expect(limitIp('fe80::1:2:3:4')).toBe('fe80:0:0:0::/64');
  });

  it('is an IPv4-mapped IPv6 address as the IPv4 address, dotted or in hex', () => {
    expect(limitIp('::ffff:192.0.2.33')).toBe('192.0.2.33');
    expect(limitIp('::ffff:c000:221')).toBe('192.0.2.33');
    expect(limitIp('0:0:0:0:0:ffff:c000:0221')).toBe('192.0.2.33');
  });

  it('keeps anything that is not an address as it is, and nothing as nothing', () => {
    expect(limitIp('not-an-ip')).toBe('not-an-ip');
    expect(limitIp(undefined)).toBeUndefined();
    expect(limitIp(null)).toBeNull();
  });
});
