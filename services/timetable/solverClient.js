// The CP-SAT solver service, for the free generator.
//
//   solve(input, { publicTool })    -> the solver's envelope, or { ok: false, phase }
//   explain(input, { publicTool })  -> { core, minimal, unknown?, error? } or { core: null }
//
// publicTool: true talks to PUBLIC_SOLVER_URL only (its own Railway service,
// so free builds never queue in front of paying schools), never SOLVER_URL.
// With no URL set the answer is { ok: false, phase: 'off' }. SOLVER_TOKEN goes
// as a Bearer token. The request gives up at the input's budget + 5 s.
//
// What can go wrong comes back as a phase, never a throw:
//   'busy'     the service's queue is full (503 busy), or it can't be reached
//   'timeout'  no answer before the deadline
//   'error'    any other answer that isn't an envelope
// The in-app planner keeps its own client (services/scheduleSolver/run.js).

const logger = require('../../logger');
const { SOLVER_GRACE_MS: GRACE_MS } = require('../../config/timetableLimits');

const DEFAULT_BUDGET_MS = 20000;

const baseUrl = (publicTool) => {
  const url = publicTool ? process.env.PUBLIC_SOLVER_URL : process.env.SOLVER_URL;
  return url ? url.replace(/\/+$/, '') : null;
};

async function post(path, input, { publicTool = true } = {}) {
  const base = baseUrl(publicTool);
  if (!base) return { ok: false, phase: 'off' };
  const budget = Number(input && input.config && input.config.timeBudgetMs) || DEFAULT_BUDGET_MS;
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), budget + GRACE_MS);
  const headers = { 'Content-Type': 'application/json' };
  if (process.env.SOLVER_TOKEN) headers.Authorization = `Bearer ${process.env.SOLVER_TOKEN}`;
  try {
    let res;
    try {
      res = await fetch(`${base}${path}`, { method: 'POST', headers, body: JSON.stringify(input), signal: controller.signal });
    } catch (err) {
      if (controller.signal.aborted) return { ok: false, phase: 'timeout' };
      logger.warn({ errName: err && err.name, path }, 'The timetable solver could not be reached');
      return { ok: false, phase: 'busy' };
    }
    // The deadline can pass while the answer is still arriving: that is a timeout too.
    const body = await res.json().catch(() => null);
    if (controller.signal.aborted) return { ok: false, phase: 'timeout' };
    if (res.status === 503 && body && body.phase === 'busy') return { ok: false, phase: 'busy' };
    if (!res.ok || !body || typeof body !== 'object') {
      logger.warn({ status: res.status, path }, 'The timetable solver gave an answer that is not an envelope');
      return { ok: false, phase: 'error', status: res.status };
    }
    return body;
  } catch (err) {
    if (controller.signal.aborted) return { ok: false, phase: 'timeout' };
    logger.warn({ errName: err && err.name, path }, 'Reading the timetable solver answer failed');
    return { ok: false, phase: 'error' };
  } finally {
    clearTimeout(timer);
  }
}

async function solve(input, options = {}) {
  const body = await post('/solve', input, options);
  if (typeof body.ok !== 'boolean') return { ok: false, phase: 'error' };
  return body;
}

/** A core of restrictions that can't all hold, or { core: null } when none came back. */
async function explain(input, options = {}) {
  const body = await post('/explain', input, options);
  if (body.ok !== true || !Array.isArray(body.core)) return { core: null, ...(body.error ? { error: body.error } : {}) };
  return { core: body.core, minimal: body.minimal === true, ...(body.unknown ? { unknown: true } : {}) };
}

/** True when the free generator's solver is switched on. */
const isOn = () => Boolean(baseUrl(true));

module.exports = { solve, explain, isOn, GRACE_MS };
