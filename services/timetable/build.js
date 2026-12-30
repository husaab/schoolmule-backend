// Building a free workspace's timetable: one of its 3 free ones.
//
//   buildForWorkspace(ws, { pins, baseScheduleId, instruction }) -> BuildResult
//     { ok: true, run: { id, options: [{ index, scheduleId, title, meta, sessions, metrics }] }, runsLeft }
//     { ok: false, reason: 'infeasible', explanation: { causes, fixes }, message?, closest?, runsLeft }
//     { ok: false, reason: 'busy' | 'timeout' | 'limit' | 'error', message, runsLeft }
//   plus `setup` when an instruction changed the setup first.
//
// Order: no free timetables left -> limit, before anything else runs; the
// public solver switched off -> error, before the model is asked. An
// instruction is worked into the setup by `revise` (the model) and saved.
// The setup is checked, compiled (3 options, PUBLIC_BUDGET_MS) with the pins,
// and sent to the public solver only. Every option must pass the validator.
// Only a build with at least one option counts: the count goes up in the
// same transaction that saves the run and one timetable per option, and only
// while runs_used < FREE_RUNS, so two builds racing for the last free one
// count once and the other is told `limit`. Everything else is free.
// When nothing fits, the solver's core is worded (causes.js) and fixes are
// proposed and each checked by building it (fixes.js). Causes and fixes come
// only from that path.
//
// The closest timetable (closest.js) is asked for at the same time, from the
// public solver with its own CLOSEST_BUDGET_MS: the week with the most lessons
// placed and every Must kept, to look at only. It goes out as `closest` and is
// never saved, never counted and never a run option; the run row notes only
// its counts. Its every lesson passes the validator, with exactly the lessons
// it leaves out allowed short. Anything wrong with it (off, busy, timeout, a
// bad answer, a throw, the validator) leaves it out and the build goes on. It
// isn't asked for when the build ran out of time with no explanation (that
// reply is timeout).
//
// Time: the build's reply is due BUILD_DEADLINE_MS after it began. The
// build's own solve gets PUBLIC_BUDGET_MS, cut to what is left of the
// deadline (grace included) when a change in words took a while first; under
// MIN_BUILD_BUDGET_MS the build says it took too long and counts nothing
// (the change is saved). After the build's own solve, no solver call
// (explain, a fix check, the closest week) starts unless its budget plus the
// client's grace ends by then; the closest week's budget is cut to fit, down
// to CLOSEST_MIN_BUDGET_MS.
//
// A setup the solver says is too big to model (MODEL_TOO_LARGE) is refused
// in plain words, and counts nothing.
//
// baseScheduleId is not sent to the solver: with base sessions an
// impossible pin comes back as "nothing new" with no explanation. The pins
// alone keep the moved lessons.
//
// Every build is a timetable_runs row, one that throws too (status error).
// The setup is kept with it only once the solver was asked, and never for a
// limit. runsLeft in a reply that didn't count is read again at the end, so a
// build that ran alongside another one says what is really left. Each fix is
// checked with this build's pins. Logs carry only the workspace id, status,
// time and whether it counted (the closest week: what became of it, and codes):
// never the setup or a name.

const logger = require('../../logger');
const { compileSetup } = require('./compile');
const { validateSetup } = require('./setupSchema');
const { expandPairings } = require('./roundRobin');
const { wordsFor } = require('./templates');
const { naming } = require('./naming');
const { usableCore, describeCore, nothingWorded } = require('./causes');
const { proposeFixes, verifyFixes } = require('./fixes');
const { readClosest } = require('./closest');
const { nameOptions, preferencesFor } = require('./options');
const solverClient = require('./solverClient');
const runs = require('./runs');
const workspaces = require('./workspaces');
const { revise } = require('./ai/revise');
const { validateAndNormalize, SolverInputError } = require('../scheduleSolver/normalize');
const { screenCandidates } = require('../scheduleSolver/validator');
const { consume } = require('./limits');
const { notifyOwner } = require('./notifyOwner');
const {
  FREE_RUNS, PUBLIC_BUDGET_MS, EXPLAIN_BUDGET_MS, FIX_CHECK_BUDGET_MS, MAX_SESSIONS_PER_WEEK,
  CLOSEST_BUDGET_MS, CLOSEST_MIN_BUDGET_MS, SOLVER_GRACE_MS, BUILD_DEADLINE_MS, MIN_BUILD_BUDGET_MS,
} = require('../../config/timetableLimits');

const MESSAGES = {
  limit: "You've used your 3 free timetables.",
  busy: 'The timetable builder is busy. Try again in a minute.',
  timeout: 'That took too long. Try again in a minute.',
  off: "The timetable builder isn't switched on yet.",
  ours: 'Something went wrong on our side. Try again in a minute.',
  pins: "A lesson you moved can't stay where it is. Undo that move, or build again without locking it.",
  notBuildable: "This setup can't be built yet. Check the cards and try again.",
  noSetup: 'Describe your week first, then make your timetable.',
  badPins: "Those locked lessons can't be read. Reload the page and try again.",
  tooBig: 'This timetable is too big for the free builder. Try fewer lessons, shorter days, or a larger time step.',
};

const isPinCode = (code) => /PIN/.test(code || '');
const MAX_ID = 200;

class BuildError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'BuildError';
    this.status = status;
  }
}

const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;
const isMinute = (v) => Number.isInteger(v) && v >= 0 && v <= 1440;

/** The pins the web sends ("Lock what I moved"), each with a pin's fields only. */
function cleanPins(raw) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || raw.length > MAX_SESSIONS_PER_WEEK) throw new BuildError(MESSAGES.badPins);
  return raw.map((p) => {
    const ok = p && typeof p === 'object' && isId(p.courseId) && Number.isInteger(p.sessionIndex) && p.sessionIndex >= 0 &&
      Number.isInteger(p.day) && p.day >= 1 && p.day <= 7 && isMinute(p.startMin) && isId(p.teacherId) &&
      (p.roomId == null || isId(p.roomId));
    if (!ok) throw new BuildError(MESSAGES.badPins);
    return { courseId: p.courseId, sessionIndex: p.sessionIndex, day: p.day, startMin: p.startMin, teacherId: p.teacherId, roomId: p.roomId == null ? null : p.roomId };
  });
}

/** What the setup still needs before it can be built, in words; null when it's ready. */
function notReady(setup) {
  if (!setup || typeof setup !== 'object') return MESSAGES.noSetup;
  const valid = validateSetup(setup);
  if (!valid.ok) return valid.errors[0].message;
  const w = wordsFor(setup.template);
  if (!setup.days.some((d) => d.ranges.length > 0)) return `Add the hours of at least one ${w.one.days}.`;
  if (!setup.groups.length) return `Add at least one ${w.one.groups}.`;
  if (!setup.activities.length && !expandPairings(setup).length) return `Add at least one ${w.lesson.one}.`;
  return null;
}

const runsLeftOf = (used) => Math.max(0, FREE_RUNS - (Number(used) || 0));

// A timetable_runs row that didn't count. A failure here is logged, never thrown.
async function recordQuietly(workspaceId, run) {
  try {
    await runs.recordRun(workspaceId, run);
  } catch (err) {
    logger.warn({ err, workspaceId, status: run.status }, 'Saving a timetable build that did not count failed');
  }
}

// The free timetables left as the database has them now (another build may
// have counted meanwhile); `fallback` when it can't be read.
async function runsLeftNow(workspaceId, fallback) {
  try {
    const used = await runs.runsUsed(workspaceId);
    return used === null || used === undefined ? fallback : runsLeftOf(used);
  } catch {
    return fallback;
  }
}

// What became of the closest week, said once per build. A refusal of the
// solver's or ours is a warning; being busy, out of time or simply not found isn't.
const CLOSEST_WARN = new Set(['error', 'input', 'internal', 'malformed', 'unmapped', 'oracle', 'threw']);

/**
 * The closest week for an infeasible build, or null. Never throws, so it can
 * run alongside explain and the fix checks; `deadline` is when the build's
 * reply is due (Date.now() terms).
 */
async function closestWeek(ws, { input, idMap, n, deadline }) {
  const started = Date.now();
  const said = (outcome) => {
    const level = CLOSEST_WARN.has(outcome) ? 'warn' : 'info';
    logger[level]({ event: 'timetable_closest', workspaceId: ws.id, outcome, elapsedMs: Date.now() - started }, 'Timetable closest');
  };
  try {
    const budgetMs = Math.min(CLOSEST_BUDGET_MS, Math.floor(deadline - Date.now() - SOLVER_GRACE_MS));
    if (budgetMs < CLOSEST_MIN_BUDGET_MS) {
      said('deadline');
      return null;
    }
    const answer = await solverClient.solve({ ...input, mode: 'closest', config: { ...input.config, timeBudgetMs: budgetMs } }, { publicTool: true });
    const read = readClosest(answer, { input, idMap, n });
    if (read.dropped) {
      logger.warn({ workspaceId: ws.id, mode: 'closest', dropped: read.dropped }, 'Left-out lessons the setup does not have were dropped from the closest timetable');
    }
    if (read.outcome === 'oracle') {
      logger.error({ code: 'SOLVER_ORACLE_MISMATCH', mode: 'closest', workspaceId: ws.id, codes: read.codes }, 'The closest timetable failed the validator and was left out');
    }
    said(read.ok ? 'shown' : read.outcome);
    return read.ok ? read.closest : null;
  } catch (err) {
    logger.warn({ workspaceId: ws.id, mode: 'closest', errName: err && err.name }, 'The closest timetable could not be made');
    said('threw');
    return null;
  }
}

async function buildForWorkspace(ws, options = {}) {
  const state = { started: Date.now(), setup: ws.setup, changed: null, asked: false, recorded: false };
  try {
    return await attempt(ws, options, state);
  } catch (err) {
    // Every build is a run, a failed one too; the original error goes on as it is.
    if (!state.recorded) {
      const elapsedMs = Date.now() - state.started;
      await recordQuietly(ws.id, { status: 'error', setup: null, explanation: null, elapsedMs });
      logger.info({ event: 'timetable_build', workspaceId: ws.id, status: 'error', elapsedMs, counted: false }, 'Timetable build');
    }
    throw err;
  }
}

async function attempt(ws, { pins, instruction }, state) {
  const left = runsLeftOf(ws.runs_used);

  // The setup is kept with a run only once the solver was asked: a refusal
  // before that (limit, off, not ready) has nothing worth keeping.
  const done = async (status, body, { explanation = null, counted = false } = {}) => {
    state.recorded = true;
    const elapsedMs = Date.now() - state.started;
    let reply = body;
    if (!counted) {
      const setup = state.asked && status !== 'limit' ? state.setup : null;
      await recordQuietly(ws.id, { status, setup, explanation, elapsedMs });
      if (status !== 'limit') reply = { ...body, runsLeft: await runsLeftNow(ws.id, body.runsLeft) };
    }
    logger.info({ event: 'timetable_build', workspaceId: ws.id, status, elapsedMs, counted }, 'Timetable build');
    return state.changed ? { ...reply, setup: state.changed } : reply;
  };
  const refuse = (reason, message, runsLeft = left) => done(reason, { ok: false, reason, message, runsLeft });

  if (left <= 0) return refuse('limit', MESSAGES.limit, 0);
  const pinList = cleanPins(pins);
  // Before the model is asked or anything is saved.
  if (!solverClient.isOn()) return refuse('error', MESSAGES.off);

  // A change in words: worked out, saved, then built. A refusal there
  // (ReaderError) goes back to the caller as it is.
  if (typeof instruction === 'string' && instruction.trim()) {
    if (!state.setup) return refuse('error', MESSAGES.noSetup);
    const out = await revise({ setup: state.setup, instruction, ctx: { onUsage: (usage) => logger.info({ event: 'timetable_ai', route: 'build', ...usage }, 'Timetable reader model call') } });
    state.setup = out.setup;
    await workspaces.saveSetup(ws.id, state.setup);
    state.changed = state.setup;
  }
  const { setup } = state;

  const missing = notReady(setup);
  if (missing) return refuse('error', missing);

  // The build's own solve answers, or gives up, by the deadline: a change in
  // words may have used some of it already.
  const budgetMs = Math.min(PUBLIC_BUDGET_MS, Math.floor(state.started + BUILD_DEADLINE_MS - Date.now() - SOLVER_GRACE_MS));
  if (budgetMs < MIN_BUILD_BUDGET_MS) {
    logger.info({ workspaceId: ws.id, reason: 'deadline', budgetMs }, 'No time left to build after the change');
    return refuse('timeout', MESSAGES.timeout);
  }
  const { input, idMap } = compileSetup(setup, { budgetMs, candidateCount: 3 });
  // Without the pins first: a setup that can't be built, or a pin that can't stay.
  for (const [withPins, message] of [[[], MESSAGES.notBuildable], [pinList, MESSAGES.pins]]) {
    input.pins = withPins;
    try {
      validateAndNormalize(input);
    } catch (err) {
      if (!(err instanceof SolverInputError)) throw err;
      logger.info({ workspaceId: ws.id, code: err.code }, 'A timetable setup did not compile into a solver input');
      return refuse('error', message);
    }
  }

  state.asked = true;
  const envelope = await solverClient.solve(input, { publicTool: true });
  if (envelope.phase === 'off') return refuse('error', MESSAGES.off);
  if (envelope.phase === 'busy') return refuse('busy', MESSAGES.busy);
  if (envelope.phase === 'timeout') return refuse('timeout', MESSAGES.timeout);

  if (envelope.ok === true) {
    const { kept, dropped } = screenCandidates(input, Array.isArray(envelope.candidates) ? envelope.candidates : []);
    if (dropped.length) {
      logger.error({ code: 'SOLVER_ORACLE_MISMATCH', workspaceId: ws.id, codes: [...new Set(dropped.flatMap((d) => d.codes))].sort(), kept: kept.length }, 'Timetable options failed the validator and were dropped');
    }
    if (!kept.length) return refuse('error', MESSAGES.ours);
    return succeed(ws, { setup, input, idMap, kept, started: state.started, done });
  }

  const codes = (Array.isArray(envelope.diagnostics) ? envelope.diagnostics : []).map((d) => d && d.code).filter(Boolean);
  if (envelope.phase === 'input') {
    logger.warn({ workspaceId: ws.id, codes }, 'The timetable solver refused its input');
    if (codes.includes('MODEL_TOO_LARGE')) return refuse('error', MESSAGES.tooBig);
    return refuse('error', codes.some(isPinCode) ? MESSAGES.pins : MESSAGES.notBuildable);
  }
  if (envelope.phase !== 'search' && envelope.phase !== 'preSolve') return refuse('error', MESSAGES.ours);

  // Nothing fits (or nothing was found in time).
  let explanation = envelope.explanation;
  const timedOut = Boolean(envelope.meta && envelope.meta.timedOut);
  if (!explanation && timedOut) return refuse('timeout', MESSAGES.timeout);
  const deadline = state.started + BUILD_DEADLINE_MS;
  // A solver call with this budget answers, or gives up, by the deadline.
  const inTime = (budgetMs) => Date.now() + budgetMs + SOLVER_GRACE_MS <= deadline;
  const n = naming({ input, idMap, setup });
  // Asked for now, so it runs alongside explain and the fix checks.
  const closestAsked = closestWeek(ws, { input, idMap, n, deadline });
  if (!explanation) {
    if (inTime(EXPLAIN_BUDGET_MS)) {
      explanation = await solverClient.explain({ ...input, config: { ...input.config, timeBudgetMs: EXPLAIN_BUDGET_MS } }, { publicTool: true });
    } else {
      logger.info({ workspaceId: ws.id, reason: 'deadline' }, 'No time left to ask the solver why nothing fits');
    }
  }
  const core = usableCore(explanation);
  const causes = core ? describeCore(core, { input, n }) : [];
  // Each fix is built with the same locked lessons as this build, and only
  // when its check can finish by the deadline (said once, with how many weren't).
  let fixChecksSkipped = 0;
  const solveInTime = (check, opts) => {
    if (inTime(Number(check && check.config && check.config.timeBudgetMs) || FIX_CHECK_BUDGET_MS)) return solverClient.solve(check, opts);
    fixChecksSkipped += 1;
    return Promise.resolve({ ok: false, phase: 'deadline' });
  };
  const fixes = core
    ? await verifyFixes(setup, proposeFixes(setup, core, idMap), { pins: pinList, solve: solveInTime, logFields: { workspaceId: ws.id } })
    : [];
  if (fixChecksSkipped) {
    logger.info({ workspaceId: ws.id, reason: 'deadline', fixChecksSkipped }, 'Some fixes were not checked: no time left');
  }
  const closest = await closestAsked;
  const body = {
    ok: false,
    reason: 'infeasible',
    explanation: { causes, fixes },
    ...(causes.length ? {} : { message: nothingWorded(n) }),
    ...(closest ? { closest } : {}),
    runsLeft: left,
  };
  // The run row notes the closest week's counts, never its lessons.
  const noted = closest ? { closest: { placedCount: closest.placedCount, unplacedCount: closest.unplacedCount, best: closest.best } } : {};
  return done('infeasible', body, { explanation: { causes, fixes, core: core || [], ...noted } });
}

async function succeed(ws, { setup, input, idMap, kept, started, done }) {
  const named = nameOptions(kept, idMap, { input, setup });
  const options = kept.map((c, i) => ({
    index: i,
    title: named[i].title,
    meta: named[i].meta,
    sessions: c.sessions,
    metrics: { ...(c.metrics || {}), preferences: preferencesFor(input, idMap, setup, c.sessions) },
  }));
  const saved = await runs.saveCountedRun(ws.id, { setup, options, elapsedMs: Date.now() - started });
  if (!saved) return done('limit', { ok: false, reason: 'limit', message: MESSAGES.limit, runsLeft: 0 });
  const body = {
    ok: true,
    run: { id: saved.runId, options: options.map((o, i) => ({ ...o, scheduleId: saved.scheduleIds[i] })) },
    runsLeft: runsLeftOf(saved.runsUsed),
  };
  return done('ok', body, { counted: true });
}

/**
 * The owner hears once a day that the public daily build cap refused a
 * build (the timetableLimit onRefused hook). Never throws.
 */
async function alertDailyCap(refused) {
  try {
    const global = (refused || []).find((e) => e.scope === 'global');
    if (!global) return false;
    const once = await consume('alert:daily_cap', { limit: 1, windowSeconds: 86400 });
    if (!once.ok) return false;
    return notifyOwner('daily_cap_reached', { limit: global.limit });
  } catch (err) {
    logger.warn({ err }, 'The daily cap alert failed');
    return false;
  }
}

module.exports = { buildForWorkspace, alertDailyCap, cleanPins, notReady, BuildError, MESSAGES };
