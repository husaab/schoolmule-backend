// controllers/secondary/answer.js: one way for every high school route to answer.
const logger = require('../../logger');
const { SecondaryError } = require('../../services/secondary/settings');
const { ruleOf } = require('../../services/secondary/recipe');

/**
 * @param {string} what  finishes "Could not …", for the error a person reads
 * @param {(req, res) => Promise<object>} fn  the answer's data
 */
const answer = (what, fn, { status = 200 } = {}) => async (req, res) => {
  try {
    const data = await fn(req, res);
    return res.headersSent ? undefined : res.status(status).json({ status: 'success', data });
  } catch (err) {
    const refusal = err instanceof SecondaryError ? err : ruleOf(err);
    if (refusal) return res.status(refusal.status).json({ status: 'failed', code: refusal.code, message: refusal.message, ...(refusal.data && { data: refusal.data }) });
    logger.error({ err, school: req.user?.school }, `High school: could not ${what}`);
    return res.status(500).json({ status: 'failed', code: 'SERVER_ERROR', message: `Could not ${what}. Try again.` });
  }
};

module.exports = { answer };
