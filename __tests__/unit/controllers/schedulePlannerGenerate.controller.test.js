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

// The eight planner reads assembleSolverInput makes, in order: settings,
// teachers, rooms, class groups, courses, day templates, fixed blocks and
// period rules. One teacher teaches Math twice on Monday 08:00-10:00.
function queuePlannerConfig() {
  mockQueryResponse([]);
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

function fakeRes() {
  const res = {};
  res.status = jest.fn(() => res);
  res.json = jest.fn(() => res);
  res.set = jest.fn(() => res);
  return res;
}

async function generate() {
  queuePlannerConfig();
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
    expect(body.data.candidates).toEqual([good]);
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
    expect(body.data.candidates).toEqual([good]);
    expect(errorSpy).not.toHaveBeenCalled();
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
