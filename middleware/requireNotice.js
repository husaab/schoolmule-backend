// middleware/requireNotice.js
//
// After requireAssistant, on every route that sends something to OpenAI (a
// question, a recording, an image): the person must have accepted the AI
// notice for their view first. The clients show the notice before the first
// question; this is the guarantee for an old build or a direct call.

const notice = require('../services/assistant/notice');
const logger = require('../logger');

const requireNotice = async (req, res, next) => {
  try {
    if (await notice.accepted(req.user.userId, req.access.view)) return next();
    return res.status(403).json({
      status: 'failed',
      code: 'NOTICE_REQUIRED',
      message: 'Open Muley and read the note about how it works first.',
      data: { version: notice.currentVersion(req.access.view) },
    });
  } catch (error) {
    logger.error({ err: error }, 'Muley notice check failed');
    return res.status(503).json({ status: 'failed', code: 'ASSISTANT_UNAVAILABLE', message: "Muley can't be reached right now." });
  }
};

module.exports = requireNotice;
