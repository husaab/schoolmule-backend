// services/staffAttendance/sheetSync.js
//
// Queues a refresh of the school's linked staff-hours Google Sheet. Best
// effort by design: a sheet that briefly lags is far better than a check-in
// failing because the outbox is unavailable. A no-op for schools with no
// linked sheet, and coalesced when a job is already pending.

const db = require("../../config/database");
const googleSheetsQueries = require("../../queries/googleSheets.queries");
const logger = require("../../logger");

const queueStaffHoursSync = async (school) => {
  try {
    await db.query(googleSheetsQueries.enqueueStaffHoursJob, [school]);
  } catch (error) {
    logger.warn({ err: error, school }, "Could not queue staff hours sheet sync");
  }
};

module.exports = { queueStaffHoursSync };
