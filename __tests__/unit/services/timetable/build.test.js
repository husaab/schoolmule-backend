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
const {
  PUBLIC_BUDGET_MS, EXPLAIN_BUDGET_MS, FIX_CHECK_BUDGET_MS, CLOSEST_BUDGET_MS, CLOSEST_MIN_BUDGET_MS, BUILD_DEADLINE_MS, SOLVER_GRACE_MS,
  MIN_BUILD_BUDGET_MS,
} = require('../../../../config/timetableLimits');
const { birchSetup, birchWeek, at, frenchSetup, frenchClosestWeek, frenchClosestReply, CHEN_CORE } = require('./setupFixtures');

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
    expect(verifyFixes).toHaveBeenCalledWith(setup, expect.arrayContaining([expect.objectContaining({ id: 'widen:mr-patel:wed' })]), expect.objectContaining({ pins: [] }));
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

  describe('time left after the change', () => {
    let now;
    beforeEach(() => {
      now = 9000000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });
    // The model takes `ms` to work the change in.
    const reviseTakes = (ms) => revise.mockImplementation(async ({ setup }) => {
      now += ms;
      return { patch: [], summary: 'x', setup };
    });

    it('builds with what is left of the deadline when the change took a while', async () => {
      reviseTakes(30000);
      solverClient.solve.mockResolvedValue(solved());
      const out = await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
      expect(out).toMatchObject({ ok: true });
      expect(solverClient.solve.mock.calls[0][0].config.timeBudgetMs).toBe(BUILD_DEADLINE_MS - 30000 - SOLVER_GRACE_MS);
    });

    it('keeps the whole public budget when there is time for it', async () => {
      reviseTakes(2000);
      solverClient.solve.mockResolvedValue(solved());
      await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
      expect(solverClient.solve.mock.calls[0][0].config.timeBudgetMs).toBe(PUBLIC_BUDGET_MS);
    });

    it('says it took too long, and counts nothing, when too little time is left to build', async () => {
      reviseTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - MIN_BUILD_BUDGET_MS + 1);
      const out = await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
      expect(solverClient.solve).not.toHaveBeenCalled();
      expect(runs.saveCountedRun).not.toHaveBeenCalled();
      expect(out).toEqual({ ok: false, reason: 'timeout', message: MESSAGES.timeout, runsLeft: 3, setup: birchSetup() });
      expect(runs.recordRun).toHaveBeenCalledWith(WS_ID, expect.objectContaining({ status: 'timeout', setup: null }));
      // The change was still saved, so building again skips the model.
      expect(workspaces.saveSetup).toHaveBeenCalledWith(WS_ID, birchSetup());
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: WS_ID, reason: 'deadline' }), expect.any(String));
    });

    it('builds with exactly the floor, and no less', async () => {
      reviseTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - MIN_BUILD_BUDGET_MS);
      solverClient.solve.mockResolvedValue(solved());
      await buildForWorkspace(workspace(), { instruction: 'Math twice a week' });
      expect(solverClient.solve.mock.calls[0][0].config.timeBudgetMs).toBe(MIN_BUILD_BUDGET_MS);
    });
  });
});

describe('a setup too big for the solver', () => {
  it('says so in plain words, and counts nothing', async () => {
    solverClient.solve.mockResolvedValue({
      ok: false, phase: 'input', partial: null, meta: null,
      diagnostics: [{ code: 'MODEL_TOO_LARGE', message: 'The model would have 9000000 variables.' }],
    });
    const out = await buildForWorkspace(workspace());
    expect(out).toEqual({
      ok: false,
      reason: 'error',
      message: 'This timetable is too big for the free builder. Try fewer lessons, shorter days, or a larger time step.',
      runsLeft: 3,
    });
    expect(MESSAGES.tooBig).toBe(out.message);
    expect(runs.saveCountedRun).not.toHaveBeenCalled();
    expect(runs.recordRun).toHaveBeenCalledWith(WS_ID, expect.objectContaining({ status: 'error' }));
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

// ── The closest timetable when nothing fits ─────────────────────────────────
// The web reads `closest` strictly (schoolmule src/lib/timetable/flow.ts
// closestFrom): anything malformed drops all of it. This is that reader, rule for rule.
const isWhole = (v, min) => Number.isInteger(v) && v >= min;
function readsAsClosest(c) {
  if (!c || typeof c !== 'object' || !Array.isArray(c.sessions) || !Array.isArray(c.unplaced)) return false;
  if (!isWhole(c.placedCount, 1) || !isWhole(c.unplacedCount, 1) || typeof c.best !== 'boolean') return false;
  const lesson = (s) => Boolean(s) && typeof s === 'object' && typeof s.courseId === 'string' && typeof s.classGroupId === 'string'
    && typeof s.teacherId === 'string' && ['sessionIndex', 'day', 'startMin', 'endMin'].every((k) => typeof s[k] === 'number');
  const leftOut = (u) => Boolean(u) && typeof u === 'object' && typeof u.activityId === 'string' && typeof u.groupId === 'string'
    && typeof u.text === 'string' && u.text.trim() !== '' && isWhole(u.count, 1);
  return c.sessions.length > 0 && c.sessions.every(lesson) && c.unplaced.length > 0 && c.unplaced.every(leftOut);
}

const isClosestCall = (input) => Boolean(input && input.mode === 'closest');
const closestCalls = () => solverClient.solve.mock.calls.filter(([input]) => isClosestCall(input));
const mainCalls = () => solverClient.solve.mock.calls.filter(([input]) => !isClosestCall(input));
const CHEN_INFEASIBLE = () => infeasible({ core: CHEN_CORE, minimal: true });
/** The build's solve says nothing fits; the closest call gets `closest` (an answer, or a function of the input). */
function nothingFits({ main = CHEN_INFEASIBLE(), closest = frenchClosestReply() } = {}) {
  solverClient.solve.mockImplementation(async (input, opts) => {
    if (!isClosestCall(input)) return typeof main === 'function' ? main(input, opts) : main;
    return typeof closest === 'function' ? closest(input, opts) : closest;
  });
}
const french = (over = {}) => workspace({ setup: frenchSetup(), ...over });
const reply = (change) => {
  const r = frenchClosestReply();
  change(r);
  return r;
};
const wait = (ms = 10) => new Promise((resolve) => setTimeout(resolve, ms));
const CHEN_CAUSE = 'Ms. Chen teaches French to Grade 4 and Grade 5, 12 times a week. That\'s 24 lessons, but Ms. Chen is in for only 15 periods. That comes from "Ms. Chen only comes Monday, Tuesday and Wednesday mornings".';
const LEFT_OUT = [
  { activityId: 'g4-french', groupId: 'g4', count: 4, text: '4 French lessons for Grade 4' },
  { activityId: 'g5-french', groupId: 'g5', count: 5, text: '5 French lessons for Grade 5' },
];
const causesOf = (out) => out.explanation.causes.map((c) => c.text);
const recorded = () => runs.recordRun.mock.calls.map(([, r]) => r);

describe('the closest timetable when nothing fits', () => {
  beforeEach(() => solverClient.solve.mockReset());

  it('overloaded French: the 25 lessons that fit, and the 9 French lessons left out, in words', async () => {
    nothingFits();
    const out = await buildForWorkspace(french());
    expect(out).toMatchObject({ ok: false, reason: 'infeasible', runsLeft: 3 });
    expect(causesOf(out)).toEqual([CHEN_CAUSE]);
    expect(out.closest).toEqual({ sessions: frenchClosestWeek(), unplaced: LEFT_OUT, placedCount: 25, unplacedCount: 9, best: true });
    expect(Object.keys(out.closest).sort()).toEqual(['best', 'placedCount', 'sessions', 'unplaced', 'unplacedCount']);
    expect(readsAsClosest(out.closest)).toBe(true);
    expect(out.closest.unplaced.filter((u) => u.activityId.endsWith('-french')).reduce((n, u) => n + u.count, 0)).toBe(9);
    expect(out.closest.sessions.filter((s) => s.courseId.endsWith('-math'))).toHaveLength(10);
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('asks the public solver for it with its own budget and the build\'s locked lessons', async () => {
    const pin = { courseId: 'g4-french', sessionIndex: 0, day: 1, startMin: at(8), teacherId: 'ms-chen', roomId: null };
    nothingFits();
    const out = await buildForWorkspace(french(), { pins: [pin] });
    expect(closestCalls()).toHaveLength(1);
    const [[input, opts]] = closestCalls();
    expect(opts).toEqual({ publicTool: true });
    expect(input.mode).toBe('closest');
    expect(input.config.timeBudgetMs).toBe(CLOSEST_BUDGET_MS);
    expect(input.pins).toEqual([pin]);
    expect(input.courses.map((c) => c.courseId)).toEqual(['g4-french', 'g5-french', 'g4-math', 'g5-math']);
    expect(mainCalls()[0][0]).not.toHaveProperty('mode');
    expect(out.closest).toMatchObject({ placedCount: 25, unplacedCount: 9 });
  });

  it('uses each template\'s words for what is left out', async () => {
    nothingFits();
    const camp = { ...frenchSetup(), template: 'camp' };
    const out = await buildForWorkspace(workspace({ setup: camp }));
    expect(out.closest.unplaced.map((u) => u.text)).toEqual(['4 French activities for Grade 4', '5 French activities for Grade 5']);
    const r = frenchClosestReply();
    r.partial.placedSessions = r.partial.placedSessions.filter((s) => !(s.courseId === 'g4-math' && s.sessionIndex === 4));
    r.partial.unplaced.push({ courseId: 'g4-math', classGroupId: 'g4', count: 1 });
    nothingFits({ closest: r });
    expect((await buildForWorkspace(french())).closest.unplaced.at(-1)).toEqual({ activityId: 'g4-math', groupId: 'g4', count: 1, text: '1 Math lesson for Grade 4' });
  });

  it('is "best" only when the solver proved no week places more', async () => {
    nothingFits({ closest: frenchClosestReply({ optimal: false }) });
    const notProved = await buildForWorkspace(french());
    expect(notProved.closest.best).toBe(false);
    expect(readsAsClosest(notProved.closest)).toBe(true);
    nothingFits({ closest: reply((r) => { delete r.meta.optimal; }) });
    expect((await buildForWorkspace(french())).closest.best).toBe(false);
    nothingFits({ closest: reply((r) => { r.meta.optimal = 'yes'; }) });
    expect((await buildForWorkspace(french())).closest.best).toBe(false);
  });

  it('is never saved, never counted and never a run: the run row only notes it', async () => {
    nothingFits();
    const out = await buildForWorkspace(french({ runs_used: 1 }));
    expect(out.runsLeft).toBe(2);
    expect(out).not.toHaveProperty('run');
    expect(JSON.stringify(out.closest)).not.toMatch(/scheduleId|runId|"index"|"title"/);
    expect(runs.saveCountedRun).not.toHaveBeenCalled();
    expect(recorded()).toHaveLength(1);
    const [row] = recorded();
    expect(row.status).toBe('infeasible');
    expect(row.explanation.closest).toEqual({ placedCount: 25, unplacedCount: 9, best: true });
    expect(JSON.stringify(row)).not.toMatch(/sessionIndex|placedSessions/);
  });

  it('logs what became of it, never a name', async () => {
    nothingFits();
    await buildForWorkspace(french());
    const line = info.mock.calls.find(([o]) => o && o.event === 'timetable_closest')[0];
    expect(line).toMatchObject({ workspaceId: WS_ID, outcome: 'shown' });
    const all = JSON.stringify([...info.mock.calls, ...logger.warn.mock.calls, ...logger.error.mock.calls]);
    expect(all).not.toMatch(/Chen|French|Grade|Pine/);
  });

  it('is not asked for when the build ran out of time with no explanation', async () => {
    nothingFits({ main: { ...infeasible(undefined), meta: { timedOut: true } } });
    const out = await buildForWorkspace(french());
    expect(out).toEqual({ ok: false, reason: 'timeout', message: MESSAGES.timeout, runsLeft: 3 });
    expect(closestCalls()).toHaveLength(0);
  });

  it('is not asked for when the build fits, is busy or is refused', async () => {
    for (const main of [solved(), { ok: false, phase: 'busy' }, { ok: false, phase: 'timeout' }, { ok: false, phase: 'input', diagnostics: [{ code: 'X' }] }]) {
      nothingFits({ main });
      await buildForWorkspace(workspace());
    }
    expect(closestCalls()).toHaveLength(0);
  });

  const nothingPlaced = reply((r) => {
    r.partial.placedSessions = [];
    r.partial.unplaced = [
      { courseId: 'g4-french', classGroupId: 'g4', count: 12 }, { courseId: 'g5-french', classGroupId: 'g5', count: 12 },
      { courseId: 'g4-math', classGroupId: 'g4', count: 5 }, { courseId: 'g5-math', classGroupId: 'g5', count: 5 },
    ];
  });
  it.each([
    ['off', { ok: false, phase: 'off' }],
    ['busy', { ok: false, phase: 'busy' }],
    ['timed out', { ok: false, phase: 'timeout' }],
    ['an error', { ok: false, phase: 'error', status: 500 }],
    ['an input refusal', { ok: false, phase: 'input', diagnostics: [{ code: 'INVALID_MODE', message: 'Solver mode must be "closest" when set.' }] }],
    ['its own failure', { ok: false, mode: 'closest', phase: 'search', diagnostics: [{ code: 'UNPLACEABLE_SESSION', message: 'x' }], partial: null, explanation: { core: [{ type: 'pin', courseId: 'g4-french', sessionIndex: 0 }], minimal: true }, meta: { timedOut: true } }],
    ['as a normal build, with no mode', reply((r) => { delete r.mode; })],
    ['with candidates instead', { ok: true, candidates: [{ candidateIndex: 0, sessions: frenchClosestWeek() }], meta: {} }],
    ['with no partial', reply((r) => { delete r.partial; })],
    ['with no list of lessons', reply((r) => { r.partial.placedSessions = null; })],
    ['with a lesson that has no teacher', reply((r) => { delete r.partial.placedSessions[0].teacherId; })],
    ['with a lesson on a day that is a word', reply((r) => { r.partial.placedSessions[0].day = 'Monday'; })],
    ['with a lesson index that is not whole', reply((r) => { r.partial.placedSessions[0].sessionIndex = 0.5; })],
    ['with something that is not a lesson', reply((r) => { r.partial.placedSessions.push('x'); })],
    ['with no list of what is left out', reply((r) => { r.partial.unplaced = {}; })],
    ['with a left-out count of 0', reply((r) => { r.partial.unplaced[0].count = 0; })],
    ['with a left-out count that is not whole', reply((r) => { r.partial.unplaced[0].count = 3.5; })],
    ['with a left-out item that is not an item', reply((r) => { r.partial.unplaced.push(null); })],
    ['with a left-out item with no ids', reply((r) => { delete r.partial.unplaced[0].courseId; })],
    ['with nothing placed', nothingPlaced],
  ])('is left out when the closest answer comes back %s, and the build still says why', async (_label, answer) => {
    nothingFits({ closest: answer });
    const out = await buildForWorkspace(french());
    expect(out).toMatchObject({ ok: false, reason: 'infeasible', runsLeft: 3 });
    expect(causesOf(out)).toEqual([CHEN_CAUSE]);
    expect(out).not.toHaveProperty('closest');
    expect(recorded()[0].explanation).not.toHaveProperty('closest');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('is left out when nothing was left out: a full week is not a closest one', async () => {
    const setup = birchSetup();
    nothingFits({ main: infeasible({ core: [], minimal: false }), closest: { ...frenchClosestReply(), partial: { placedSessions: birchWeek(), unplaced: [] } } });
    const out = await buildForWorkspace(workspace({ setup }));
    expect(out).toMatchObject({ reason: 'infeasible' });
    expect(out).not.toHaveProperty('closest');
    expect(logger.error).not.toHaveBeenCalled();
  });

  it('is left out, and the build goes on, when asking for it throws', async () => {
    nothingFits({ closest: async () => { throw new Error('socket hang up'); } });
    const thrown = await buildForWorkspace(french());
    expect(thrown).toMatchObject({ reason: 'infeasible' });
    expect(causesOf(thrown)).toEqual([CHEN_CAUSE]);
    expect(thrown).not.toHaveProperty('closest');
    const getter = frenchClosestReply();
    Object.defineProperty(getter.partial, 'placedSessions', { get() { throw new TypeError('unreadable'); } });
    nothingFits({ closest: getter });
    const unreadable = await buildForWorkspace(french());
    expect(unreadable).toMatchObject({ reason: 'infeasible' });
    expect(unreadable).not.toHaveProperty('closest');
    expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'closest', errName: 'TypeError' }), expect.any(String));
  });

  describe('the validator checks every lesson it places', () => {
    const mismatch = (codes) => expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ code: 'SOLVER_ORACLE_MISMATCH', mode: 'closest', workspaceId: WS_ID, codes: expect.arrayContaining(codes) }),
      expect.any(String),
    );

    it('drops a week that breaks a Must, and says so as an oracle mismatch', async () => {
      // Thursday: Ms. Chen is not in.
      const sessions = frenchClosestWeek().map((s) => (s.courseId === 'g4-french' && s.sessionIndex === 0 ? { ...s, day: 4 } : s));
      nothingFits({ closest: frenchClosestReply({ sessions }) });
      const out = await buildForWorkspace(french());
      expect(out).not.toHaveProperty('closest');
      expect(causesOf(out)).toEqual([CHEN_CAUSE]);
      mismatch(['EXCLUSION_BREACH']);
    });

    it('drops a week whose left-out lessons do not add up to what it placed', async () => {
      nothingFits({ closest: reply((r) => { r.partial.unplaced[0].count = 3; }) });
      expect(await buildForWorkspace(french())).not.toHaveProperty('closest');
      mismatch(['WRONG_SESSION_COUNT']);
    });

    it('drops a week where a locked lesson moved', async () => {
      // The closest week has Grade 5 French on Tuesday at 10:00, not this locked Grade 4 lesson.
      const pin = { courseId: 'g4-french', sessionIndex: 0, day: 2, startMin: at(10), teacherId: 'ms-chen', roomId: null };
      nothingFits();
      const out = await buildForWorkspace(french(), { pins: [pin] });
      expect(out).not.toHaveProperty('closest');
      mismatch(['PIN_MOVED']);
    });

    // Birch Lane with French and Spanish as a split lesson, 2 a week each, and one of each left out.
    const splitSetup = () => {
      const setup = birchSetup();
      setup.people.push({ id: 'ms-chen', name: 'Ms. Chen' }, { id: 'other-teacher', name: 'Other Teacher' });
      setup.activities.push(
        { id: 'g4-french', name: 'French', groupIds: ['g4'], peopleIds: ['ms-chen'], perWeek: 2, parallelGroup: 'languages' },
        { id: 'g4-spanish', name: 'Spanish', groupIds: ['g4'], peopleIds: ['other-teacher'], perWeek: 2, parallelGroup: 'languages' },
      );
      return setup;
    };
    const lang = (courseId, sessionIndex, day, startMin) => ({
      courseId, sessionIndex, courseName: courseId === 'g4-french' ? 'French' : 'Spanish', classGroupId: 'g4',
      teacherId: courseId === 'g4-french' ? 'ms-chen' : 'other-teacher', roomId: null, day, startMin, endMin: startMin + 40,
    });
    const splitAnswer = (langs) => ({
      ok: true,
      mode: 'closest',
      partial: {
        placedSessions: [...birchWeek(), ...langs],
        unplaced: [{ courseId: 'g4-french', classGroupId: 'g4', count: 1 }, { courseId: 'g4-spanish', classGroupId: 'g4', count: 1 }],
      },
      meta: { optimal: true, timedOut: false },
    });

    const buildSplit = async (langs) => {
      nothingFits({ main: infeasible({ core: [], minimal: false }), closest: splitAnswer(langs) });
      return buildForWorkspace(workspace({ setup: splitSetup() }));
    };

    it('shows a split lesson left out of both partners, with the pair that is placed side by side', async () => {
      const together = await buildSplit([lang('g4-french', 0, 1, at(10, 30)), lang('g4-spanish', 0, 1, at(10, 30))]);
      expect(together.closest).toMatchObject({ placedCount: 10, unplacedCount: 2 });
      expect(together.closest.unplaced.map((u) => u.text)).toEqual(['1 French lesson for Grade 4', '1 Spanish lesson for Grade 4']);
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('drops a week whose partners place different lessons, even side by side', async () => {
      // French's lesson 0 with Spanish's lesson 1: the solver pairs lesson k with lesson k only.
      expect(await buildSplit([lang('g4-french', 0, 1, at(10, 30)), lang('g4-spanish', 1, 1, at(10, 30))])).not.toHaveProperty('closest');
      mismatch(['PARALLEL_MISMATCH']);
    });

    it('drops a week where a split lesson runs without its partner', async () => {
      nothingFits({
        main: infeasible({ core: [], minimal: false }),
        closest: splitAnswer([lang('g4-french', 0, 1, at(10, 30)), lang('g4-spanish', 0, 2, at(10, 30))]),
      });
      expect(await buildForWorkspace(workspace({ setup: splitSetup() }))).not.toHaveProperty('closest');
      mismatch(['PARALLEL_MISMATCH']);
    });
  });

  describe('left-out lessons that are not in the setup', () => {
    it('drops those items and keeps the rest when the counts still add up', async () => {
      nothingFits({ closest: reply((r) => {
        r.partial.unplaced.push({ courseId: 'ghost', classGroupId: 'g4', count: 2 }, { courseId: 'g4-math', classGroupId: 'nowhere', count: 1 });
      }) });
      const out = await buildForWorkspace(french());
      expect(out.closest).toMatchObject({ unplaced: LEFT_OUT, unplacedCount: 9, placedCount: 25 });
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'closest', dropped: 2 }), expect.any(String));
      expect(logger.error).not.toHaveBeenCalled();
    });

    it('leaves it out when the dropped items leave the counts short', async () => {
      // Grade 4 French is not Grade 5's: the item doesn't map back, and 4 French lessons go unaccounted for.
      nothingFits({ closest: reply((r) => { r.partial.unplaced[0].classGroupId = 'g5'; }) });
      const out = await buildForWorkspace(french());
      expect(out).not.toHaveProperty('closest');
      expect(causesOf(out)).toEqual([CHEN_CAUSE]);
      expect(logger.warn).toHaveBeenCalledWith(expect.objectContaining({ mode: 'closest', dropped: 1 }), expect.any(String));
      expect(logger.error).not.toHaveBeenCalled();
    });
  });

  describe('time', () => {
    let now;
    beforeEach(() => {
      now = 5000000;
      jest.spyOn(Date, 'now').mockImplementation(() => now);
    });
    // The build's own solve answers `ms` after the build began (with no explanation for `null`).
    const mainTakes = (ms, explanation = { core: CHEN_CORE, minimal: true }) => () => {
      now += ms;
      return infeasible(explanation === null ? undefined : explanation);
    };

    it('runs alongside the fix checks, not after them', async () => {
      const events = [];
      nothingFits({ closest: async () => {
        events.push('closest asked');
        await wait();
        events.push('closest answered');
        return frenchClosestReply();
      } });
      verifyFixes.mockImplementation(async (_setup, fixes) => {
        events.push('fixes started');
        await wait();
        events.push('fixes done');
        return fixes.slice(0, 1);
      });
      const out = await buildForWorkspace(french());
      expect(events.indexOf('closest asked')).toBeLessThan(events.indexOf('fixes done'));
      expect(events.indexOf('fixes started')).toBeLessThan(events.indexOf('closest answered'));
      expect(out.closest).toMatchObject({ unplacedCount: 9 });
      expect(out.explanation.fixes).toHaveLength(1);
    });

    it('runs alongside the question why, when the build did not say', async () => {
      const events = [];
      nothingFits({
        main: infeasible(undefined),
        closest: async () => {
          events.push('closest asked');
          await wait();
          events.push('closest answered');
          return frenchClosestReply();
        },
      });
      solverClient.explain.mockImplementation(async () => {
        events.push('explain asked');
        await wait();
        events.push('explain answered');
        return { core: CHEN_CORE, minimal: true };
      });
      const out = await buildForWorkspace(french());
      expect(events.indexOf('closest asked')).toBeLessThan(events.indexOf('explain answered'));
      expect(events.indexOf('explain asked')).toBeLessThan(events.indexOf('closest answered'));
      expect(causesOf(out)).toEqual([CHEN_CAUSE]);
      expect(out.closest).toMatchObject({ unplacedCount: 9 });
    });

    it('gets its whole budget while there is time, and a shorter one near the deadline', async () => {
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - CLOSEST_BUDGET_MS) });
      await buildForWorkspace(french());
      expect(closestCalls()[0][0].config.timeBudgetMs).toBe(CLOSEST_BUDGET_MS);
      solverClient.solve.mockClear();
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - CLOSEST_MIN_BUDGET_MS - 1000) });
      const out = await buildForWorkspace(french());
      expect(closestCalls()[0][0].config.timeBudgetMs).toBe(CLOSEST_MIN_BUDGET_MS + 1000);
      expect(out.closest).toMatchObject({ unplacedCount: 9 });
    });

    it('is skipped when its answer could not come back before the deadline', async () => {
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - CLOSEST_MIN_BUDGET_MS + 1) });
      const out = await buildForWorkspace(french());
      expect(closestCalls()).toHaveLength(0);
      expect(out).toMatchObject({ reason: 'infeasible' });
      expect(causesOf(out)).toEqual([CHEN_CAUSE]);
      expect(out).not.toHaveProperty('closest');
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ event: 'timetable_closest', outcome: 'deadline' }), expect.any(String));
    });

    it('starts no fix check that could not finish by the deadline', async () => {
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - FIX_CHECK_BUDGET_MS + 1) });
      await buildForWorkspace(french());
      const [, , { solve, pins, logFields }] = verifyFixes.mock.calls[0];
      expect(pins).toEqual([]);
      // A busy solver's dropped checks are said with the workspace (fixes.js).
      expect(logFields).toEqual({ workspaceId: WS_ID });
      const check = { config: { timeBudgetMs: FIX_CHECK_BUDGET_MS, candidateCount: 1 } };
      solverClient.solve.mockClear();
      expect(await solve(check, { publicTool: true })).toMatchObject({ ok: false });
      expect(solverClient.solve).not.toHaveBeenCalled();
      // With the time to finish, a check goes to the public solver as it is.
      now -= 10000;
      solverClient.solve.mockResolvedValue({ ok: true, candidates: [] });
      expect(await solve(check, { publicTool: true })).toEqual({ ok: true, candidates: [] });
      expect(solverClient.solve).toHaveBeenCalledWith(check, { publicTool: true });
    });

    it('says once per build how many fix checks the deadline stopped, not once per check', async () => {
      const check = { config: { timeBudgetMs: FIX_CHECK_BUDGET_MS, candidateCount: 1 } };
      verifyFixes.mockImplementation(async (_setup, fixes, { solve }) => {
        for (let i = 0; i < 4; i += 1) await solve(check, { publicTool: true });
        return fixes.slice(0, 1);
      });
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - FIX_CHECK_BUDGET_MS + 1) });
      await buildForWorkspace(french());
      const said = info.mock.calls.filter(([fields]) => fields && fields.reason === 'deadline');
      expect(said).toEqual([[{ workspaceId: WS_ID, reason: 'deadline', fixChecksSkipped: 4 }, expect.any(String)]]);
    });

    it('says nothing of fix checks when every one had the time', async () => {
      verifyFixes.mockImplementation(async (_setup, fixes, { solve }) => {
        await solve({ config: { timeBudgetMs: FIX_CHECK_BUDGET_MS, candidateCount: 1 } }, { publicTool: true });
        return fixes.slice(0, 1);
      });
      nothingFits({ main: mainTakes(1000) });
      await buildForWorkspace(french());
      expect(info.mock.calls.filter(([fields]) => fields && 'fixChecksSkipped' in fields)).toEqual([]);
    });

    it('does not ask why when the answer could not come back before the deadline', async () => {
      nothingFits({ main: mainTakes(BUILD_DEADLINE_MS - SOLVER_GRACE_MS - EXPLAIN_BUDGET_MS + 1, null) });
      const out = await buildForWorkspace(french());
      expect(solverClient.explain).not.toHaveBeenCalled();
      expect(out).toMatchObject({
        reason: 'infeasible',
        explanation: { causes: [], fixes: [] },
        message: "These lessons don't fit in the week as set up. Try fewer lessons or more open time.",
      });
      expect(info).toHaveBeenCalledWith(expect.objectContaining({ workspaceId: WS_ID, reason: 'deadline' }), expect.any(String));
    });
  });

  describe('why nothing fits comes from the build, never from the closest answer', () => {
    it('words the build\'s own core and checks fixes for it, whatever the closest answer says', async () => {
      const decoy = { ...frenchClosestReply(), explanation: { core: [{ type: 'pin', courseId: 'g4-math', sessionIndex: 0 }], minimal: true }, diagnostics: [{ code: 'PIN_CONFLICT', message: 'x' }] };
      nothingFits({ closest: decoy });
      const shown = await buildForWorkspace(french());
      nothingFits({ closest: { ok: false, mode: 'closest', phase: 'search', diagnostics: [{ code: 'PIN_CONFLICT', message: 'x' }], explanation: decoy.explanation, meta: {} } });
      const failed = await buildForWorkspace(french());
      expect(shown.closest).toBeDefined();
      expect(shown.explanation).toEqual(failed.explanation);
      expect(causesOf(shown)).toEqual([CHEN_CAUSE]);
      expect(solverClient.explain).not.toHaveBeenCalled();
      for (const [, proposed] of verifyFixes.mock.calls) expect(proposed.map((f) => f.id)).toContain('widen:ms-chen:thu+fri');
    });

    it('asks the explainer, not the closest answer, when the build did not say', async () => {
      nothingFits({ main: infeasible(undefined), closest: { ...frenchClosestReply(), explanation: { core: [{ type: 'pin', courseId: 'g4-math', sessionIndex: 0 }] } } });
      solverClient.explain.mockResolvedValue({ core: CHEN_CORE, minimal: true });
      const out = await buildForWorkspace(french());
      expect(solverClient.explain).toHaveBeenCalledTimes(1);
      expect(solverClient.explain.mock.calls[0][0]).not.toHaveProperty('mode');
      expect(causesOf(out)).toEqual([CHEN_CAUSE]);
    });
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
