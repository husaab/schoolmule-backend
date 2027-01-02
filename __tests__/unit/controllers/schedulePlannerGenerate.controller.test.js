// POST /generate result handling: every CP-SAT candidate goes through the
// validator, and a busy CP-SAT service gives a plain 503.

jest.mock('../../../services/scheduleSolver/run', () => ({
  ...jest.requireActual('../../../services/scheduleSolver/run'),
  runSolverInWorker: jest.fn(),
}));

const { runSolverInWorker } = require('../../../services/scheduleSolver/run');
const { mockQueryResponse } = require('../../helpers/mockDb');
const logger = require('../../../logger');
const { generateSchedule } = require('../../../controllers/schedulePlanner.controller');
const solverClient = require('../../../services/timetable/solverClient');
const { generateSchedules } = require('../../../services/scheduleSolver');
const { validateSetup } = require('../../../services/timetable/setupSchema');
const { applyPatch } = require('../../../services/timetable/patch');
const { APP_FIX_DEADLINE_MS, FIX_CHECK_BUDGET_MS, SOLVER_GRACE_MS } = require('../../../config/timetableLimits');

// The planner reads assembleSolverInput makes, in order: settings,
// teachers, rooms, class groups, courses, day templates, fixed blocks,
// period rules and Must and Prefer rules (left unqueued here: none). One
// teacher teaches Math twice on Monday 08:00-10:00.
function queuePlannerConfig({ settings = [] } = {}) {
  mockQueryResponse(settings);
  mockQueryResponse([
    {
      planner_teacher_id: 't-1',
      display_name: 'Test Teacher',
      is_full_time: true,
      max_weekly_minutes: null,
      daily_spare_minutes: null,
      max_days_per_week: null,
      max_spares_per_day: null,
      avoid_adjacent_spares: false,
      allowed_days: [1, 2, 3, 4, 5],
      excluded_windows: [],
    },
  ]);
  mockQueryResponse([]);
  mockQueryResponse([{ class_group_id: 'g-1', name: 'Grade 1' }]);
  mockQueryResponse([
    {
      course_id: 'c-1',
      class_group_id: 'g-1',
      name: 'Math',
      sessions_per_week: 2,
      duration_minutes: 40,
      assigned_teacher_id: 't-1',
      candidate_teacher_ids: [],
      required_room_id: null,
      max_per_day: 2,
      max_repeat_days: null,
    },
  ]);
  mockQueryResponse([{ day_of_week: 1, fillable_ranges: [{ startMin: 480, endMin: 600 }] }]);
  mockQueryResponse([]);
  mockQueryResponse([]);
}

const session = (sessionIndex, startMin) => ({
  courseId: 'c-1',
  sessionIndex,
  classGroupId: 'g-1',
  courseName: 'Math',
  day: 1,
  startMin,
  endMin: startMin + 40,
  teacherId: 't-1',
  roomId: null,
  pinned: false,
});
const good = { candidateIndex: 0, sessions: [session(0, 480), session(1, 520)], metrics: {} };
const overlapping = { candidateIndex: 1, sessions: [session(0, 480), session(1, 500)], metrics: {} };
const meta = { requested: 2, returned: 2, elapsedMs: 5, timedOut: false, seed: 1, nodes: 1, warnings: [] };
// What an option looks like once named: a title, and its preferences counted.
const named = (candidate, title = 'Option 1') => ({
  ...candidate, title, metrics: { ...candidate.metrics, preferences: { kept: 0, total: 0, missed: [] } },
});

function fakeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.set = jest.fn(() => res);
  return res;
}

async function generate(config) {
  queuePlannerConfig(config);
  const req = { body: {}, user: { school: 'MAPLEGROVE' }, schoolYear: { schoolYearId: 'year-1' } };
  const res = fakeRes();
  await generateSchedule(req, res);
  const status = res.status.mock.calls.length ? res.status.mock.calls[0][0] : 200;
  return { status, body: res.json.mock.calls[0][0], res };
}

describe('generateSchedule: the CP-SAT answer is checked', () => {
  let errorSpy;
  beforeEach(() => {
    errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => {});
  });
  afterEach(() => errorSpy.mockRestore());

  it('drops a candidate with violations and logs SOLVER_ORACLE_MISMATCH with its codes', async () => {
    runSolverInWorker.mockResolvedValue({ ok: true, engine: 'cpsat', candidates: [good, overlapping], meta });
    const { status, body } = await generate();

    expect(status).toBe(200);
    expect(body.data.candidates).toEqual([named(good)]);
    expect(body.data.meta.returned).toBe(1);
    expect(errorSpy).toHaveBeenCalledTimes(1);
    const [fields] = errorSpy.mock.calls[0];
    expect(fields.code).toBe('SOLVER_ORACLE_MISMATCH');
    expect(fields.codes).toEqual(['CLASS_OVERLAP', 'TEACHER_OVERLAP']);
  });

  it('returns 422 with SOLVER_ORACLE_MISMATCH when no candidate is left', async () => {
    runSolverInWorker.mockResolvedValue({ ok: true, engine: 'cpsat', candidates: [overlapping], meta });
    const { status, body } = await generate();

    expect(status).toBe(422);
    expect(body.status).toBe('failed');
    expect(body.data.diagnostics[0].code).toBe('SOLVER_ORACLE_MISMATCH');
    expect(body.data.diagnostics[0].details.codes).toEqual(['CLASS_OVERLAP', 'TEACHER_OVERLAP']);
  });

  it('passes clean CP-SAT candidates through without logging', async () => {
    runSolverInWorker.mockResolvedValue({ ok: true, engine: 'cpsat', candidates: [good], meta: { ...meta, returned: 1 } });
    const { status, body } = await generate();

    expect(status).toBe(200);
    expect(body.data.candidates).toEqual([named(good)]);
    expect(errorSpy).not.toHaveBeenCalled();
  });

  it('names the old scheduler\'s options too', async () => {
    runSolverInWorker.mockResolvedValue({ ok: true, candidates: [good], meta: { ...meta, returned: 1 } });
    const { status, body } = await generate();
    expect(status).toBe(200);
    expect(body.data.candidates).toEqual([named(good)]);
  });

  it('answers 422 NEEDS_CPSAT when the old scheduler refuses what only the new one builds', async () => {
    runSolverInWorker.mockResolvedValue({
      ok: false, phase: 'input', partial: null, meta: null,
      diagnostics: [{ code: 'NEEDS_CPSAT', message: 'only the new scheduler can build it' }],
    });
    const { status, body } = await generate();
    expect(status).toBe(422);
    expect(body).toEqual({ status: 'failed', code: 'NEEDS_CPSAT', message: "This timetable needs the new scheduler. It isn't switched on yet." });
  });

  it('answers 400 in plain words when the week is too big for the scheduler to build', async () => {
    runSolverInWorker.mockResolvedValue({
      ok: false, phase: 'input', partial: null, meta: null, engine: 'cpsat',
      diagnostics: [{ code: 'MODEL_TOO_LARGE', message: 'The model would have 9000000 variables.' }],
    });
    const { status, body } = await generate();
    expect(status).toBe(400);
    expect(body).toEqual({
      status: 'failed',
      code: 'MODEL_TOO_LARGE',
      message: 'This timetable is too big to build at once. Try fewer lessons or shorter days, or set Start times snap to a larger number of minutes.',
    });
  });

  it('returns 503 with a plain message when the scheduler is busy', async () => {
    runSolverInWorker.mockResolvedValue({
      ok: false,
      phase: 'busy',
      diagnostics: [{ code: 'SOLVER_BUSY', message: 'The scheduler is busy. Try again in a minute.' }],
      partial: null,
      meta: null,
    });
    const { status, body, res } = await generate();

    expect(status).toBe(503);
    expect(body).toEqual({ status: 'failed', message: 'The scheduler is busy. Try again in a minute.' });
    expect(res.set).toHaveBeenCalledWith('Retry-After', '60');
  });

  it('returns 503 with a plain message when the new scheduler is unreachable', async () => {
    runSolverInWorker.mockResolvedValue({
      ok: false,
      phase: 'unavailable',
      diagnostics: [{ code: 'SOLVER_UNAVAILABLE', message: 'unreachable' }],
      partial: null,
      meta: null,
    });
    const { status, body } = await generate();

    expect(status).toBe(503);
    expect(body).toEqual({
      status: 'failed',
      message: "The new scheduler isn't reachable right now. Try again in a few minutes.",
    });
  });
});

describe('generateSchedule: why nothing fits', () => {
  const failed = (explanation) => ({
    ok: false, engine: 'cpsat', phase: 'search', partial: null, meta,
    diagnostics: [{ code: 'INFEASIBLE', message: 'No schedule exists for these constraints.' }],
    ...(explanation === undefined ? {} : { explanation }),
  });

  it('adds the causes in words and the planner as a setup; no fix is offered when none could be checked', async () => {
    // No SOLVER_URL here: no fix can be built, so none is offered.
    runSolverInWorker.mockResolvedValue(failed({ core: [{ type: 'teacher_days', teacherId: 't-1' }, { type: 'course_demand', courseId: 'c-1' }], minimal: true }));
    const { status, body } = await generate();
    expect(status).toBe(422);
    const { explanation } = body.data;
    expect(explanation.causes).toEqual([{ text: "Test Teacher isn't free when Math for Grade 1 can happen." }]);
    expect(explanation.fixes).toEqual([]);
    expect(validateSetup(explanation.base)).toEqual({ ok: true, errors: [] });
    expect(explanation.base).toMatchObject({
      people: [{ id: 't-1', name: 'Test Teacher' }],
      groups: [{ id: 'g-1', name: 'Grade 1' }],
      activities: [{ id: 'c-1', name: 'Math', groupIds: ['g-1'], peopleIds: ['t-1'], perWeek: 2, minutes: 40 }],
    });
    expect(body.data).toMatchObject({ phase: 'search', diagnostics: [{ code: 'INFEASIBLE' }], partial: null, meta });
  });

  it("still says why, with no fixes and no base, when the planner isn't a setup that checks", async () => {
    // A 2-minute default lesson: the planner holds it, a setup doesn't.
    runSolverInWorker.mockResolvedValue(failed({ core: [{ type: 'teacher_days', teacherId: 't-1' }, { type: 'course_demand', courseId: 'c-1' }], minimal: true }));
    const { status, body } = await generate({ settings: [{ default_duration_minutes: 2, snap_minutes: 5 }] });
    expect(status).toBe(422);
    expect(body.data.explanation).toEqual({ causes: [{ text: "Test Teacher isn't free when Math for Grade 1 can happen." }], fixes: [] });
  });

  it('offers the fixes the scheduler built, each checked on the planner as it is', async () => {
    // The in-app solver service (SOLVER_URL), played by the in-process scheduler.
    runSolverInWorker.mockResolvedValue(failed({ core: [{ type: 'teacher_days', teacherId: 't-1' }, { type: 'course_demand', courseId: 'c-1' }], minimal: true }));
    const asked = [];
    const solve = jest.spyOn(solverClient, 'solve').mockImplementation(async (input, options) => {
      asked.push(options);
      return generateSchedules(input);
    });
    try {
      const { status, body } = await generate();
      expect(status).toBe(422);
      const { fixes, base } = body.data.explanation;
      expect(fixes.length).toBeGreaterThan(0);
      for (const fix of fixes) {
        expect(fix).toEqual({ id: expect.any(String), title: expect.any(String), detail: expect.any(String), patch: expect.any(Array) });
        expect(validateSetup(applyPatch(base, fix.patch)).ok).toBe(true);
      }
      expect(asked.length).toBeGreaterThanOrEqual(fixes.length);
      expect(asked.every((o) => o.publicTool === false)).toBe(true);
    } finally {
      solve.mockRestore();
    }
  });

  it('starts no fix check that could not finish 45 s after the generate began', async () => {
    let now = 7000000;
    const clock = jest.spyOn(Date, 'now').mockImplementation(() => now);
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    const core = [{ type: 'teacher_days', teacherId: 't-1' }, { type: 'course_demand', courseId: 'c-1' }];
    // The generate's own solve answers just too late for a fix check to finish by the deadline.
    runSolverInWorker.mockImplementation(async () => {
      now += APP_FIX_DEADLINE_MS - SOLVER_GRACE_MS - FIX_CHECK_BUDGET_MS + 1;
      return failed({ core, minimal: true });
    });
    const solve = jest.spyOn(solverClient, 'solve').mockImplementation(async (input) => generateSchedules(input));
    try {
      const { status, body } = await generate();
      expect(status).toBe(422);
      expect(solve).not.toHaveBeenCalled();
      expect(body.data.explanation.causes).toEqual([{ text: "Test Teacher isn't free when Math for Grade 1 can happen." }]);
      expect(body.data.explanation.fixes).toEqual([]);
      const said = info.mock.calls.filter(([fields]) => fields && 'fixChecksSkipped' in fields);
      expect(said).toHaveLength(1);
      expect(said[0][0]).toMatchObject({ reason: 'deadline' });
    } finally {
      solve.mockRestore();
      info.mockRestore();
      clock.mockRestore();
    }
  });

  it('leaves explanation out for an explain error, an empty core, or no core', async () => {
    for (const explanation of [{ core: [], minimal: false, error: 'EXPLAIN_MODEL_INVALID' }, { core: [], minimal: true }, undefined, { core: [{ type: 'mystery' }] }]) {
      runSolverInWorker.mockResolvedValue(failed(explanation));
      const { status, body } = await generate();
      expect(status).toBe(422);
      expect(body.data).not.toHaveProperty('explanation');
    }
  });

  it('leaves explanation out for the old engine', async () => {
    runSolverInWorker.mockResolvedValue({ ...failed({ core: [{ type: 'teacher_days', teacherId: 't-1' }], minimal: true }), engine: undefined });
    const { body } = await generate();
    expect(body.data).not.toHaveProperty('explanation');
  });
});

describe('checkSwap (in-app)', () => {
  const { checkSwap } = require('../../../controllers/schedulePlanner.controller');
  // Monday and Tuesday 8:00 to 10:00. Test Teacher (Math) works Mondays only; Ms. Rivera (Art) both days.
  function queueTwoDays() {
    const teacher = (id, name, days) => ({
      planner_teacher_id: id, display_name: name, is_full_time: true, max_weekly_minutes: null, daily_spare_minutes: null,
      max_days_per_week: null, max_spares_per_day: null, avoid_adjacent_spares: false, allowed_days: days, excluded_windows: [],
    });
    const course = (id, name, perWeek, teacherId) => ({
      course_id: id, class_group_id: 'g-1', name, sessions_per_week: perWeek, duration_minutes: 40, assigned_teacher_id: teacherId,
      candidate_teacher_ids: [], required_room_id: null, max_per_day: perWeek, max_repeat_days: null,
    });
    mockQueryResponse([]);
    mockQueryResponse([teacher('t-1', 'Test Teacher', [1]), teacher('t-2', 'Ms. Rivera', [1, 2])]);
    mockQueryResponse([]);
    mockQueryResponse([{ class_group_id: 'g-1', name: 'Grade 1' }]);
    mockQueryResponse([course('c-1', 'Math', 2, 't-1'), course('c-2', 'Art', 1, 't-2')]);
    mockQueryResponse([1, 2].map((d) => ({ day_of_week: d, fillable_ranges: [{ startMin: 480, endMin: 600 }] })));
    mockQueryResponse([]);
    mockQueryResponse([]);
  }
  const lesson = (courseId, sessionIndex, day, startMin, teacherId, courseName) => ({
    courseId, sessionIndex, classGroupId: 'g-1', courseName, day, startMin, endMin: startMin + 40, teacherId, roomId: null, pinned: false,
  });
  const week = () => [lesson('c-1', 0, 1, 480, 't-1', 'Math'), lesson('c-1', 1, 1, 520, 't-1', 'Math'), lesson('c-2', 0, 2, 480, 't-2', 'Art')];
  const ask = async (body) => {
    queueTwoDays();
    const res = fakeRes();
    await checkSwap({ body, user: { school: 'MAPLEGROVE', userId: 'u-1' }, schoolYear: { schoolYearId: 'year-1' } }, res);
    return { status: res.status.mock.calls.length ? res.status.mock.calls[0][0] : 200, body: res.json.mock.calls[0][0] };
  };

  it("refuses Math on Tuesday, naming the teacher, with the week before", async () => {
    const after = week().map((s) => (s.courseId === 'c-1' && s.sessionIndex === 0 ? { ...s, day: 2 } : s.courseId === 'c-2' ? { ...s, day: 1 } : s));
    const { status, body } = await ask({ sessions: after, a: 'c-1:0', b: 'c-2:0' });
    expect(status).toBe(200);
    expect(body.status).toBe('success');
    expect(body.data.tone).toBe('error');
    expect(body.data.message).toBe("Can't move Math to Tuesday: Test Teacher doesn't teach on Tuesdays.");
    expect(body.data.sessions.find((s) => s.courseId === 'c-1' && s.sessionIndex === 0).day).toBe(1);
  });

  it('says ok for a clean swap', async () => {
    const after = week().map((s) => (s.courseId === 'c-1' ? { ...s, startMin: s.sessionIndex === 0 ? 520 : 480, endMin: s.sessionIndex === 0 ? 560 : 520 } : s));
    const { body } = await ask({ sessions: after, a: 'c-1:0', b: 'c-1:1' });
    expect(body.data).toMatchObject({ tone: 'ok', message: 'Swapped. Everything still fits.' });
  });

  it('answers 400 for lessons it cannot read', async () => {
    const { status, body } = await ask({ sessions: 'x', a: 'c-1:0', b: 'c-1:1' });
    expect(status).toBe(400);
    expect(body.status).toBe('failed');
  });
});
