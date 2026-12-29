// Integration: durable rate limits against the real test database.

jest.mock('../../../services/scheduleSolver/run', () => ({
  runSolverInWorker: jest.fn().mockResolvedValue({ ok: false, phase: 'input', diagnostics: [], partial: null, meta: null }),
}));

const express = require('express');
const request = require('supertest');
const db = require('../../../config/database');
const { consume } = require('../../../services/timetable/limits');
const { timetableLimit } = require('../../../middleware/timetableLimit');
const { authenticatedRequest } = require('../setup/integrationApp');

const count = async (key) => {
  const { rows } = await db.query('SELECT COALESCE(SUM(count), 0)::int AS n FROM timetable_limit_counters WHERE key = $1', [key]);
  return rows[0].n;
};

describe('consume (real Postgres)', () => {
  it('counts up to the limit, then refuses without raising the count', async () => {
    const rule = { limit: 3, windowSeconds: 3600 };
    const results = [];
    for (let i = 0; i < 5; i += 1) results.push(await consume('t:ip:a', rule));
    expect(results.map((r) => r.ok)).toEqual([true, true, true, false, false]);
    expect(results[2].remaining).toBe(0);
    expect(results[3].retryAfterSeconds).toBeGreaterThan(0);
    expect(results[3].retryAfterSeconds).toBeLessThanOrEqual(3600);
    expect(await count('t:ip:a')).toBe(3);
  });

  it('gives exactly 5 ok out of 20 parallel calls with limit 5', async () => {
    const results = await Promise.all(
      Array.from({ length: 20 }, () => consume('t:ip:par', { limit: 5, windowSeconds: 3600 }))
    );
    expect(results.filter((r) => r.ok)).toHaveLength(5);
    expect(await count('t:ip:par')).toBe(5);
  });

  it('starts a fresh count in the next window', async () => {
    const rule = { limit: 1, windowSeconds: 1 };
    // Wait for the start of a window so the two calls cannot straddle one.
    const { rows } = await db.query("SELECT extract(epoch FROM now())::float AS e");
    await new Promise((r) => setTimeout(r, (1 - (rows[0].e % 1)) * 1000 + 50));
    expect((await consume('t:ip:win', rule)).ok).toBe(true);
    expect((await consume('t:ip:win', rule)).ok).toBe(false);
    await new Promise((r) => setTimeout(r, 1100));
    expect((await consume('t:ip:win', rule)).ok).toBe(true);
  });

  it('aligns windows to multiples of the window length', async () => {
    await consume('t:ip:align', { limit: 5, windowSeconds: 600 });
    const { rows } = await db.query("SELECT (extract(epoch FROM window_start)::bigint % 600) AS m FROM timetable_limit_counters WHERE key = 't:ip:align'");
    expect(Number(rows[0].m)).toBe(0);
  });

  it('honours cost, and a cost above the limit never counts', async () => {
    expect((await consume('t:ip:cost', { limit: 5, windowSeconds: 3600 }, { cost: 4 })).ok).toBe(true);
    expect((await consume('t:ip:cost', { limit: 5, windowSeconds: 3600 }, { cost: 2 })).ok).toBe(false);
    expect((await consume('t:ip:cost', { limit: 5, windowSeconds: 3600 }, { cost: 1 })).ok).toBe(true);
    expect((await consume('t:ip:big', { limit: 5, windowSeconds: 3600 }, { cost: 9 })).ok).toBe(false);
    expect(await count('t:ip:big')).toBe(0);
  });

  it('deletes rows whose window ended over a day ago, and keeps recent ones', async () => {
    await db.query("INSERT INTO timetable_limit_counters (key, window_start, count) VALUES ('t:old', now() - interval '3 days', 1), ('t:new', now() - interval '2 hours', 1)");
    require('../../../services/timetable/limits')._resetCleanupClock();
    await consume('t:ip:trigger', { limit: 5, windowSeconds: 60 });
    await new Promise((r) => setTimeout(r, 200));
    expect(await count('t:old')).toBe(0);
    expect(await count('t:new')).toBe(1);
  });
});

describe('timetableLimit (real Postgres)', () => {
  const appWith = (mw) => {
    const app = express();
    app.get('/x', mw, (_req, res) => res.json({ ok: true }));
    return app;
  };

  it('answers 429 in the agreed shape', async () => {
    const app = appWith(timetableLimit('revise'));
    for (let i = 0; i < 30; i += 1) expect((await request(app).get('/x')).status).toBe(200);
    const res = await request(app).get('/x');
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(res.body.message).toMatch(/^You've hit the limit for now\. Try again (in \d+ (minutes?|hours?)|tomorrow)\.$/);
    expect(res.headers['retry-after']).toBe(String(res.body.retryAfterSeconds));
  });

  it('does not keep earlier entries counted when a later entry refuses', async () => {
    // codeRequest: email 5/hour, then ip 20/day. Use up the ip entry first.
    for (let i = 0; i < 20; i += 1) await consume('codeRequest:ip:127.0.0.1', { limit: 20, windowSeconds: 86400 });
    const app = appWith(timetableLimit('codeRequest', { email: () => 'a@example.test', ip: () => '127.0.0.1' }));
    const res = await request(app).get('/x');
    expect(res.status).toBe(429);
    expect(await count('codeRequest:email:a@example.test')).toBe(0);
    expect(await count('codeRequest:ip:127.0.0.1')).toBe(20);
  });
});

describe('limits on the in-app routes', () => {
  it('refuses the 61st /generate in an hour for one school (no single user at its cap)', async () => {
    const gen = (userId) => authenticatedRequest('post', '/api/schedule-planner/generate', { userId })
      .send({ numCandidates: 1 });
    // 4 users x 15 = 60: no user gets near its cap of 20 per 10 minutes.
    const users = [1, 2, 3, 4].map((n) => `550e8400-e29b-41d4-a716-44665544000${n}`);
    for (let i = 0; i < 60; i += 1) {
      const res = await gen(users[i % 4]);
      expect(res.status).not.toBe(429);
    }
    const { rows } = await db.query("SELECT key, count FROM timetable_limit_counters WHERE key LIKE 'appGenerate:%'");
    const school = rows.filter((r) => r.key.startsWith('appGenerate:school:'));
    const perUser = rows.filter((r) => r.key.startsWith('appGenerate:user:'));
    expect(school).toHaveLength(1);
    expect(school[0].count).toBe(60);
    expect(perUser).toHaveLength(4);
    perUser.forEach((r) => expect(r.count).toBeLessThan(20));

    const res = await gen(users[0]); // this user is at 15, so only the school limit can refuse
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(await count(school[0].key)).toBe(60);
  });

  it('refuses the 21st /generate in 10 minutes for one user', async () => {
    for (let i = 0; i < 20; i += 1) {
      const res = await authenticatedRequest('post', '/api/schedule-planner/generate').send({});
      expect(res.status).not.toBe(429);
    }
    const res = await authenticatedRequest('post', '/api/schedule-planner/generate').send({});
    expect(res.status).toBe(429);
  });

  it('refuses the 121st schedule export in an hour for one school', async () => {
    const url = '/api/schedule-planner/schedules/99999999-0000-4000-8000-000000000000/pdf';
    for (let i = 0; i < 120; i += 1) {
      const res = await authenticatedRequest('get', url);
      expect(res.status).not.toBe(429);
    }
    const res = await authenticatedRequest('get', url);
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
  });
});
