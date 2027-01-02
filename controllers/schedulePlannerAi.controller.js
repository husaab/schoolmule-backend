// The timetable reader inside the Schedule Planner (staff with scheduling):
// the same read and "Change anything" as the free tool, counted against the
// person's and the school's AI limits (services/aiUsage.js) and answered in
// the planner's { status, data } envelope.
//
// The planner's own names (classes, teachers, rooms, subjects) go to the
// model as context, so a read spells them the same way. Nothing here writes
// to the planner: the result is a setup the person reviews.

const db = require('../config/database');
const q = require('../queries/schedulePlanner.queries');
const logger = require('../logger');
const aiUsage = require('../services/aiUsage');
const { readSchool } = require('../services/timetable/ai/read');
const { revise } = require('../services/timetable/ai/revise');
const { readInput, reviseInput } = require('../services/timetable/ai/requests');
const { ReaderError } = require('../services/timetable/ai/errors');

const fail = (res, status, message, code) => res.status(status).json({ status: 'failed', message, ...(code ? { code } : {}) });
const ok = (res, data) => res.status(200).json({ status: 'success', data });

function handleError(res, err, what) {
  if (err instanceof ReaderError) return fail(res, err.status, err.message, err.code);
  logger.error({ err }, `Failed ${what}`);
  return fail(res, 500, 'Something went wrong. Try again in a minute.');
}

/** The planner's names for this school year, or null when they can't be read (they're only context). */
async function plannerNames(req) {
  const params = [req.user.school, req.schoolYear?.schoolYearId || null];
  try {
    const [groups, teachers, rooms, courses] = await Promise.all([
      db.query(q.selectClassGroupsBySchool, params),
      db.query(q.selectTeachersBySchool, params),
      db.query(q.selectRoomsBySchool, params),
      db.query(q.selectCoursesBySchool, params),
    ]);
    return {
      groups: groups.rows.map((r) => r.name),
      people: teachers.rows.map((r) => r.display_name),
      places: rooms.rows.map((r) => r.name),
      activities: courses.rows.map((r) => r.name),
    };
  } catch (err) {
    logger.warn({ err }, 'Planner names could not be read for the timetable reader');
    return null;
  }
}

/**
 * Count the request before the model is asked (a refusal stops it), and its
 * tokens after. A refusal carries aiUsage's code (AI_LIMIT_...), as every AI
 * feature's does, so the clients show it as a limit.
 */
function usageCtx(req, feature) {
  const { school, userId } = req.user;
  return {
    beforeModel: async () => {
      const verdict = await aiUsage.start({ school, userId, feature });
      if (!verdict.ok) throw Object.assign(new ReaderError(verdict.message, 429), { code: verdict.code });
    },
    // start() counted the first call; a retry is one more request.
    onUsage: (usage, attempt) =>
      aiUsage.record({ school, userId, feature, requests: attempt > 0 ? 1 : 0, ...usage }),
  };
}

// POST /api/schedule-planner/read  multipart or JSON { text, template, setup? } + files
const read = async (req, res) => {
  try {
    const input = readInput(req);
    const known = await plannerNames(req);
    const result = await readSchool({ ...input, ctx: { ...usageCtx(req, 'timetable_read'), known } });
    return ok(res, result);
  } catch (err) {
    return handleError(res, err, 'reading a timetable description');
  }
};

// POST /api/schedule-planner/revise  { setup, instruction }
const reviseSetup = async (req, res) => {
  try {
    const input = reviseInput(req);
    const result = await revise({ ...input, ctx: usageCtx(req, 'timetable_revise') });
    return ok(res, result);
  } catch (err) {
    return handleError(res, err, 'changing a timetable setup');
  }
};

module.exports = { read, reviseSetup };
