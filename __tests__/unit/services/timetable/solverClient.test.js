// Unit: the free generator's solver client (services/timetable/solverClient.js).
// fetch is a stand-in: nothing leaves the machine.

const { solve, explain, isOn, GRACE_MS } = require('../../../../services/timetable/solverClient');

const PUBLIC = 'http://public-solver.example.test';
const APP = 'http://app-solver.example.test';
const input = (budget = 1000) => ({ config: { timeBudgetMs: budget }, days: [] });
const reply = (status, body) => ({ status, ok: status >= 200 && status < 300, json: async () => body });

const saved = { ...process.env };
beforeEach(() => {
  global.fetch = jest.fn();
  delete process.env.PUBLIC_SOLVER_URL;
  delete process.env.SOLVER_TOKEN;
  process.env.SOLVER_URL = APP;
});
afterEach(() => {
  process.env = { ...saved };
  jest.useRealTimers();
});

describe('which solver', () => {
  it('never calls SOLVER_URL when PUBLIC_SOLVER_URL is unset: the builder is off', async () => {
    expect(isOn()).toBe(false);
    expect(await solve(input(), { publicTool: true })).toEqual({ ok: false, phase: 'off' });
    expect(await explain(input(), { publicTool: true })).toEqual({ core: null });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('calls only PUBLIC_SOLVER_URL, with the token as a Bearer', async () => {
    process.env.PUBLIC_SOLVER_URL = `${PUBLIC}/`;
    process.env.SOLVER_TOKEN = 'test-token-not-real';
    global.fetch.mockResolvedValue(reply(200, { ok: true, candidates: [], meta: {} }));
    expect(isOn()).toBe(true);
    await solve(input());
    const [url, init] = global.fetch.mock.calls[0];
    expect(url).toBe(`${PUBLIC}/solve`);
    expect(init.headers.Authorization).toBe('Bearer test-token-not-real');
    expect(JSON.parse(init.body)).toEqual(input());
    expect(global.fetch.mock.calls.every(([u]) => !u.startsWith(APP))).toBe(true);
  });
});

describe('what comes back', () => {
  beforeEach(() => { process.env.PUBLIC_SOLVER_URL = PUBLIC; });

  it('passes the envelope through', async () => {
    const envelope = { ok: false, phase: 'search', diagnostics: [], explanation: { core: [], minimal: false, error: 'EXPLAIN_MODEL_INVALID' } };
    global.fetch.mockResolvedValue(reply(200, envelope));
    expect(await solve(input())).toEqual(envelope);
  });

  it('says busy for a full queue and for a solver it cannot reach', async () => {
    global.fetch.mockResolvedValueOnce(reply(503, { ok: false, phase: 'busy' }));
    expect(await solve(input())).toEqual({ ok: false, phase: 'busy' });
    global.fetch.mockRejectedValueOnce(new TypeError('fetch failed'));
    expect(await solve(input())).toEqual({ ok: false, phase: 'busy' });
  });

  it('says error for an answer that is not an envelope', async () => {
    global.fetch.mockResolvedValueOnce(reply(500, { error: 'solver failed' }));
    expect(await solve(input())).toMatchObject({ ok: false, phase: 'error' });
    global.fetch.mockResolvedValueOnce(reply(200, { candidates: [] }));
    expect(await solve(input())).toEqual({ ok: false, phase: 'error' });
    global.fetch.mockResolvedValueOnce({ status: 200, ok: true, json: async () => { throw new SyntaxError('x'); } });
    expect(await solve(input())).toMatchObject({ ok: false, phase: 'error' });
  });

  it('gives up at the budget plus 5 seconds', async () => {
    jest.useFakeTimers();
    global.fetch.mockImplementation((_url, { signal }) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
    }));
    const pending = solve(input(1000));
    await jest.advanceTimersByTimeAsync(1000 + GRACE_MS - 1);
    let settled = false;
    pending.then(() => { settled = true; });
    await Promise.resolve();
    expect(settled).toBe(false);
    await jest.advanceTimersByTimeAsync(1);
    expect(await pending).toEqual({ ok: false, phase: 'timeout' });
  });

  it('says timeout, not error, when the deadline passes while the answer is still arriving', async () => {
    jest.useFakeTimers();
    global.fetch.mockImplementation(async (_url, { signal }) => ({
      status: 200,
      ok: true,
      json: () => new Promise((_resolve, reject) => {
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })));
      }),
    }));
    const pending = solve(input(1000));
    await jest.advanceTimersByTimeAsync(1000 + GRACE_MS);
    expect(await pending).toEqual({ ok: false, phase: 'timeout' });
  });

  it("reads explain's core, and an explain error as no core", async () => {
    global.fetch.mockResolvedValueOnce(reply(200, { ok: true, core: [{ type: 'teacher_days', teacherId: 't' }], minimal: true, elapsedMs: 3 }));
    expect(await explain(input())).toEqual({ core: [{ type: 'teacher_days', teacherId: 't' }], minimal: true });
    global.fetch.mockResolvedValueOnce(reply(200, { ok: false, error: 'EXPLAIN_MODEL_INVALID', elapsedMs: 3 }));
    expect(await explain(input())).toEqual({ core: null, error: 'EXPLAIN_MODEL_INVALID' });
    global.fetch.mockResolvedValueOnce(reply(200, { ok: true, core: [], minimal: false, unknown: true }));
    expect(await explain(input())).toEqual({ core: [], minimal: false, unknown: true });
    expect(global.fetch.mock.calls.map(([u]) => u)).toEqual([`${PUBLIC}/explain`, `${PUBLIC}/explain`, `${PUBLIC}/explain`]);
  });
});
