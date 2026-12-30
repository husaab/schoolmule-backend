// Integration: building a free workspace's 3 timetables, swapping lessons and
// saving them, against the real test database. The solver is a stand-in HTTP
// server on 127.0.0.1 (never a real one); Resend is mocked; every name is made up.

const mockSend = jest.fn();
jest.mock('../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));

const http = require('http');
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const logger = require('../../../logger');
const { birchSetup, birchWeek, at, frenchSetup, frenchClosestReply, CHEN_CORE } = require('../../unit/services/timetable/setupFixtures');
const { CLOSEST_BUDGET_MS } = require('../../../config/timetableLimits');

const OWNER = 'owner@example.test';
const PEPPER = 'integration-test-pepper-not-a-real-secret';

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `198.51.100.${(ipCounter % 250) + 1}`;
};
const app = () => getApp();
const withToken = (method, url, token, ip = nextIp()) => {
  const req = request(app())[method](url).set('X-Real-IP', ip);
  return token ? req.set('X-Workspace-Token', token) : req;
};
const sentTo = (email) => mockSend.mock.calls.map(([m]) => m).filter((m) => [].concat(m.to).includes(email));
const lastCode = (email) => /\b(\d{6})\b/.exec(sentTo(email).at(-1)?.text || '')?.[1];

let emailCounter = 0;
async function makeWorkspace(setup = birchSetup()) {
  emailCounter += 1;
  const email = `builder.${emailCounter}@example.test`;
  const ip = nextIp();
  expect((await request(app()).post('/api/timetable/auth/request-code').set('X-Real-IP', ip).send({ email })).status).toBe(200);
  const res = await request(app()).post('/api/timetable/auth/verify').set('X-Real-IP', ip).send({
    email, code: lastCode(email), schoolName: 'Birch Lane School', personName: 'Test Teacher', role: 'Principal',
    marketingConsent: false, template: 'school', setup,
  });
  expect(res.status).toBe(200);
  return { token: res.body.token, id: res.body.workspace.id, email };
}

const build = (token, body = {}, ip) => withToken('post', '/api/timetable/workspace/build', token, ip).send(body);
const q = (sql, params) => getTestPool().query(sql, params);
const seedToday = (key, count) => q(
  `INSERT INTO timetable_limit_counters (key, window_start, count)
   VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 86400) * 86400), $2)`,
  [key, count],
);

// ── The stand-in solver ─────────────────────────────────────────────────────
const move = (week, k, change) => week.map((s) => (`${s.courseId}:${s.sessionIndex}` === k ? { ...s, ...change } : s));
const goodWeeks = () => [
  birchWeek(),
  move(birchWeek(), 'g4-english:2', { startMin: at(9, 10), endMin: at(9, 50) }),
  move(move(birchWeek(), 'g4-math:0', { startMin: at(9, 10), endMin: at(9, 50) }), 'g4-english:0', { startMin: at(8, 30), endMin: at(9, 10) }),
];
const solvedEnvelope = (weeks = goodWeeks()) => ({
  ok: true,
  candidates: weeks.map((sessions, i) => ({ candidateIndex: i, sessions, metrics: { teacherLoadStdDev: 0, avgGapMinutesPerClass: 0, spareSlots: 4, adjacentSpareDays: 0, preferences: {} } })),
  meta: { requested: 3, returned: weeks.length, elapsedMs: 5, timedOut: false },
});

const solver = { calls: [], handle: null };
let server;
let appSolver;
const reply = (res, status, body) => {
  res.writeHead(status, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify(body));
};

beforeAll(async () => {
  getApp();
  server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', async () => {
      const call = { path: req.url, body: JSON.parse(raw || '{}'), auth: req.headers.authorization };
      solver.calls.push(call);
      const [status, body] = await solver.handle(call);
      reply(res, status, body);
    });
  });
  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  // The in-app solver: it must never be called by the free generator.
  appSolver = http.createServer((req, res) => {
    solver.calls.push({ path: `app:${req.url}` });
    reply(res, 500, {});
  });
  await new Promise((r) => appSolver.listen(0, '127.0.0.1', r));
});
afterAll(async () => {
  await new Promise((r) => server.close(r));
  await new Promise((r) => appSolver.close(r));
});

const saved = {};
beforeEach(() => {
  for (const k of ['PLATFORM_OWNER_EMAILS', 'TIMETABLE_CODE_PEPPER', 'PUBLIC_SOLVER_URL', 'SOLVER_URL', 'SOLVER_TOKEN']) saved[k] = process.env[k];
  process.env.PLATFORM_OWNER_EMAILS = OWNER;
  process.env.TIMETABLE_CODE_PEPPER = PEPPER;
  process.env.PUBLIC_SOLVER_URL = `http://127.0.0.1:${server.address().port}`;
  process.env.SOLVER_URL = `http://127.0.0.1:${appSolver.address().port}`;
  delete process.env.SOLVER_TOKEN;
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  solver.calls = [];
  solver.handle = async () => [200, solvedEnvelope()];
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  jest.restoreAllMocks();
});

// ── Builds ──────────────────────────────────────────────────────────────────
describe('POST /api/timetable/workspace/build', () => {
  it('gives 3 free timetables, then says they are used up', async () => {
    const { token, id } = await makeWorkspace();
    for (const left of [2, 1, 0]) {
      const res = await build(token);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, runsLeft: left });
    }
    const fourth = await build(token);
    expect(fourth.status).toBe(200);
    expect(fourth.body).toEqual({ ok: false, reason: 'limit', message: "You've used your 3 free timetables.", runsLeft: 0 });
    expect(solver.calls.filter((c) => c.path === '/solve')).toHaveLength(3);
    const ws = (await q('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [id])).rows[0];
    expect(ws.runs_used).toBe(3);
    const statuses = (await q('SELECT status, counted FROM timetable_runs WHERE workspace_id = $1 ORDER BY created_at', [id])).rows;
    expect(statuses).toEqual([
      { status: 'ok', counted: true }, { status: 'ok', counted: true }, { status: 'ok', counted: true }, { status: 'limit', counted: false },
    ]);
  });

  it('saves one timetable per option, with the run and the setup it was built from', async () => {
    const { token, id } = await makeWorkspace();
    const res = await build(token);
    const { run } = res.body;
    expect(run.options).toHaveLength(3);
    expect(new Set(run.options.map((o) => o.title)).size).toBe(3);
    const rows = (await q('SELECT id, run_id, option_index, title, sessions FROM timetable_schedules WHERE workspace_id = $1 ORDER BY option_index', [id])).rows;
    expect(rows.map((r) => r.id)).toEqual(run.options.map((o) => o.scheduleId));
    expect(rows.every((r) => r.run_id === run.id)).toBe(true);
    expect(rows.map((r) => r.title)).toEqual(run.options.map((o) => o.title));
    expect(rows[0].sessions).toEqual(run.options[0].sessions);
    const runRow = (await q('SELECT setup_snapshot, options, counted FROM timetable_runs WHERE id = $1', [run.id])).rows[0];
    expect(runRow.counted).toBe(true);
    expect(runRow.setup_snapshot).toEqual(birchSetup());
    expect(runRow.options.map((o) => o.title)).toEqual(run.options.map((o) => o.title));
    // The solver was asked for 3 options from the public URL only.
    const [call] = solver.calls;
    expect(call.path).toBe('/solve');
    expect(call.body.config).toMatchObject({ candidateCount: 3, timeBudgetMs: 20000 });
  });

  it('counts exactly once when two builds race for the last free one', async () => {
    const { token, id } = await makeWorkspace();
    await q('UPDATE timetable_workspaces SET runs_used = 2 WHERE id = $1', [id]);
    // Hold the first answer until both builds have asked: both passed the check before solving.
    let release;
    const bothAsked = new Promise((r) => { release = r; });
    solver.handle = async () => {
      if (solver.calls.length >= 2) release();
      await bothAsked;
      return [200, solvedEnvelope()];
    };
    const [a, b] = await Promise.all([build(token), build(token)]);
    const bodies = [a.body, b.body];
    expect(bodies.filter((x) => x.ok === true)).toHaveLength(1);
    expect(bodies.find((x) => x.ok === false)).toEqual({ ok: false, reason: 'limit', message: "You've used your 3 free timetables.", runsLeft: 0 });
    expect((await q('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [id])).rows[0].runs_used).toBe(3);
    expect((await q('SELECT count(*)::int AS n FROM timetable_runs WHERE workspace_id = $1 AND counted', [id])).rows[0].n).toBe(1);
    expect((await q('SELECT count(*)::int AS n FROM timetable_schedules WHERE workspace_id = $1', [id])).rows[0].n).toBe(3);
  });

  it('nothing fits: uncounted, with the causes in words and only fixes that were checked', async () => {
    const setup = birchSetup();
    setup.activities[0].perWeek = 3;
    setup.activities[0].maxPerDay = 1;
    const { token, id } = await makeWorkspace(setup);
    const core = [{ type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }];
    solver.handle = async (call) => {
      if (call.body.config.candidateCount === 3) return [200, { ok: false, phase: 'search', diagnostics: [{ code: 'INFEASIBLE', message: 'x' }], partial: null, explanation: { core, minimal: true }, meta: { timedOut: false } }];
      // A fix check: only a week with Mr. Patel on Wednesday too builds. The stand-in can't make
      // a real week, so every check fails: no fix is offered that wasn't shown to work.
      return [200, { ok: false, phase: 'search', diagnostics: [], partial: null, meta: { timedOut: false } }];
    };
    const res = await build(token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, reason: 'infeasible', runsLeft: 3 });
    expect(res.body.explanation.causes).toEqual([{
      text: 'Gym for Grade 4 is 3 times a week, at most 1 a day, but Mr. Patel is in on only 2 days. That comes from "Mr. Patel doesn\'t teach on Wednesdays".',
      numbers: { needed: 3, available: 2, neededLabel: 'Gym lessons a week', availableLabel: 'Days Mr. Patel is in' },
    }]);
    expect(res.body.explanation.fixes).toEqual([]);
    const checks = solver.calls.filter((c) => c.body.config && c.body.config.candidateCount === 1);
    expect(checks.length).toBeGreaterThan(0);
    expect(checks.every((c) => c.body.config.timeBudgetMs === 5000)).toBe(true);
    expect((await q('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [id])).rows[0].runs_used).toBe(0);
    const runRow = (await q('SELECT status, counted, explanation FROM timetable_runs WHERE workspace_id = $1', [id])).rows[0];
    expect(runRow).toMatchObject({ status: 'infeasible', counted: false });
    expect(runRow.explanation.causes).toEqual(res.body.explanation.causes);
  });

  it('nothing fits: the closest week to look at, never saved and never counted', async () => {
    const { token, id } = await makeWorkspace(frenchSetup());
    solver.handle = async (call) => {
      if (call.body.mode === 'closest') return [200, frenchClosestReply()];
      if (call.body.config.candidateCount === 3) {
        return [200, { ok: false, phase: 'search', diagnostics: [{ code: 'INFEASIBLE', message: 'x' }], partial: null, explanation: { core: CHEN_CORE, minimal: true }, meta: { timedOut: false } }];
      }
      return [200, { ok: false, phase: 'search', diagnostics: [], partial: null, meta: { timedOut: false } }];
    };
    const res = await build(token);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: false, reason: 'infeasible', runsLeft: 3 });
    expect(res.body.explanation.causes[0].text).toMatch(/^Ms\. Chen teaches French to Grade 4 and Grade 5/);
    expect(res.body.closest).toMatchObject({ placedCount: 25, unplacedCount: 9, best: true });
    expect(res.body.closest.unplaced).toEqual([
      { activityId: 'g4-french', groupId: 'g4', count: 4, text: '4 French lessons for Grade 4' },
      { activityId: 'g5-french', groupId: 'g5', count: 5, text: '5 French lessons for Grade 5' },
    ]);
    expect(res.body.closest.sessions).toHaveLength(25);
    const asked = solver.calls.filter((c) => c.body.mode === 'closest');
    expect(asked).toHaveLength(1);
    expect(asked[0].path).toBe('/solve');
    expect(asked[0].body.config.timeBudgetMs).toBe(CLOSEST_BUDGET_MS);
    expect((await q('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [id])).rows[0].runs_used).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM timetable_schedules WHERE workspace_id = $1', [id])).rows[0].n).toBe(0);
    const rows = (await q('SELECT status, counted, options, explanation FROM timetable_runs WHERE workspace_id = $1', [id])).rows;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'infeasible', counted: false, options: null });
    expect(rows[0].explanation.closest).toEqual({ placedCount: 25, unplacedCount: 9, best: true });
    expect(JSON.stringify(rows[0].explanation)).not.toMatch(/sessionIndex|placedSessions/);
    expect((await withToken('get', '/api/timetable/workspace/schedules', token)).body).toEqual([]);
  });

  it('busy and timeout are uncounted, with a try-again line', async () => {
    const { token, id } = await makeWorkspace();
    solver.handle = async () => [503, { ok: false, phase: 'busy' }];
    expect((await build(token)).body).toEqual({ ok: false, reason: 'busy', message: 'The timetable builder is busy. Try again in a minute.', runsLeft: 3 });
    solver.handle = async () => [200, { ok: false, phase: 'search', diagnostics: [], partial: null, meta: { timedOut: true } }];
    expect((await build(token)).body).toEqual({ ok: false, reason: 'timeout', message: 'That took too long. Try again in a minute.', runsLeft: 3 });
    expect((await q('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [id])).rows[0].runs_used).toBe(0);
    expect((await q('SELECT status FROM timetable_runs WHERE workspace_id = $1 ORDER BY created_at', [id])).rows.map((r) => r.status)).toEqual(['busy', 'timeout']);
  });

  it('never calls SOLVER_URL: with no PUBLIC_SOLVER_URL the builder is off', async () => {
    const { token } = await makeWorkspace();
    delete process.env.PUBLIC_SOLVER_URL;
    const res = await build(token);
    expect(res.body).toEqual({ ok: false, reason: 'error', message: "The timetable builder isn't switched on yet.", runsLeft: 3 });
    expect(solver.calls).toEqual([]);
  });

  it('sends the locked lessons as pins', async () => {
    const { token } = await makeWorkspace();
    const pin = { courseId: 'g4-gym', sessionIndex: 0, day: 1, startMin: at(9, 50), teacherId: 'mr-patel', roomId: 'gym' };
    expect((await build(token, { pins: [pin] })).body.ok).toBe(true);
    expect(solver.calls[0].body.pins).toEqual([pin]);
    const bad = await build(token, { pins: [{ ...pin, day: 'Monday' }] });
    expect(bad.status).toBe(400);
    expect(bad.body).toEqual({ ok: false, message: "Those locked lessons can't be read. Reload the page and try again." });
  });

  it('the 21st build in a day is a 429, before any solving', async () => {
    const { token, id } = await makeWorkspace();
    await seedToday(`build:workspace:${id}`, 20);
    const res = await build(token);
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) });
    expect(solver.calls).toEqual([]);
  });

  it('tells the owner once a day when the everyone-cap refuses, however often it refuses', async () => {
    const { token } = await makeWorkspace();
    await seedToday('build:global:all', 1500);
    mockSend.mockClear();
    expect((await build(token)).status).toBe(429);
    expect((await build(token)).status).toBe(429);
    const until = Date.now() + 2000;
    while (!sentTo(OWNER).length && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
    await new Promise((r) => setTimeout(r, 100));
    const mails = sentTo(OWNER);
    expect(mails).toHaveLength(1);
    expect(mails[0].text).toContain('1,500 builds');
  });

  it('needs the workspace token', async () => {
    expect((await build(null)).status).toBe(401);
  });

  it('logs no setup and no names', async () => {
    const spies = ['info', 'warn', 'error', 'debug'].map((l) => jest.spyOn(logger, l));
    const { token } = await makeWorkspace();
    await build(token);
    const line = spies[0].mock.calls.map(([o]) => o).find((o) => o && o.event === 'timetable_build');
    expect(Object.keys(line).sort()).toEqual(['counted', 'elapsedMs', 'event', 'status', 'workspaceId']);
    const all = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    expect(all).not.toMatch(/Mr\. Patel|Grade 4|Birch Lane/);
  });
});

// ── Timetables ──────────────────────────────────────────────────────────────
describe('the saved timetables', () => {
  const built = async () => {
    const ws = await makeWorkspace();
    const res = await build(ws.token);
    return { ...ws, run: res.body.run };
  };

  it('lists them and gets one with its lessons and setup', async () => {
    const { token, run } = await built();
    const list = await withToken('get', '/api/timetable/workspace/schedules', token);
    expect(list.status).toBe(200);
    expect(list.body).toHaveLength(3);
    expect(list.body[0]).toEqual({
      id: expect.any(String), title: expect.any(String), runId: run.id, optionIndex: 0,
      runDate: expect.any(String), createdAt: expect.any(String), updatedAt: expect.any(String),
    });
    const one = await withToken('get', `/api/timetable/workspace/schedules/${run.options[1].scheduleId}`, token);
    expect(one.status).toBe(200);
    expect(one.body.schedule).toMatchObject({ id: run.options[1].scheduleId, title: run.options[1].title, runId: run.id, optionIndex: 1, setup: birchSetup() });
    expect(one.body.schedule.sessions).toEqual(run.options[1].sessions);
  });

  it("never shows another workspace's timetable", async () => {
    const { run } = await built();
    const other = await makeWorkspace();
    const id = run.options[0].scheduleId;
    for (const [method, body] of [['get'], ['patch', { title: 'Mine now' }], ['put', { sessions: birchWeek() }], ['delete']]) {
      const res = await withToken(method, `/api/timetable/workspace/schedules/${id}`, other.token).send(body);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, message: "We couldn't find that timetable." });
    }
    expect((await withToken('get', '/api/timetable/workspace/schedules/not-a-uuid', other.token)).status).toBe(404);
  });

  it('renames one: 1 to 80 characters, trimmed', async () => {
    const { token, run } = await built();
    const url = `/api/timetable/workspace/schedules/${run.options[0].scheduleId}`;
    const ok = await withToken('patch', url, token).send({ title: '  Fall term  ' });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, schedule: { title: 'Fall term' } });
    for (const title of ['   ', 'x'.repeat(81), 5]) {
      const bad = await withToken('patch', url, token).send({ title });
      expect(bad.status).toBe(400);
      expect(bad.body).toEqual({ ok: false, message: 'Give the timetable a name of 1 to 80 characters.' });
    }
  });

  it('saves lessons only when they keep every Must, and says what breaks in words', async () => {
    const { token, run } = await built();
    const url = `/api/timetable/workspace/schedules/${run.options[0].scheduleId}`;
    const bad = move(birchWeek(), 'g4-gym:1', { day: 3 });
    const refused = await withToken('put', url, token).send({ sessions: bad });
    expect(refused.status).toBe(422);
    expect(refused.body).toEqual({ ok: false, message: "This timetable can't be saved: Gym on Wednesday at 9:50, Mr. Patel doesn't teach on Wednesdays." });
    const unreadable = await withToken('put', url, token).send({ sessions: 'x' });
    expect(unreadable.status).toBe(400);
    const good = goodWeeks()[1];
    const saved = await withToken('put', url, token).send({ sessions: good });
    expect(saved.status).toBe(200);
    expect(saved.body.ok).toBe(true);
    const one = await withToken('get', url, token);
    expect(one.body.schedule.sessions).toEqual(good);
  });

  it("can't be tricked by a lesson that lies about its room, class or name", async () => {
    // Two classes share the gym on Monday: Grade 4 at 8:30, Grade 5 at 9:10.
    const setup = birchSetup();
    setup.days = [setup.days[0]];
    setup.groups.push({ id: 'g5', name: 'Grade 5' });
    setup.activities = [
      { id: 'g4-gym', name: 'Gym', groupIds: ['g4'], peopleIds: ['mr-patel'], placeId: 'gym', perWeek: 1 },
      { id: 'g5-gym', name: 'Gym', groupIds: ['g5'], peopleIds: ['test-teacher'], placeId: 'gym', perWeek: 1 },
    ];
    setup.rules = [];
    const gym = (courseId, classGroupId, startMin, teacherId) => ({
      courseId, sessionIndex: 0, classGroupId, courseName: 'Gym', day: 1, startMin, endMin: startMin + 40, teacherId, roomId: 'gym',
    });
    const week = [gym('g4-gym', 'g4', at(8, 30), 'mr-patel'), gym('g5-gym', 'g5', at(9, 10), 'test-teacher')];
    solver.handle = async () => [200, solvedEnvelope([week])];
    const { token } = await makeWorkspace(setup);
    const { run } = (await build(token)).body;
    const url = `/api/timetable/workspace/schedules/${run.options[0].scheduleId}`;

    // Grade 5's Gym on top of Grade 4's, with its room sent as none.
    const forged = [week[0], { ...week[1], startMin: at(8, 30), endMin: at(9, 10), roomId: null }];
    const refused = await withToken('put', url, token).send({ sessions: forged });
    expect(refused.status).toBe(422);
    expect(refused.body.message).toMatch(/^This timetable can't be saved: Gym on Monday at 8:30, /);

    // A class and a name that aren't the lesson's are replaced before saving.
    const renamed = [week[0], { ...week[1], classGroupId: 'g4', courseName: 'Free period' }];
    expect((await withToken('put', url, token).send({ sessions: renamed })).status).toBe(200);
    const saved = (await withToken('get', url, token)).body.schedule.sessions;
    expect(saved[1]).toMatchObject({ courseId: 'g5-gym', classGroupId: 'g5', courseName: 'Gym', roomId: 'gym' });

    // Check-swap answers with the lessons as the setup has them.
    const swapped = [{ ...week[0], startMin: at(9, 10), endMin: at(9, 50), classGroupId: 'g5', roomId: null }, { ...week[1], startMin: at(8, 30), endMin: at(9, 10) }];
    const checked = await withToken('post', '/api/timetable/workspace/check-swap', token)
      .send({ runId: run.id, optionIndex: 0, sessions: swapped, a: 'g4-gym:0', b: 'g5-gym:0' });
    expect(checked.body.tone).toBe('ok');
    expect(checked.body.sessions[0]).toMatchObject({ courseId: 'g4-gym', classGroupId: 'g4', roomId: 'gym' });
  });

  it('deletes one, and deleting the workspace removes its runs and timetables', async () => {
    const { token, id, run } = await built();
    const del = await withToken('delete', `/api/timetable/workspace/schedules/${run.options[2].scheduleId}`, token);
    expect(del.status).toBe(200);
    expect(del.body).toEqual({ ok: true });
    expect((await withToken('get', '/api/timetable/workspace/schedules', token)).body).toHaveLength(2);
    expect((await withToken('delete', '/api/timetable/workspace', token)).status).toBe(200);
    expect((await q('SELECT count(*)::int AS n FROM timetable_runs WHERE workspace_id = $1', [id])).rows[0].n).toBe(0);
    expect((await q('SELECT count(*)::int AS n FROM timetable_schedules WHERE workspace_id = $1', [id])).rows[0].n).toBe(0);
  });

  it("counts them in the owner's list", async () => {
    const { id } = await built();
    const { listLeads, leadView } = require('../../../services/timetable/workspaces');
    const lead = (await listLeads()).map(leadView).find((l) => l.id === id);
    expect(lead.scheduleCount).toBe(3);
  });
});

// ── Swaps ───────────────────────────────────────────────────────────────────
describe('POST /api/timetable/workspace/check-swap', () => {
  const swap = (week, a, b) => {
    const A = week.find((s) => `${s.courseId}:${s.sessionIndex}` === a);
    const B = week.find((s) => `${s.courseId}:${s.sessionIndex}` === b);
    return week.map((s) => {
      if (s === A) return { ...s, day: B.day, startMin: B.startMin, endMin: B.startMin + (A.endMin - A.startMin) };
      if (s === B) return { ...s, day: A.day, startMin: A.startMin, endMin: A.startMin + (B.endMin - B.startMin) };
      return s;
    });
  };
  const check = (token, runId, sessions, a, b) => withToken('post', '/api/timetable/workspace/check-swap', token).send({ runId, optionIndex: 0, sessions, a, b });

  it('refuses Gym on Wednesday, warns for Math after lunch, and says ok for a clean swap', async () => {
    const { token } = await makeWorkspace();
    const { run } = (await build(token)).body;
    const err = await check(token, run.id, swap(birchWeek(), 'g4-gym:0', 'g4-math:2'), 'g4-gym:0', 'g4-math:2');
    expect(err.status).toBe(200);
    expect(err.body).toEqual({ tone: 'error', message: "Can't move Gym to Wednesday: Mr. Patel doesn't teach on Wednesdays.", sessions: birchWeek() });
    const warn = await check(token, run.id, swap(birchWeek(), 'g4-math:2', 'g4-english:2'), 'g4-math:2', 'g4-english:2');
    expect(warn.body).toMatchObject({ tone: 'warn', message: 'Swapped, but "Math isn\'t right after lunch" isn\'t kept now.' });
    const ok = await check(token, run.id, swap(birchWeek(), 'g4-math:0', 'g4-english:0'), 'g4-math:0', 'g4-english:0');
    expect(ok.body).toMatchObject({ tone: 'ok', message: 'Swapped. Everything still fits.' });
  });

  it("answers 404 for a run that isn't this workspace's, and 400 for lessons it can't read", async () => {
    const { token } = await makeWorkspace();
    const { run } = (await build(token)).body;
    const other = await makeWorkspace();
    expect((await check(other.token, run.id, birchWeek(), 'g4-math:0', 'g4-english:0')).status).toBe(404);
    expect((await check(token, run.id, 'nope', 'g4-math:0', 'g4-english:0')).status).toBe(400);
    expect((await check(token, run.id, birchWeek(), 'g4-math:0', 'g4-math:0')).body).toEqual({ ok: false, message: 'Pick two different lessons to swap.' });
  });
});

// ── An optional build on the real local solver ─────────────────────────────
// Runs only when a local solver answers on LOCAL_SOLVER_URL (see the report).
const LOCAL = process.env.LOCAL_SOLVER_URL;
(LOCAL ? describe : describe.skip)('with the local Python solver', () => {
  it('builds the Birch Lane week for real, and every option keeps every Must', async () => {
    process.env.PUBLIC_SOLVER_URL = LOCAL;
    const { token } = await makeWorkspace();
    const res = await build(token);
    expect(res.body.ok).toBe(true);
    expect(res.body.run.options.length).toBeGreaterThan(0);
    for (const o of res.body.run.options) expect(o.sessions.some((s) => s.courseId === 'g4-gym' && s.day === 3)).toBe(false);
  }, 60000);

  it('says why Gym 3 times a week cannot fit, with fixes the solver built', async () => {
    process.env.PUBLIC_SOLVER_URL = LOCAL;
    const setup = birchSetup();
    setup.activities[0].perWeek = 3;
    setup.activities[0].maxPerDay = 1;
    const { token } = await makeWorkspace(setup);
    const res = await build(token);
    expect(res.body).toMatchObject({ ok: false, reason: 'infeasible', runsLeft: 3 });
    expect(res.body.explanation.causes.length).toBeGreaterThan(0);
    expect(res.body.explanation.causes[0].text).toMatch(/Mr\. Patel/);
    expect(res.body.explanation.fixes.length).toBeGreaterThan(0);
    expect(res.body.explanation.fixes.length).toBeLessThanOrEqual(3);
  }, 90000);
});
