// Observe → Timetable leads (platform owner only, mounted under /api/observe
// behind requirePlatformOwner): the free timetable generator's workspaces.
//
//   GET /api/observe/timetable-workspaces -> { workspaces: [lead] }, newest first
//   POST /api/observe/timetable-workspaces/:id/import { school, schoolYearId }
//     -> 200 { ok: true, scheduleIds, droppedLessons, keptByAccount }
//        | 200 { ok: false, message } (a wrong school or year, or no setup to
//          bring in) | 404 an unknown workspace
//     The school's planner setup is backed up first (planner_setup_backups),
//     then replaced by the workspace's, and the timetables built from that
//     setup are saved as drafts. All in one transaction
//     (services/timetable/plannerBridge.js).
//
// A lead is { id, orgName, contactName, role, email, template, runsUsed,
// scheduleCount, marketingConsent, moveRequestedAt, wantMoreAt, createdAt,
// lastActiveAt }. A workspace's setup never leaves the server here.

const logger = require('../logger');
const { listLeads, leadView } = require('../services/timetable/workspaces');
const { importWorkspace, BridgeError } = require('../services/timetable/plannerBridge');

async function listTimetableWorkspaces(_req, res) {
  try {
    const rows = await listLeads();
    return res.status(200).json({ workspaces: rows.map(leadView) });
  } catch (err) {
    logger.error({ err }, 'Could not load timetable workspaces');
    return res.status(500).json({ status: 'failed', message: 'Could not load timetable workspaces' });
  }
}

async function importTimetableWorkspace(req, res) {
  const body = req.body && typeof req.body === 'object' ? req.body : {};
  try {
    const result = await importWorkspace(req.params.id, body.school, body.schoolYearId, { actorUserId: req.user?.userId ?? null });
    return res.status(200).json(result);
  } catch (err) {
    if (err instanceof BridgeError) return res.status(err.status).json({ status: 'failed', message: err.message });
    logger.error({ err }, 'Could not bring in a timetable workspace');
    return res.status(500).json({ status: 'failed', message: 'Could not bring in that timetable. Try again.' });
  }
}

module.exports = { listTimetableWorkspaces, importTimetableWorkspace };
