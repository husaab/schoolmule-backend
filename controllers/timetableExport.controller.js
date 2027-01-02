// Downloads and share links for a free workspace's saved timetables. Rate
// limits: routes/timetablePublic.routes.js. Refusals are { ok: false, message }.
//
//   GET    /workspace/schedules/:id/export?format=pdf|xlsx&view=class|teacher|room
//            (requireWorkspace)  -> the file, as an attachment
//   POST   /workspace/schedules/:id/share   (requireWorkspace)  -> { ok, url }, the same link every time
//   DELETE /workspace/schedules/:id/share   (requireWorkspace)  -> { ok }; the link stops working
//   GET    /share/:token                    (no sign-in)        -> { title, schoolName, template, setupNames, sessions, days }
//   GET    /share/:token/export?format&view (no sign-in)        -> the file
//
// A PDF when every one of the process's PDF slots is taken is a 503 with
// Retry-After. A timetable of another workspace, or none, is a 404. A wrong, old or
// turned-off link is a 404 with the same words. None of this checks the free
// timetables left: what was made stays downloadable and shareable.

const logger = require('../logger');
const runs = require('../services/timetable/runs');
const share = require('../services/timetable/share');
const { exportFile, ExportError } = require('../services/timetable/exportFile');

const MESSAGES = {
  notFound: "We couldn't find that timetable.",
  gone: share.GONE,
  ourSide: 'Something went wrong on our side. Try again in a minute.',
};

// Every PDF slot taken (services/timetable/pdfSlots.js): a 503 that says to
// try again in a minute.
const BUSY_RETRY_SECONDS = 60;

const fail = (res, status, message) => res.status(status).json({ ok: false, message });
const ours = (res, err, what) => {
  logger.error({ err }, what);
  return fail(res, 500, MESSAGES.ourSide);
};
const query = (req) => req.query || {};

async function download(res, source, { format, view }) {
  try {
    const file = await exportFile({ format, view, ...source });
    res.set('Content-Type', file.contentType);
    res.set('Content-Disposition', `attachment; filename="${file.filename}"`);
    res.set('Cache-Control', 'private, no-store');
    res.set('X-Content-Type-Options', 'nosniff');
    return res.send(file.buffer);
  } catch (err) {
    if (err instanceof ExportError) {
      if (err.status === 503) res.set('Retry-After', String(BUSY_RETRY_SECONDS));
      return fail(res, err.status, err.message);
    }
    return ours(res, err, 'A timetable download failed');
  }
}

async function exportSchedule(req, res) {
  let row;
  try {
    row = await runs.getSchedule(req.workspace.id, req.params.id);
  } catch (err) {
    return ours(res, err, 'Reading a timetable to download failed');
  }
  if (!row) return fail(res, 404, MESSAGES.notFound);
  const source = { title: row.title, schoolName: req.workspace.school_name, setup: row.setup_snapshot, sessions: row.sessions };
  return download(res, source, query(req));
}

async function shareSchedule(req, res) {
  try {
    const token = await share.shareSchedule(req.workspace.id, req.params.id);
    if (!token) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ ok: true, url: share.shareUrl(token) });
  } catch (err) {
    return ours(res, err, 'Making a timetable share link failed');
  }
}

async function unshareSchedule(req, res) {
  try {
    if (!(await share.unshareSchedule(req.workspace.id, req.params.id))) return fail(res, 404, MESSAGES.notFound);
    return res.status(200).json({ ok: true });
  } catch (err) {
    return ours(res, err, 'Turning off a timetable share link failed');
  }
}

/** Middleware: req.shared for a live link, else the 404 every bad link gets. */
async function findShare(req, res, next) {
  let shared;
  try {
    shared = await share.findShared(req.params.token);
  } catch (err) {
    return ours(res, err, 'Opening a shared timetable failed');
  }
  if (!shared) return fail(res, 404, MESSAGES.gone);
  req.shared = shared;
  res.set('Cache-Control', 'private, no-store');
  return next();
}

function getShared(req, res) {
  return res.status(200).json(share.sharedView(req.shared));
}

function exportShared(req, res) {
  const { title, schoolName, setup, sessions } = req.shared;
  return download(res, { title, schoolName, setup, sessions }, query(req));
}

module.exports = { exportSchedule, shareSchedule, unshareSchedule, findShare, getShared, exportShared, MESSAGES };
