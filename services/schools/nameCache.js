// services/schools/nameCache.js
//
// Every school's name, held in memory so utils/schoolUtils.getSchoolName can
// stay synchronous: about 20 email senders call it while they build a message.
// Read from the schools table when the process starts and every minute after;
// creating, renaming or deleting a school changes it here at once. Another server
// catches up within the minute. While it is empty (tests, a script, a database
// that is away) getSchoolName falls back to its built-in names.

const logger = require('../../logger');

const REFRESH_MS = 60_000;
let names = new Map(); // code -> name
let changes = 0; // counts set(), remove() and clear()
let timer = null;

/** The school's name, or undefined when it isn't known here. */
const lookup = (code) => names.get(code);

function set(code, name) {
  names.set(code, name);
  changes += 1;
}

function remove(code) {
  names.delete(code);
  changes += 1;
}

function clear() {
  names = new Map();
  changes += 1;
}

/** Read every school's name again. Never rejects: on a failure the names it has stay. */
async function warm() {
  // Required here, not at the top: config/database connects when it is loaded,
  // and the email templates that need a name must load without a database.
  const db = require('../../config/database');
  const before = changes;
  try {
    const { rows } = await db.query('SELECT school_code::text AS code, name FROM schools');
    // A school made, renamed or deleted while this ran is newer than what was read. The next read has it.
    if (changes === before) names = new Map(rows.map((r) => [r.code, r.name]));
  } catch (err) {
    logger.warn({ err }, 'School names could not be read; keeping the ones in memory');
  }
}

/** Read the names now and every minute from here on. Does nothing under Jest. */
function start() {
  if (timer || process.env.JEST_WORKER_ID) return;
  timer = setInterval(warm, REFRESH_MS);
  timer.unref();
  warm();
}

module.exports = { warm, start, lookup, set, remove, clear };
