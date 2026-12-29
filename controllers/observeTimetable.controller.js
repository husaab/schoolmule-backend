// Observe → Timetable leads (platform owner only, mounted under /api/observe
// behind requirePlatformOwner): the free timetable generator's workspaces.
//
//   GET /api/observe/timetable-workspaces -> { workspaces: [lead] }, newest first
//
// A lead is { id, orgName, contactName, role, email, template, runsUsed,
// scheduleCount, marketingConsent, moveRequestedAt, wantMoreAt, createdAt,
// lastActiveAt }. A workspace's setup never leaves the server here.

const logger = require('../logger');
const { listLeads, leadView } = require('../services/timetable/workspaces');

async function listTimetableWorkspaces(_req, res) {
  try {
    const rows = await listLeads();
    return res.status(200).json({ workspaces: rows.map(leadView) });
  } catch (err) {
    logger.error({ err }, 'Could not load timetable workspaces');
    return res.status(500).json({ status: 'failed', message: 'Could not load timetable workspaces' });
  }
}

module.exports = { listTimetableWorkspaces };
