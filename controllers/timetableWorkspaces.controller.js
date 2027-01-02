// Free timetable workspaces on the public generator (no SchoolMule sign-in):
// the 6-digit email code, and the workspace itself. Answers are the value;
// refusals are { ok: false, message } (plus `errors` for an invalid setup).
// Rate limits and body parsing: routes/timetablePublic.routes.js.
//
//   POST /auth/request-code {email}            -> {sent: true}, known email or not
//   POST /auth/verify {email, code, ...}       -> {token, workspace[, setupError]}
//        checkCode (counts the try, finds the workspace) runs first, then the
//        workspaceCreate limit only when a workspace will be made, then verify.
//   GET    /workspace                          -> {workspace}
//   PUT    /workspace/setup {setup}            -> {ok, workspace}
//   DELETE /workspace                          -> {ok}
//   POST   /workspace/move-request, /want-more -> {ok, workspace}
//
// The code, the token and the email are never logged.

const net = require('net');
const logger = require('../logger');
const emailCode = require('../services/timetable/emailCode');
const workspaces = require('../services/timetable/workspaces');
const { notifyOwner, leadOf } = require('../services/timetable/notifyOwner');
const { checkInput } = require('../services/timetable/ai/requests');
const { ReaderError } = require('../services/timetable/ai/errors');
const { SESSION_ENDED } = require('../middleware/requireWorkspace');

const MESSAGES = {
  badEmail: "That email doesn't look right. Check it and try again.",
  badCode: 'Type the 6 digits from the email.',
  wrong: "That code didn't work. Check it, or send a new one.",
  expired: 'That code has expired. Send a new one.',
  locked: 'That code was tried too many times. Send a new one.',
  noTimetables: "We don't have any timetables for this email yet. Describe your week to make your first one.",
  notSent: "We couldn't send the code. Try again in a minute.",
  ourSide: 'Something went wrong on our side. Try again in a minute.',
};

const fail = (res, status, message, extra = {}) => res.status(status).json({ ok: false, message, ...extra });
const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body) ? req.body : {});
const clientIp = (req) => (typeof req.ip === 'string' && net.isIP(req.ip) ? req.ip : null);

/** Something of ours broke: log it (never the request body) and say so plainly. */
const ours = (res, err, what) => {
  logger.error({ err }, what);
  return fail(res, 500, MESSAGES.ourSide);
};

// ─── The code ──────────────────────────────────────────────────────────────

async function requestCode(req, res) {
  const email = emailCode.normalizeEmail(bodyOf(req).email);
  if (!email) return fail(res, 400, MESSAGES.badEmail);
  try {
    await emailCode.sendCode({ email, ip: clientIp(req) });
    return res.status(200).json({ sent: true });
  } catch (err) {
    if (err instanceof emailCode.CodeNotSent) return fail(res, 502, MESSAGES.notSent);
    return ours(res, err, 'Sending a timetable code failed');
  }
}

/**
 * Checks the code (one try counted) and decides between signing in and making
 * a workspace. Leaves req.timetableSignIn = { email, code, create? } for verify.
 * The code is used up only by verify, so a refusal here (no workspace yet, a
 * missing name) leaves it working for the next try.
 */
async function checkCode(req, res, next) {
  const body = bodyOf(req);
  const email = emailCode.normalizeEmail(body.email);
  if (!email) return fail(res, 400, MESSAGES.badEmail);
  const code = typeof body.code === 'string' ? body.code.replace(/\s/g, '') : '';
  if (!/^\d{6}$/.test(code)) return fail(res, 400, MESSAGES.badCode);

  let signIn;
  try {
    const check = await emailCode.checkCode({ email, code });
    if (!check.ok) return fail(res, 401, MESSAGES[check.reason] || MESSAGES.wrong);
    if (await workspaces.findByEmail(email)) {
      signIn = { email, code: check };
    } else {
      const fields = workspaces.newWorkspaceFields(body);
      if (!fields) return fail(res, 400, MESSAGES.noTimetables);
      signIn = { email, code: check, create: { ...fields, ...workspaces.setupFrom(body.setup) } };
    }
  } catch (err) {
    if (err instanceof workspaces.WorkspaceError) return fail(res, err.status, err.message);
    return ours(res, err, 'Checking a timetable code failed');
  }
  req.timetableSignIn = signIn;
  return next();
}

/** Whether this verify makes a workspace (the workspaceCreate limit applies). */
const makesWorkspace = (req) => Boolean(req.timetableSignIn && req.timetableSignIn.create);

async function verify(req, res) {
  const { email, code, create } = req.timetableSignIn;
  const { token, hash } = workspaces.newToken();
  let out;
  try {
    out = await workspaces.openWorkspace({ email, code, create, tokenHash: hash, ip: clientIp(req) });
  } catch (err) {
    return ours(res, err, 'Opening a timetable workspace failed');
  }
  if (out.status === 'code_used') return fail(res, 401, MESSAGES.wrong);
  if (out.status === 'gone') return fail(res, 400, MESSAGES.noTimetables);
  // The owner hears about it without the person waiting on that email.
  if (out.created) void notifyOwner('new_workspace', leadOf(out.row));
  const setupError = out.created && create.setupError ? { setupError: create.setupError } : {};
  return res.status(200).json({ token, workspace: workspaces.workspaceView(out.row), ...setupError });
}

// ─── The workspace (behind requireWorkspace) ───────────────────────────────

const getWorkspace = (req, res) => res.status(200).json({ workspace: workspaces.workspaceView(req.workspace) });

async function saveSetup(req, res) {
  let setup;
  try {
    ({ setup } = checkInput(req));
  } catch (err) {
    if (err instanceof ReaderError) return fail(res, err.status, err.message, err.errors ? { errors: err.errors } : {});
    return ours(res, err, 'Reading a timetable setup failed');
  }
  try {
    const row = await workspaces.saveSetup(req.workspace.id, setup);
    if (!row) return fail(res, 401, SESSION_ENDED);
    return res.status(200).json({ ok: true, workspace: workspaces.workspaceView(row) });
  } catch (err) {
    return ours(res, err, 'Saving a timetable setup failed');
  }
}

async function deleteWorkspace(req, res) {
  try {
    await workspaces.removeWorkspace(req.workspace);
    return res.status(200).json({ ok: true });
  } catch (err) {
    return ours(res, err, 'Deleting a timetable workspace failed');
  }
}

const markAndTell = (which, kind) => async (req, res) => {
  let row;
  try {
    row = await workspaces.markRequest(req.workspace.id, which);
  } catch (err) {
    return ours(res, err, 'Saving a timetable workspace request failed');
  }
  if (!row) return fail(res, 401, SESSION_ENDED);
  if (row.notify) void notifyOwner(kind, leadOf(row));
  return res.status(200).json({ ok: true, workspace: workspaces.workspaceView(row) });
};

const moveRequest = markAndTell('move', 'move_request');
const wantMore = markAndTell('more', 'want_more');

module.exports = {
  requestCode, checkCode, makesWorkspace, verify,
  getWorkspace, saveSetup, deleteWorkspace, moveRequest, wantMore,
  MESSAGES,
};
