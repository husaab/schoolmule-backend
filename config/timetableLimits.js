// Every limit of the timetable generator, in one place.
//
// Each LIMITS entry is a list of { scope, limit, windowSeconds }. One entry
// makes one counter key: <limitName>:<scope>:<id>, or
// <limitName>:<scope>@<windowSeconds>:<id> for a later entry on a scope
// already listed (an hour and a day start together at midnight, so each
// needs its own row). Scopes: ip, email,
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
  // "Change anything" asks the model too, so it has a cap for everyone (spec 9).
  revise: [
    { scope: 'ip', limit: 30, windowSeconds: HOUR },
    { scope: 'global', limit: 3000, windowSeconds: DAY },
  ],
  // The quick check is code only; its own budget, so checking never uses up changes.
  check: [{ scope: 'ip', limit: 120, windowSeconds: HOUR }],
  // Every code is an email we send: per address an hour and a day, and a
  // ceiling for everyone so a spread-out flood can't burn the sender.
  codeRequest: [
    { scope: 'email', limit: 5, windowSeconds: HOUR },
    { scope: 'email', limit: 10, windowSeconds: DAY },
    { scope: 'ip', limit: 20, windowSeconds: DAY },
    { scope: 'global', limit: 3000, windowSeconds: DAY },
  ],
  codeVerify: [{ scope: 'ip', limit: 30, windowSeconds: HOUR }],
  workspaceCreate: [{ scope: 'ip', limit: 5, windowSeconds: DAY }],
  // Reading, saving and deleting a free workspace (the token is checked first).
  workspace: [{ scope: 'workspace', limit: 600, windowSeconds: HOUR }],
  build: [
    { scope: 'workspace', limit: 20, windowSeconds: DAY },
    { scope: 'ip', limit: 40, windowSeconds: DAY },
    { scope: 'global', limit: 1500, windowSeconds: DAY },
  ],
  checkSwap: [{ scope: 'workspace', limit: 600, windowSeconds: HOUR }],
  // Downloads (PDF runs Puppeteer), per workspace, and a ceiling for everyone
  // so many workspaces can't add up to a flood; a share link's downloads
  // count here too. (At most two PDFs render at once: services/timetable/pdfSlots.js.)
  export: [
    { scope: 'workspace', limit: 60, windowSeconds: HOUR },
    { scope: 'global', limit: 2000, windowSeconds: DAY },
  ],
  // A share link, opened by anyone who has it: per address. A download from
  // it is per address and also the owning workspace's `export` above.
  shareView: [{ scope: 'ip', limit: 300, windowSeconds: HOUR }],
  shareExport: [{ scope: 'ip', limit: 30, windowSeconds: HOUR }],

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
  // Saving a whole setup into the planner (one transaction, up to 1 MB).
  appApplySetup: [{ scope: 'user', limit: 60, windowSeconds: HOUR }],
  // The existing in-app schedule export (runs Puppeteer).
  appExport: [{ scope: 'school', limit: 120, windowSeconds: HOUR }],
  // A person's own timetable as a PDF (runs Puppeteer), for any signed-in user.
  appMySchedulePdf: [{ scope: 'user', limit: 30, windowSeconds: HOUR }],
};

module.exports = {
  LIMITS,
  FREE_RUNS: 3,
  // Free workspaces (services/timetable/emailCode.js, workspaces.js)
  CODE_TTL_MINUTES: 10, // a 6-digit email code works this long
  CODE_MAX_ATTEMPTS: 5, // tries per code, right or wrong; then a new code is needed
  TOKEN_TTL_DAYS: 90, // a workspace token, from the sign-in that made it
  MAX_TEXT_CHARS: 8000,
  MAX_FILES: 3,
  MAX_FILE_BYTES: 10485760,
  MAX_PDF_PAGES: 10,
  // The reader (services/timetable/ai).
  MAX_FILE_TEXT_CHARS: 30000, // text read from all PDFs together, sent to the model
  SCANNED_PDF_MAX_CHARS: 200, // a PDF with less text than this is a scan: it goes to the model as a file
  MIN_TEXT_CHARS: 20, // pasted text shorter than this (spaces aside) isn't worth a model call
  MAX_INSTRUCTION_CHARS: 1000, // a "Change anything" instruction
  MAX_REVISE_SETUP_CHARS: 200000, // a setup sent to revise or check, as JSON characters
  READ_TIMEOUT_MS: 60000, // one model call
  REVISE_TIMEOUT_MS: 30000,
  PDF_TIMEOUT_MS: 15000, // reading one PDF's text
  PDF_MAX_DECODED_BYTES: 50 * 1024 * 1024, // all of a PDF's compressed streams, opened
  PDF_READER_MEMORY_MB: 384, // the PDF reader process's RSS cap: past it, the process is killed
  PUBLIC_BUDGET_MS: 20000,
  // A build's own solve gets PUBLIC_BUDGET_MS, or what is left of
  // BUILD_DEADLINE_MS (grace included) when a change in words came first.
  // Under this, the build says it took too long, and counts nothing.
  MIN_BUILD_BUDGET_MS: 5000,
  FIX_CHECK_BUDGET_MS: 5000,
  EXPLAIN_BUDGET_MS: 8000, // asking why nothing fits, when the build's answer didn't say
  // The closest timetable when nothing fits: its own solve, never what the
  // build left over. 8 s is what the solver was measured at (65 overloaded
  // schools: 64 answers, 46 proved closest, the 18 largest the best found in
  // time), and the same as explain's, so the two end together when both run.
  // Under CLOSEST_MIN_BUDGET_MS a big school's model takes most of the time
  // just to build, so it isn't asked for.
  CLOSEST_BUDGET_MS: 8000,
  CLOSEST_MIN_BUDGET_MS: 3000,
  // The public solver client waits this long past a call's budget before it gives up (solverClient.js).
  SOLVER_GRACE_MS: 5000,
  // A build's reply is out by this long after it began, under the proxy's 60 s:
  // no solver call after the build's own (explain, a fix check, the closest
  // timetable) starts unless its answer, grace included, is due by then.
  BUILD_DEADLINE_MS: 50000,
  // The same for an in-app generate that found nothing (the planner's
  // generate has no reply deadline of its own): no fix check starts unless
  // its answer, grace included, is due this long after the generate began.
  APP_FIX_DEADLINE_MS: 45000,
  // Size caps on a setup
  MAX_GROUPS: 80,
  MAX_PEOPLE: 150,
  MAX_PLACES: 80,
  MAX_ACTIVITIES: 600,
  MAX_PEOPLE_PER_ACTIVITY: 20, // the people one lesson (or the round robin) can choose from
  MAX_SESSIONS_PER_WEEK: 2000,
  MAX_RULES: 200,
};
