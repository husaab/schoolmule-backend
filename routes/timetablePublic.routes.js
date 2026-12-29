// The free timetable generator (no sign-in), mounted at /api/timetable ahead
// of verifyUser. Each route that costs CPU or money has a Postgres-backed
// limit (config/timetableLimits.js), checked before the body is read, so a
// refused caller never makes the server buffer an upload.
//
// Free workspaces: /auth/* emails and checks a 6-digit code; /workspace/*
// needs the workspace's own token (X-Workspace-Token, requireWorkspace),
// checked before the limit and the body. request-code reads its small body
// first, because one of its limits is per email.
//
// Share links: /share/:token needs no sign-in. The token is checked (by its
// hash) after the per-address limit; a download from it then also counts
// against the owning workspace's own download limit.

const express = require('express');
const router = express.Router();
const controller = require('../controllers/timetablePublic.controller');
const { timetableLimit } = require('../middleware/timetableLimit');
const { readBody, jsonBody } = require('../middleware/timetableBodies');
const workspaces = require('../controllers/timetableWorkspaces.controller');
const builds = require('../controllers/timetableBuild.controller');
const { alertDailyCap } = require('../services/timetable/build');
const { requireWorkspace } = require('../middleware/requireWorkspace');
const { emailKey } = require('../services/timetable/emailCode');
const exportsCtl = require('../controllers/timetableExport.controller');
const { GONE } = require('../services/timetable/share');

const fail = (res, status, message) => res.status(status).json({ ok: false, message });

// Per address an hour and a day, and for everyone a day (the model costs money).
const limitRead = timetableLimit('read');
// Revise asks the model too; check is code only but parses a whole setup.
const limitRevise = timetableLimit('revise');
const limitCheck = timetableLimit('check');
const reads = readBody(fail);
const json = jsonBody(fail);

// Codes: per email (a keyed hash, never the address) and per address. Checks:
// per address. A new workspace: 5 a day per address, counted only when one is made.
const limitCodeRequest = timetableLimit('codeRequest', { email: (req) => emailKey(req.body && req.body.email) });
const limitCodeVerify = timetableLimit('codeVerify');
const limitWorkspaceCreate = timetableLimit('workspaceCreate');
const limitWorkspace = timetableLimit('workspace', { workspace: (req) => req.workspace && req.workspace.id });
// Builds: per workspace, per address and for everyone a day; the first time
// in a day the everyone-cap refuses, the owner is told (once).
const ownWorkspace = { workspace: (req) => req.workspace && req.workspace.id };
const limitBuild = timetableLimit('build', ownWorkspace, { onRefused: alertDailyCap });
const limitCheckSwap = timetableLimit('checkSwap', ownWorkspace);
const smallJson = jsonBody(fail, { limit: '4kb' });
// A build with a change in words asks the model, so "Change anything"'s limit applies too.
const hasInstruction = (req) => Boolean(req.body && typeof req.body.instruction === 'string' && req.body.instruction.trim());
const onlyWhen = (test, middleware) => (req, res, next) => (test(req) ? middleware(req, res, next) : next());
// Downloads run Puppeteer or build a workbook: per workspace an hour, and for
// everyone a day. A share link: views per address; downloads per address and,
// once the link is known, against the owning workspace's own download limits
// (the everyone-cap included).
const limitExport = timetableLimit('export', ownWorkspace);
const limitShareView = timetableLimit('shareView');
const limitShareExport = timetableLimit('shareExport');
const limitSharedExport = timetableLimit('export', { workspace: (req) => req.shared && req.shared.workspaceId });

router.get('/templates', controller.templates);
router.post('/read', limitRead, reads, controller.read);
router.post('/revise', limitRevise, json, controller.reviseSetup);
router.post('/check', limitCheck, json, controller.check);

router.post('/auth/request-code', smallJson, limitCodeRequest, workspaces.requestCode);
router.post('/auth/verify', limitCodeVerify, json, workspaces.checkCode, onlyWhen(workspaces.makesWorkspace, limitWorkspaceCreate), workspaces.verify);

router.get('/workspace', requireWorkspace, limitWorkspace, workspaces.getWorkspace);
router.put('/workspace/setup', requireWorkspace, limitWorkspace, json, workspaces.saveSetup);
router.delete('/workspace', requireWorkspace, limitWorkspace, workspaces.deleteWorkspace);
router.post('/workspace/move-request', requireWorkspace, limitWorkspace, workspaces.moveRequest);
router.post('/workspace/want-more', requireWorkspace, limitWorkspace, workspaces.wantMore);

// Builds (3 free), hand swaps and the timetables they made.
router.post('/workspace/build', requireWorkspace, limitBuild, json, onlyWhen(hasInstruction, limitRevise), builds.build);
router.post('/workspace/check-swap', requireWorkspace, limitCheckSwap, json, builds.checkSwap);
router.get('/workspace/schedules', requireWorkspace, limitWorkspace, builds.listSchedules);
router.get('/workspace/schedules/:id', requireWorkspace, limitWorkspace, builds.getSchedule);
router.patch('/workspace/schedules/:id', requireWorkspace, limitWorkspace, smallJson, builds.renameSchedule);
router.put('/workspace/schedules/:id', requireWorkspace, limitWorkspace, json, builds.saveSchedule);
router.delete('/workspace/schedules/:id', requireWorkspace, limitWorkspace, builds.deleteSchedule);

// Downloads (PDF or Excel) and share links. They work after the free timetables are used up.
router.get('/workspace/schedules/:id/export', requireWorkspace, limitExport, exportsCtl.exportSchedule);
router.post('/workspace/schedules/:id/share', requireWorkspace, limitWorkspace, exportsCtl.shareSchedule);
router.delete('/workspace/schedules/:id/share', requireWorkspace, limitWorkspace, exportsCtl.unshareSchedule);
router.get('/share/:token', limitShareView, exportsCtl.findShare, exportsCtl.getShared);
router.get('/share/:token/export', limitShareExport, exportsCtl.findShare, limitSharedExport, exportsCtl.exportShared);

// Keep this last: a /workspace path no route above answers (one a later task
// adds, or a typo) is a plain 404, never verifyUser's sign-in 401, and so is
// any other /share path.
const NOT_YET = "That isn't available yet.";
const isWorkspacePath = (p) => p === '/workspace' || p.startsWith('/workspace/');
const isSharePath = (p) => p === '/share' || p.startsWith('/share/');
router.use((req, res, next) => {
  if (isWorkspacePath(req.path)) return fail(res, 404, NOT_YET);
  if (isSharePath(req.path)) return fail(res, 404, GONE);
  return next();
});

module.exports = router;
