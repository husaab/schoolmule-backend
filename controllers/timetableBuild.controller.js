// A free workspace's builds, hand swaps and saved timetables (behind
// requireWorkspace). Answers are the value; refusals are { ok: false, message }.
// Rate limits and body parsing: routes/timetablePublic.routes.js.
//
//   POST   /workspace/build {pins?, baseScheduleId?, instruction?}   -> BuildResult, always 200
//          (services/timetable/build.js); 400/413/422/502 only for a request or a change in words
//   POST   /workspace/check-swap {runId, optionIndex, sessions, a, b} -> {tone, message, sessions}
//   GET    /workspace/schedules            -> [{id, title, runId, optionIndex, runDate, createdAt, updatedAt}]
//   GET    /workspace/schedules/:id        -> {schedule: {..., sessions, setup}}
//   PATCH  /workspace/schedules/:id {title}    -> {ok, schedule}
//   PUT    /workspace/schedules/:id {sessions} -> {ok, schedule}, or 422 when they break the setup
//   DELETE /workspace/schedules/:id        -> {ok}
// A timetable or run of another workspace, or none, is a 404.

const logger = require('../logger');
const { buildForWorkspace, BuildError } = require('../services/timetable/build');
const { checkSwap: checkSwapFor, cleanSessions, fromCourses, SwapError } = require('../services/timetable/swap');
const runs = require('../services/timetable/runs');
const { compileSetup } = require('../services/timetable/compile');
const { naming } = require('../services/timetable/naming');
const { cantSave } = require('../services/timetable/messages');
const { validateCandidate } = require('../services/scheduleSolver/validator');
const { ReaderError } = require('../services/timetable/ai/errors');
const { MAX_INSTRUCTION_CHARS } = require('../config/timetableLimits');

const MESSAGES = {
  notFound: "We couldn't find that timetable.",
  runNotFound: "We couldn't find the timetable you're changing. Reload the page and try again.",
  title: 'Give the timetable a name of 1 to 80 characters.',
  instruction: 'Type the change you want.',
  instructionLong: `Keep the change to ${MAX_INSTRUCTION_CHARS.toLocaleString('en-US')} characters.`,
  ourSide: 'Something went wrong on our side. Try again in a minute.',
};
const MAX_TITLE = 80;

const fail = (res, status, message, extra = {}) => res.status(status).json({ ok: false, message, ...extra });
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const ours = (res, err, what) => {
  logger.error({ err }, what);
  return fail(res, 500, MESSAGES.ourSide);
};

async function build(req, res) {
  const body = bodyOf(req);
  if (body.instruction !== undefined && body.instruction !== null) {
    if (typeof body.instruction !== 'string') return fail(res, 400, MESSAGES.instruction);
    if (body.instruction.trim().length > MAX_INSTRUCTION_CHARS) return fail(res, 413, MESSAGES.instructionLong);
  }
  try {
    const out = await buildForWorkspace(req.workspace, {
      pins: body.pins,
      baseScheduleId: body.baseScheduleId,
      instruction: typeof body.instruction === 'string' ? body.instruction.trim() : undefined,
    });
    return res.status(200).json(out);
  } catch (err) {
    if (err instanceof BuildError) return fail(res, err.status, err.message);
    if (err instanceof ReaderError) return fail(res, err.status, err.message, err.errors ? { errors: err.errors } : {});
    return ours(res, err, 'A timetable build failed');
  }
}

async function checkSwap(req, res) {
  const body = bodyOf(req);
  try {
    const run = await runs.findRun(req.workspace.id, body.runId);
    if (!run || !run.setup) return fail(res, 404, MESSAGES.runNotFound);
    return res.status(200).json(checkSwapFor(run.setup, body.sessions, body.a, body.b));
  } catch (err) {
    if (err instanceof SwapError) return fail(res, err.status, err.message);
    return ours(res, err, 'Checking a timetable swap failed');
  }
}

async function listSchedules(req, res) {
  try {
    return res.status(200).json(await runs.listSchedules(req.workspace.id));
  } catch (err) {
    return ours(res, err, 'Listing timetables failed');
  }
}

async function getSchedule(req, res) {
  try {
    const row = await runs.getSchedule(req.workspace.id, req.params.id);
    if (!row) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ schedule: runs.scheduleView(row, { full: true }) });
  } catch (err) {
    return ours(res, err, 'Reading a timetable failed');
  }
}

/** The title on one line, trimmed; null unless it is 1 to 80 characters. */
function cleanTitle(raw) {
  if (typeof raw !== 'string') return null;
  const title = raw.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return title.length >= 1 && title.length <= MAX_TITLE ? title : null;
}

async function renameSchedule(req, res) {
  const title = cleanTitle(bodyOf(req).title);
  if (!title) return fail(res, 400, MESSAGES.title);
  try {
    const schedule = await runs.renameSchedule(req.workspace.id, req.params.id, title);
    if (!schedule) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ ok: true, schedule });
  } catch (err) {
    return ours(res, err, 'Renaming a timetable failed');
  }
}

// The whole week, saved only when it keeps every Must of the setup it was built from.
async function saveSchedule(req, res) {
  try {
    const row = await runs.getSchedule(req.workspace.id, req.params.id);
    if (!row) return fail(res, 404, MESSAGES.notFound);
    const setup = row.setup_snapshot;
    const { input, idMap } = compileSetup(setup);
    // What each lesson is comes from the setup; only where and when are the client's.
    const sessions = fromCourses(input, cleanSessions(bodyOf(req).sessions));
    const violations = validateCandidate(input, { sessions });
    if (violations.length) {
      return fail(res, 422, cantSave(naming({ input, idMap, setup }), input, sessions, violations));
    }
    const schedule = await runs.saveSessions(req.workspace.id, req.params.id, sessions);
    if (!schedule) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ ok: true, schedule });
  } catch (err) {
    if (err instanceof SwapError) return fail(res, err.status, err.message);
    return ours(res, err, 'Saving a timetable failed');
  }
}

async function deleteSchedule(req, res) {
  try {
    if (!(await runs.deleteSchedule(req.workspace.id, req.params.id))) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ ok: true });
  } catch (err) {
    return ours(res, err, 'Deleting a timetable failed');
  }
}

module.exports = { build, checkSwap, listSchedules, getSchedule, renameSchedule, saveSchedule, deleteSchedule, cleanTitle, MESSAGES };
