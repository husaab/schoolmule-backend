// Unit: building a free workspace's timetable (services/timetable/build.js).
// The solver, the database, the model and email are stand-ins.

jest.mock('../../../../services/timetable/solverClient', () => ({ solve: jest.fn(), explain: jest.fn(), isOn: jest.fn() }));
jest.mock('../../../../services/timetable/runs', () => ({ recordRun: jest.fn(), saveCountedRun: jest.fn(), runsUsed: jest.fn() }));
jest.mock('../../../../services/timetable/workspaces', () => ({ saveSetup: jest.fn() }));
jest.mock('../../../../services/timetable/ai/revise', () => ({ revise: jest.fn() }));
jest.mock('../../../../services/timetable/limits', () => ({ consume: jest.fn() }));
jest.mock('../../../../services/timetable/notifyOwner', () => ({ notifyOwner: jest.fn() }));
jest.mock('../../../../services/timetable/fixes', () => ({
  ...jest.requireActual('../../../../services/timetable/fixes'),
  verifyFixes: jest.fn(),
}));

const solverClient = require('../../../../services/timetable/solverClient');
const runs = require('../../../../services/timetable/runs');
const workspaces = require('../../../../services/timetable/workspaces');
const { revise } = require('../../../../services/timetable/ai/revise');
const { consume } = require('../../../../services/timetable/limits');
const { notifyOwner } = require('../../../../services/timetable/notifyOwner');
const { verifyFixes } = require('../../../../services/timetable/fixes');
const logger = require('../../../../logger');
const { buildForWorkspace, alertDailyCap, BuildError, MESSAGES } = require('../../../../services/timetable/build');
const { PUBLIC_BUDGET_MS, EXPLAIN_BUDGET_MS } = require('../../../../config/timetableLimits');
const { birchSetup, birchWeek, at } = require('./setupFixtures');

const WS_ID = '00000000-0000-4000-8000-000000000001';
const workspace = (over = {}) => ({ id: WS_ID, runs_used: 0, setup: birchSetup(), ...over });
const move = (week, k, change) => week.map((s) => (`${s.courseId}:${s.sessionIndex}` === k ? { ...s, ...change } : s));
// Three weeks that all keep every Must of the Birch Lane setup.
const weeks = () => [
  birchWeek(),
  move(birchWeek(), 'g4-english:2', { startMin: at(9, 10), endMin: at(9, 50) }),
  move(move(birchWeek(), 'g4-math:0', { startMin: at(9, 10), endMin: at(9, 50) }), 'g4-english:0', { startMin: at(8, 30), endMin: at(9, 10) }),
];
const solved = (list = weeks()) => ({
  ok: true,
  candidates: list.map((sessions, i) => ({ candidateIndex: i, sessions, metrics: { teacherLoadStdDev: 0, spareSlots: 4 } })),
  meta: { returned: list.length },
});
const infeasible = (explanation) => ({
  ok: false, phase: 'search', diagnostics: [{ code: 'INFEASIBLE', message: 'x' }], partial: null,
  ...(explanation === undefined ? {} : { explanation }), meta: { timedOut: false },
});

let info;
beforeEach(() => {
  jest.clearAllMocks();
  info = jest.spyOn(logger, 'info').mockImplementation(() => {});
  jest.spyOn(logger, 'warn').mockImplementation(() => {});
  jest.spyOn(logger, 'error').mockImplementation(() => {});
  runs.recordRun.mockResolvedValue('run-x');
  runs.runsUsed.mockResolvedValue(null);
  solverClient.isOn.mockReturnValue(true);
  let n = 0;
  runs.saveCountedRun.mockImplementation(async (_id, { options }) => {
    n += 1;
    return { runId: `run-${n}`, runsUsed: n, scheduleIds: options.map((o) => `sched-${n}-${o.index}`) };
  });
  verifyFixes.mockImplementation(async (_setup, fixes) => fixes.slice(0, 2));
});
afterEach(() => jest.restoreAllMocks());

describe('the 3 free timetables', () => {
  it('gives 3 builds, then the 4th says the free timetables are used up', async () => {
    solverClient.solve.mockResolvedValue(solved());
    const ws = workspace();
    for (const left of [2, 1, 0]) {
      const out = await buildForWorkspace(ws);
      expect(out).toMatchObject({ ok: true, runsLeft: left });
      ws.runs_used = 3 - left;
    }
    solverClient.solve.mockClear();
    const out = await buildForWorkspace(ws);
    expect(out).toEqual({ ok: false, reason: 'limit', message: "You've used your 3 free timetables.", runsLeft: 0 });
    expect(solverClient.solve).not.toHaveBeenCalled();
    expect(runs.recordRun).toHaveBeenLastCalledWith(WS_ID, expect.objectContaining({ status: 'limit' }));
  });

  it('saves the run and one timetable per option, and names the options', async () => {
    solverClient.solve.mockResolvedValue(solved());
    const out = await buildForWorkspace(workspace());
    expect(runs.saveCountedRun).toHaveBeenCalledTimes(1);
    const [, saved] = runs.saveCountedRun.mock.calls[0];
    expect(saved.options).toHaveLength(3);
    expect(saved.setup).toEqual(birchSetup());
    expect(out.run.id).toBe('run-1');
    expect(out.run.options.map((o) => o.scheduleId)).toEqual(['sched-1-0', 'sched-1-1', 'sched-1-2']);
    const titles = out.run.options.map((o) => o.title);
    expect(new Set(titles).size).toBe(3);
    for (const o of out.run.options) {
      expect(o).toEqual({
        index: expect.any(Number), scheduleId: expect.any(String), title: expect.any(String), meta: expect.objectContaining({ text: expect.any(String) }),
        sessions: expect.any(Array), metrics: expect.objectContaining({ spareSlots: 4, preferences: { kept: 1, total: 1, missed: [] } }),
      });
    }
    expect(runs.recordRun).not.toHaveBeenCalled();
  });

  it('asks for 3 options within the public budget, from the public solver', async () => {
    solverClient.solve.mockResolvedValue(solved());
    await buildForWorkspace(workspace());
    const [input, opts] = solverClient.solve.mock.calls[0];
    expect(input.config).toMatchObject({ candidateCount: 3, timeBudgetMs: PUBLIC_BUDGET_MS });
    expect(opts).toEqual({ publicTool: true });
  });

  it('says limit, and counts nothing, when another build took the last one first', async () => {
    solverClient.solve.mockResolvedValue(solved());
    runs.saveCountedRun.mockResolvedValueOnce(null);
    const out = await buildForWorkspace(workspace({ runs_used: 2 }));
    expect(out).toEqual({ ok: false, reason: 'limit', message: MESSAGES.limit, runsLeft: 0 });
    expect(runs.recordRun).toHaveBeenCalledWith(WS_ID, expect.objectContaining({ status: 'limit' }));
  });
});

describe('builds that do not count', () => {
  it('nothing fits: the causes in words and the checked fixes, uncounted', async () => {
    const setup = birchSetup();
    setup.activities[0].perWeek = 3;
    setup.activities[0].maxPerDay = 1;
    solverClient.solve.mockResolvedValue(infeasible({ core: [{ type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }], minimal: true }));
    const out = await buildForWorkspace(workspace({ setup, runs_used: 1 }));
    expect(out.ok).toBe(false);
    expect(out.reason).toBe('infeasible');
    expect(out.runsLeft).toBe(2);
    expect(out.explanation.causes[0].text).toBe('Gym for Grade 4 is 3 times a week, at most 1 a day, but Mr. Patel is in on only 2 days. That comes from "Mr. Patel doesn\'t teach on Wednesdays".');
    expect(out.explanation.fixes.map((f) => f.id)).toEqual(['widen:mr-patel:wed', 'share:mr-patel']);
    expect(out.message).toBeUndefined();
    expect(verifyFixes).toHaveBeenCalledWith(setup, expect.arrayContaining([expect.objectContaining({ id: 'widen:mr-patel:wed' })]), { pins: [] });
    expect(runs.saveCountedRun).not.toHaveBeenCalled();
    expect(runs.recordRun).toHaveBeenCalledWith(WS_ID, expect.objectContaining({
      status: 'infeasible',
      explanation: expect.objectContaining({ causes: out.explanation.causes, fixes: out.explanation.fixes }),
    }));
  });

  it('an explain error or an empty core: no causes and the plain line instead', async () => {
    solverClient.solve.mockResolvedValue(infeasible({ core: [], minimal: false, error: 'EXPLAIN_MODEL_INVALID' }));
    const out = await buildForWorkspace(workspace());
    expect(out).toEqual({
      ok: false, reason: 'infeasible', explanation: { causes: [], fixes: [] },
      message: "These lessons don't fit in the week as set up. Try fewer lessons or more open time.", runsLeft: 3,
    });
    expect(solverClient.explain).not.toHaveBeenCalled();
    expect(verifyFixes).not.toHaveBeenCalled();
  });

  it('asks the solver why, with a short budget, when the build did not say', async () => {
    solverClient.solve.mockResolvedValue(infeasible(undefined));
    solverClient.explain.mockResolvedValue({ core: [{ type: 'teacher_days', teacherId: 'mr-patel' }], minimal: true });
    const out = await buildForWorkspace(workspace());
    expect(solverClient.explain.mock.calls[0][0].config.timeBudgetMs).toBe(EXPLAIN_BUDGET_MS);
    expect(solverClient.explain.mock.calls[0][1]).toEqual({ publicTool: true });
    expect(out.explanation.causes).toHaveLength(1);
  });

  it('busy and timeout are uncounted, with a try-again line', async () => {
    solverClient.solve.mockResolvedValueOnce({ ok: false, phase: 'busy' });
    expect(await buildForWorkspace(workspace())).toEqual({ ok: false, reason: 'busy', message: 'The timetable builder is busy. Try again in a minute.', runsLeft: 3 });
    solverClient.solve.mockResolvedValueOnce({ ok: false, phase: 'timeout' });
    expect(await buildForWorkspace(workspace())).toEqual({ ok: false, reason: 'timeout', message: 'That took too long. Try again in a minute.', runsLeft: 3 });
    solverClient.solve.mockResolvedValueOnce({ ...infeasible(undefined), meta: { timedOut: true } });
    expect(await buildForWorkspace(workspace())).toMatchObject({ reason: 'timeout' });
    expect(runs.saveCountedRun).not.toHaveBeenCalled();
    expect(runs.recordRun.mock.calls.map(([, r]) => r.status)).toEqual(['busy', 'timeout', 'timeout']);
  });

  it('says the builder is off when no public solver is set', async () => {
    solverClient.solve.mockResolvedValue({ ok: false, phase: 'off' });
    expect(await buildForWorkspace(workspace())).toEqual({ ok: false, reason: 'error', message: "The timetable builder isn't switched on yet.", runsLeft: 3 });
  });

  it('says the builder is off before asking the model or saving anything', async () => {
    solverClient.isOn.mockReturnValue(false);
    const out = await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
    expect(out).toEqual({ ok: false, reason: 'error', message: "The timetable builder isn't switched on yet.", runsLeft: 3 });
    expect(revise).not.toHaveBeenCalled();
    expect(workspaces.saveSetup).not.toHaveBeenCalled();
    expect(solverClient.solve).not.toHaveBeenCalled();
  });

  it('gives the free timetables left as they are now, not as they were when the build began', async () => {
    solverClient.solve.mockResolvedValue({ ok: false, phase: 'busy' });
    runs.runsUsed.mockResolvedValue(2);
    expect(await buildForWorkspace(workspace({ runs_used: 0 }))).toMatchObject({ reason: 'busy', runsLeft: 1 });
    expect(runs.runsUsed).toHaveBeenCalledWith(WS_ID);
    runs.runsUsed.mockRejectedValue(new Error('db down'));
    expect(await buildForWorkspace(workspace({ runs_used: 0 }))).toMatchObject({ reason: 'busy', runsLeft: 3 });
  });

  it('never hands over an option the validator refuses', async () => {
    const bad = move(birchWeek(), 'g4-gym:0', { day: 3 });
    solverClient.solve.mockResolvedValue(solved([bad]));
    const out = await buildForWorkspace(workspace());
    expect(out).toEqual({ ok: false, reason: 'error', message: MESSAGES.ours, runsLeft: 3 });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ code: 'SOLVER_ORACLE_MISMATCH' }), expect.any(String));
    expect(runs.saveCountedRun).not.toHaveBeenCalled();
  });

  it('says what is missing before building a setup that is not ready', async () => {
    const setup = birchSetup();
    setup.groups = [];
    setup.activities = [];
    setup.rules = [];
    expect(await buildForWorkspace(workspace({ setup }))).toMatchObject({ ok: false, reason: 'error', message: 'Add at least one class.' });
    expect(await buildForWorkspace(workspace({ setup: null }))).toMatchObject({ ok: false, reason: 'error', message: MESSAGES.noSetup });
    expect(solverClient.solve).not.toHaveBeenCalled();
  });
});

describe('pins and a change in words', () => {
  const pin = { courseId: 'g4-gym', sessionIndex: 0, day: 2, startMin: at(8, 30), teacherId: 'mr-patel', roomId: 'gym' };

  it('sends the locked lessons as pins', async () => {
    solverClient.solve.mockResolvedValue(solved());
    await buildForWorkspace(workspace(), { pins: [{ ...pin, extra: 'dropped' }] });
    expect(solverClient.solve.mock.calls[0][0].pins).toEqual([pin]);
  });

  it('refuses pins it cannot read, and a pin that cannot stay, before solving', async () => {
    await expect(buildForWorkspace(workspace(), { pins: [{ ...pin, day: 'x' }] })).rejects.toBeInstanceOf(BuildError);
    await expect(buildForWorkspace(workspace(), { pins: 'x' })).rejects.toBeInstanceOf(BuildError);
    expect(await buildForWorkspace(workspace(), { pins: [{ ...pin, courseId: 'nope' }] })).toMatchObject({ reason: 'error', message: MESSAGES.pins });
    expect(solverClient.solve).not.toHaveBeenCalled();
  });

  it('works the change into the setup, saves it, builds it and sends it back', async () => {
    const changed = birchSetup();
    changed.activities[1].perWeek = 2;
    revise.mockResolvedValue({ patch: [], summary: 'x', setup: changed });
    solverClient.solve.mockResolvedValue(solved([birchWeek().filter((s) => !(s.courseId === 'g4-math' && s.sessionIndex === 2))]));
    const out = await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
    expect(revise).toHaveBeenCalledWith(expect.objectContaining({ setup: birchSetup(), instruction: 'Math twice a week' }));
    expect(workspaces.saveSetup).toHaveBeenCalledWith(WS_ID, changed);
    expect(solverClient.solve.mock.calls[0][0].courses.find((c) => c.courseId === 'g4-math').sessionsPerWeek).toBe(2);
    expect(out).toMatchObject({ ok: true, setup: changed });
    expect(runs.saveCountedRun.mock.calls[0][1].setup).toEqual(changed);
  });

  it('does not ask the model once the free timetables are used up', async () => {
    expect(await buildForWorkspace(workspace({ runs_used: 3 }), { instruction: 'x' })).toMatchObject({ reason: 'limit' });
    expect(revise).not.toHaveBeenCalled();
  });
});

describe('every build is a run', () => {
  const statusOf = () => runs.recordRun.mock.calls.map(([, r]) => r);

  it('keeps no setup for a limit, or for an error before the solver was asked', async () => {
    await buildForWorkspace(workspace({ runs_used: 3 }));
    const setup = birchSetup();
    setup.groups = [];
    setup.activities = [];
    setup.rules = [];
    await buildForWorkspace(workspace({ setup }));
    solverClient.isOn.mockReturnValue(false);
    await buildForWorkspace(workspace());
    expect(statusOf()).toEqual([
      expect.objectContaining({ status: 'limit', setup: null }),
      expect.objectContaining({ status: 'error', setup: null }),
      expect.objectContaining({ status: 'error', setup: null }),
    ]);
  });

  it('keeps the setup once the solver was asked', async () => {
    solverClient.solve.mockResolvedValue({ ok: false, phase: 'busy' });
    await buildForWorkspace(workspace());
    expect(statusOf()).toEqual([expect.objectContaining({ status: 'busy', setup: birchSetup() })]);
  });

  it('saves an error run, then lets the original error through, when the model refuses or saving fails', async () => {
    const refusal = Object.assign(new Error("That change couldn't be made."), { status: 422 });
    revise.mockRejectedValue(refusal);
    await expect(buildForWorkspace(workspace(), { instruction: 'x' })).rejects.toBe(refusal);
    solverClient.solve.mockResolvedValue(solved());
    const down = new Error('db down');
    runs.saveCountedRun.mockRejectedValueOnce(down);
    await expect(buildForWorkspace(workspace())).rejects.toBe(down);
    expect(statusOf()).toEqual([
      expect.objectContaining({ status: 'error', setup: null }),
      expect.objectContaining({ status: 'error', setup: null }),
    ]);
  });

  it('still throws the original error when saving the error run fails too', async () => {
    const refusal = new Error('model down');
    revise.mockRejectedValue(refusal);
    runs.recordRun.mockRejectedValue(new Error('db down'));
    await expect(buildForWorkspace(workspace(), { instruction: 'x' })).rejects.toBe(refusal);
  });
});

describe('logs', () => {
  it('logs the workspace, status, time and count only: never a setup or a name', async () => {
    solverClient.solve.mockResolvedValue(solved());
    await buildForWorkspace(workspace());
    const line = info.mock.calls.find(([o]) => o && o.event === 'timetable_build')[0];
    expect(Object.keys(line).sort()).toEqual(['counted', 'elapsedMs', 'event', 'status', 'workspaceId']);
    expect(line).toMatchObject({ workspaceId: WS_ID, status: 'ok', counted: true });
    const all = JSON.stringify([...info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]);
    expect(all).not.toMatch(/Patel|Grade 4|Birch/);
  });
});

describe('alertDailyCap', () => {
  it('tells the owner once a day when the everyone-cap refuses', async () => {
    consume.mockResolvedValueOnce({ ok: true }).mockResolvedValueOnce({ ok: false, retryAfterSeconds: 100 });
    const refused = [{ scope: 'global', limit: 1500, windowSeconds: 86400 }];
    await alertDailyCap(refused);
    await alertDailyCap(refused);
    expect(consume).toHaveBeenCalledWith('alert:daily_cap', { limit: 1, windowSeconds: 86400 });
    expect(notifyOwner).toHaveBeenCalledTimes(1);
    expect(notifyOwner).toHaveBeenCalledWith('daily_cap_reached', { limit: 1500 });
  });

  it('stays quiet for a workspace or address limit, and never throws', async () => {
    expect(await alertDailyCap([{ scope: 'workspace', limit: 20 }])).toBe(false);
    consume.mockRejectedValueOnce(new Error('db down'));
    expect(await alertDailyCap([{ scope: 'global', limit: 1500 }])).toBe(false);
    expect(notifyOwner).not.toHaveBeenCalled();
  });
});
