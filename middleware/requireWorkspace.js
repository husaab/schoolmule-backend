// A free timetable workspace's own token (X-Workspace-Token), for the public
// generator's /api/timetable/workspace/* routes. It is never a SchoolMule
// session: those routes sit ahead of verifyUser and read no Authorization.
//
// A missing, unknown or expired token answers 401 with the plain message the
// web shows on its sign-in step. A live one sets req.workspace (the row,
// without its token hash or IP) and moves last_active_at to now.
//
//   router.get('/workspace', requireWorkspace, handler)

const logger = require('../logger');
const { findByToken } = require('../services/timetable/workspaces');

const HEADER = 'X-Workspace-Token';
const SESSION_ENDED = 'Your session ended. Sign in with your email to see your timetables.';

async function requireWorkspace(req, res, next) {
  let workspace;
  try {
    workspace = await findByToken(req.get(HEADER));
  } catch (err) {
    logger.error({ err }, 'Checking a timetable workspace token failed');
    return res.status(503).json({ ok: false, message: 'Something went wrong on our side. Try again in a minute.' });
  }
  if (!workspace) return res.status(401).json({ ok: false, message: SESSION_ENDED });
  req.workspace = workspace;
  return next();
}

module.exports = { requireWorkspace, SESSION_ENDED, HEADER };
