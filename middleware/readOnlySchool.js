// middleware/readOnlySchool.js
//
// A school that stopped paying (services/billing/state.js: read_only) keeps
// everything it has and can't change it: signed-in requests that would are
// answered 402 SCHOOL_READ_ONLY. Global, right after attachAccess. It asks the
// cached standing (services/schools/standing.js), so a request costs no query
// of its own, and lets the request go ahead whenever that can't say.
//
// Never stopped: a founder or exempt school (they are never read_only), the
// platform owner, and every request while BILLING is off.

const { billingOn } = require('../services/billing/rules');
const { isReadOnly, isExempt, SCHOOL_READ_ONLY } = require('../services/schools/standing');

const READ_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

// Whole areas. /api/auth is mounted ahead of this middleware; it is listed so
// that it stays open wherever it is mounted.
const OPEN_AREAS = [
  '/api/billing',  // choosing a plan is the way out
  '/api/auth',     // signing out, switching view
  '/api/profile',  // the person's own settings: every route is keyed on req.user
];

// What a person did for themselves, and requests that change nothing but are
// sent as a POST because they carry a long list. ':id' stands for one part.
const OPEN_POSTS = [
  // The AI already ran (asking to run it, /start, is refused).
  '/api/ai-usage/record',
  // The person's own note that they saw something: refused, it would come back on every page.
  '/api/patch-notes/dismiss',
  '/api/tours/:id/event',
  // Reading, printing and exporting.
  '/api/reports/student-summary/:id',
  '/api/reports/student-summary/:id/:id',
  '/api/meetings/events/:id/print',
  '/api/meetings/events/:id/print-day',
  '/api/student-views/preview',
  '/api/student-views/:id/evaluate',
  '/api/student-views/:id/certificates.pdf',
  '/api/certificate-templates/preview',
  '/api/certificate-templates/preview.pdf',
  '/api/certificate-templates/preview.png',
  '/api/report-templates/preview/pdf',
  '/api/media-library/links',
  '/api/media-library/manifest',
  '/api/media-library/sharing/look',
].map((path) => new RegExp(`^${path.replace(/[.]/g, '\\.').replace(/:id/g, '[^/]+')}$`));

const under = (path, area) => path === area || path.startsWith(`${area}/`);
const pathOf = (req) => String(req.originalUrl || req.url || '').split(/[?#]/)[0].replace(/\/+$/, '');

const isOpen = (req, path) => (
  OPEN_AREAS.some((area) => under(path, area))
  || (Boolean(req.user?.userId) && under(path, `/api/users/${req.user.userId}`))
  || (req.method === 'POST' && OPEN_POSTS.some((open) => open.test(path)))
);

const readOnlySchool = async (req, res, next) => {
  if (!billingOn() || READ_METHODS.has(req.method) || isOpen(req, pathOf(req))) return next();
  if (!(await isReadOnly(req.user.school)) || (await isExempt(req.user))) return next();
  const { status, code, message } = SCHOOL_READ_ONLY;
  return res.status(status).json({ success: false, status: 'failed', code, message });
};

module.exports = readOnlySchool;
