// middleware/readOnlySchool.js
//
// A school that stopped paying (services/billing/state.js: read_only) keeps
// everything it has and can't change it: signed-in requests that would are
// answered 402 SCHOOL_READ_ONLY. Reading, printing and exporting go on; the ones
// that are sent as a POST are listed in config/readOnlyAllowed.js. Global, right
// after attachAccess. It asks the cached standing (services/schools/standing.js),
// so a request costs no query of its own, and lets the request go ahead whenever
// that can't say.
//
// Never stopped: a founder or exempt school (they are never read_only), the
// platform owner, and every request while BILLING is off.

const { billingOn } = require('../services/billing/rules');
const { isReadOnly, isExempt, SCHOOL_READ_ONLY } = require('../services/schools/standing');
const { AREAS, ROUTES } = require('../config/readOnlyAllowed');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);
const patternOf = (path) => new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:\w+/g, '[^/]+')}$`);
const OPEN = ROUTES.map(([method, path]) => ({ method, pattern: patternOf(path) }));

const under = (path, area) => path === area || path.startsWith(`${area}/`);
const pathOf = (req) => String(req.originalUrl || req.url || '').split(/[?#]/)[0].replace(/\/+$/, '');

const isOpen = (req, path) => (
  AREAS.some(([area]) => under(path, area))
  || (Boolean(req.user?.userId) && under(path, `/api/users/${req.user.userId}`)) // their own account
  || OPEN.some(({ method, pattern }) => method === req.method && pattern.test(path))
);

const readOnlySchool = async (req, res, next) => {
  if (!billingOn() || READ_METHODS.has(req.method) || isOpen(req, pathOf(req))) return next();
  if (!(await isReadOnly(req.user.school)) || (await isExempt(req.user))) return next();
  const { status, code, message } = SCHOOL_READ_ONLY;
  return res.status(status).json({ success: false, status: 'failed', code, message });
};

module.exports = readOnlySchool;
module.exports.isOpen = isOpen;
