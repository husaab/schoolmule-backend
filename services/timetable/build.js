// Building a free workspace's timetable: one of its 3 free ones.
//
//   buildForWorkspace(ws, { pins, baseScheduleId, instruction }) -> BuildResult
//     { ok: true, run: { id, options: [{ index, scheduleId, title, meta, sessions, metrics }] }, runsLeft }
//     { ok: false, reason: 'infeasible', explanation: { causes, fixes }, message?, runsLeft }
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
// proposed and each checked by building it (fixes.js).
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
// time and whether it counted: never the setup or a name.

const logger = require('../../logger');
const { compileSetup } = require('./compile');
const { validateSetup } = require('./setupSchema');
const { expandPairings } = require('./roundRobin');
const { wordsFor } = require('./templates');
const { naming } = require('./naming');
const { usableCore, describeCore, nothingWorded } = require('./causes');
const { proposeFixes, verifyFixes } = require('./fixes');
const { nameOptions, preferencesFor } = require('./options');
const solverClient = require('./solverClient');
const runs = require('./runs');
const workspaces = require('./workspaces');
const { revise } = require('./ai/revise');
const { validateAndNormalize, SolverInputError } = require('../scheduleSolver/normalize');
const { screenCandidates } = require('../scheduleSolver/validator');
const { consume } = require('./limits');
const { notifyOwner } = require('./notifyOwner');
const { FREE_RUNS, PUBLIC_BUDGET_MS, EXPLAIN_BUDGET_MS, MAX_SESSIONS_PER_WEEK } = require('../../config/timetableLimits');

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

  const { input, idMap } = compileSetup(setup, { budgetMs: PUBLIC_BUDGET_MS, candidateCount: 3 });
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
    return refuse('error', codes.some(isPinCode) ? MESSAGES.pins : MESSAGES.notBuildable);
  }
  if (envelope.phase !== 'search' && envelope.phase !== 'preSolve') return refuse('error', MESSAGES.ours);

  // Nothing fits (or nothing was found in time).
  let explanation = envelope.explanation;
  const timedOut = Boolean(envelope.meta && envelope.meta.timedOut);
  if (!explanation && timedOut) return refuse('timeout', MESSAGES.timeout);
  if (!explanation) {
    explanation = await solverClient.explain({ ...input, config: { ...input.config, timeBudgetMs: EXPLAIN_BUDGET_MS } }, { publicTool: true });
  }
  const core = usableCore(explanation);
  const n = naming({ input, idMap, setup });
  const causes = core ? describeCore(core, { input, n }) : [];
  // Each fix is built with the same locked lessons as this build.
  const fixes = core ? await verifyFixes(setup, proposeFixes(setup, core, idMap), { pins: pinList }) : [];
  const body = {
    ok: false,
    reason: 'infeasible',
    explanation: { causes, fixes },
    ...(causes.length ? {} : { message: nothingWorded(n) }),
    runsLeft: left,
  };
  return done('infeasible', body, { explanation: { causes, fixes, core: core || [] } });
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
