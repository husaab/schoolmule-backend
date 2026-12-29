// Every limit of the timetable generator, in one place.
//
// Each LIMITS entry is a list of { scope, limit, windowSeconds }. One entry
// makes one counter key: <limitName>:<scope>:<id>. Scopes: ip, email,
// workspace, school, user, global (id 'all'). Windows are fixed and aligned
// (see services/timetable/limits.js).

const MINUTE = 60;
const HOUR = 3600;
const DAY = 86400;

const LIMITS = {
  // Public tool
  read: [
    { scope: 'ip', limit: 10, windowSeconds: HOUR },
    { scope: 'ip', limit: 30, windowSeconds: DAY },
    { scope: 'global', limit: 2000, windowSeconds: DAY },
  ],
  revise: [{ scope: 'ip', limit: 30, windowSeconds: HOUR }],
  codeRequest: [
    { scope: 'email', limit: 5, windowSeconds: HOUR },
    { scope: 'ip', limit: 20, windowSeconds: DAY },
  ],
  codeVerify: [{ scope: 'ip', limit: 30, windowSeconds: HOUR }],
  workspaceCreate: [{ scope: 'ip', limit: 5, windowSeconds: DAY }],
  build: [
    { scope: 'workspace', limit: 20, windowSeconds: DAY },
    { scope: 'ip', limit: 40, windowSeconds: DAY },
    { scope: 'global', limit: 1500, windowSeconds: DAY },
  ],
  checkSwap: [{ scope: 'workspace', limit: 600, windowSeconds: HOUR }],
  export: [{ scope: 'workspace', limit: 60, windowSeconds: HOUR }],

  // Inside the Schedule Planner
  appGenerate: [
    { scope: 'school', limit: 60, windowSeconds: HOUR },
    { scope: 'user', limit: 20, windowSeconds: 10 * MINUTE },
  ],
  appRead: [
    { scope: 'user', limit: 30, windowSeconds: HOUR },
    { scope: 'school', limit: 200, windowSeconds: DAY },
  ],
  appCheckSwap: [{ scope: 'user', limit: 600, windowSeconds: HOUR }],
  // The existing in-app schedule export (runs Puppeteer).
  appExport: [{ scope: 'school', limit: 120, windowSeconds: HOUR }],
};

module.exports = {
  LIMITS,
  FREE_RUNS: 3,
  MAX_TEXT_CHARS: 8000,
  MAX_FILES: 3,
  MAX_FILE_BYTES: 10485760,
  MAX_PDF_PAGES: 10,
  PUBLIC_BUDGET_MS: 20000,
  FIX_CHECK_BUDGET_MS: 5000,
  // Size caps on a setup
  MAX_GROUPS: 80,
  MAX_PEOPLE: 150,
  MAX_PLACES: 80,
  MAX_ACTIVITIES: 600,
  MAX_SESSIONS_PER_WEEK: 2000,
  MAX_RULES: 200,
};
