// One school for someone who isn't signed in: by its sign-up link, or by a
// search. The /signup list itself is observeSchools.controller's listDirectory.
// Never a 401: the browser may still carry an old session.
const logger = require('../logger');
const schools = require('../services/schools/schools');

const refuse = (res, status, code, message) => res.status(status).json({ status: 'failed', code, message });

const answer = (what, fn) => async (req, res) => {
  try {
    return res.json({ status: 'success', data: await fn(req) });
  } catch (err) {
    if (err instanceof schools.SchoolError) return refuse(res, err.status, err.code, err.message);
    logger.error({ err }, `Public schools: ${what} failed`);
    return refuse(res, 500, 'SERVER_ERROR', `Could not ${what}. Try again.`);
  }
};

// GET /api/public/schools/by-slug/:slug -> { code, slug, name, logoUrl }
const bySlug = answer('load the school', async (req) => {
  const school = await schools.findSchoolBySlug(req.params.slug);
  if (!school) throw new schools.SchoolError(404, 'SCHOOL_NOT_FOUND', "We couldn't find that school.");
  return school;
});

// GET /api/public/schools/find?q= -> [{ code, slug, name, logoUrl }], at most 8
const find = answer('search the schools', (req) => schools.findSchools(req.query.q));

const notFound = (_req, res) => refuse(res, 404, 'NOT_FOUND', "That page doesn't exist.");

module.exports = { bySlug, find, notFound };
