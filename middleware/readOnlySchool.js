// middleware/readOnlySchool.js
//
// A school that stopped paying (services/billing/state.js: read_only) keeps
// everything it has and can't change it: signed-in requests that would are
// answered 402 SCHOOL_READ_ONLY. Reading, printing and exporting go on; the ones
// that are sent as a POST are listed in config/readOnlyAllowed.js, and what the
// apps send on their own is answered as done without being done. Global, right
// after attachAccess; three routes of /api/auth, which stands ahead of it, ask it
// themselves (routes/auth.routes.js). It asks the cached standing (services/schools/standing.js),
// so a request costs no query of its own, and lets the request go ahead whenever
// that can't say, or anything here goes wrong.
//
// Never stopped: a founder or exempt school (they are never read_only), the
// platform owner, and every request while BILLING is off.

const logger = require('../logger');
const { bareError } = require('../utils/bareError');
const { billingOn } = require('../services/billing/rules');
const { isReadOnly, isExempt, SCHOOL_READ_ONLY } = require('../services/schools/standing');
const { PAUSED } = require('../services/aiUsage');
const { AREAS, ROUTES, QUIET, ASKS_AI } = require('../config/readOnlyAllowed');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const patternOf = (path) => new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:\w+/g, '[^/]+')}$`);
const OPEN = ROUTES.map(([method, path]) => ({ method, pattern: patternOf(path) }));
const isQuiet = (req, path) => QUIET.some(([method, quiet]) => method === req.method && quiet === path);

const under = (path, area) => path === area || path.startsWith(`${area}/`);
const pathOf = (req) => String(req.originalUrl || req.url || '').split(/[?#]/)[0].replace(/\/+$/, '');

const isOpen = (req, path) => (
  AREAS.some(([area]) => under(path, area))
  || (Boolean(req.user?.userId) && under(path, `/api/users/${req.user.userId}`)) // their own account
  || OPEN.some(({ method, pattern }) => method === req.method && pattern.test(path))
);

/** What to answer instead of doing it, or null to go ahead. */
async function answerFor(req) {
  if (!billingOn() || READ_METHODS.has(req.method)) return null;
  const path = pathOf(req);
  if (isOpen(req, path)) return null;
  if (!(await isReadOnly(req.user.school)) || (await isExempt(req.user))) return null;
  if (isQuiet(req, path)) return { status: 200, body: { status: 'success', data: null } };
  // As services/aiUsage.js answers a limit, so every client shows it as one.
  const { status, code, message } = req.method === 'POST' && ASKS_AI.includes(path) ? { status: 429, ...PAUSED } : SCHOOL_READ_ONLY;
  return { status, body: { success: false, status: 'failed', code, message } };
}

// Every write of every school comes through here: a fault is said once, not with
// each of them, and again only after the check has worked in between.
let failing = false;

const readOnlySchool = async (req, res, next) => {
  let answer = null;
  try {
    answer = await answerFor(req);
    failing = false;
  } catch (err) {
    if (!failing) logger.error({ err: bareError(err) }, 'The read-only check failed; every school can write until it works again');
    failing = true;
  }
  return answer ? res.status(answer.status).json(answer.body) : next();
};

module.exports = readOnlySchool;
module.exports.isOpen = isOpen;
