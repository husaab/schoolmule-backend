// Rate limit counters in Postgres, so they survive a restart and are shared by
// every process. One row per (key, fixed window). Windows are aligned:
//   window_start = floor(now / windowSeconds) * windowSeconds
// and computed in SQL from now(), so app clocks never matter.

const db = require('../../config/database');
const logger = require('../../logger');

// One atomic statement. A refused call (count + cost would pass the limit)
// matches no row, so it never raises the count.
const CONSUME_SQL = `
  WITH w AS (
    SELECT to_timestamp(floor(extract(epoch FROM now()) / $3::double precision) * $3::double precision) AS ws
  )
  INSERT INTO timetable_limit_counters AS c (key, window_start, count)
  SELECT $1, w.ws, $4::int FROM w WHERE $4::int <= $2::int
  ON CONFLICT (key, window_start) DO UPDATE
    SET count = c.count + $4::int
    WHERE c.count + $4::int <= $2::int
  RETURNING c.count,
            c.window_start,
            ceil(extract(epoch FROM (c.window_start + $3::double precision * interval '1 second' - now())))::int AS retry_after`;

// Seconds until the current window ends (used when a call was refused).
const RETRY_SQL = `
  SELECT GREATEST(1, ceil($1::double precision
    - mod(extract(epoch FROM now())::numeric, $1::numeric)::double precision))::int AS retry_after`;

const REFUND_SQL = `
  UPDATE timetable_limit_counters
     SET count = GREATEST(count - $3::int, 0)
   WHERE key = $1 AND window_start = $2`;

const CLEANUP_SQL = `
  DELETE FROM timetable_limit_counters
   WHERE window_start < now() - interval '2 days'`;
// Windows are at most a day long, so a window that started over 2 days ago
// ended over a day ago.

const CLEANUP_EVERY_MS = 60 * 1000;
let lastCleanup = 0;

function cleanupSometimes() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_EVERY_MS) return;
  lastCleanup = now;
  Promise.resolve()
    .then(() => db.query(CLEANUP_SQL))
    .catch((err) => logger.warn({ err }, 'Timetable limit clean-up failed'));
}

/**
 * Count one use (or `cost` uses) against a key.
 * @returns {Promise<{ok:boolean, remaining:number, retryAfterSeconds:number, windowStart:(Date|null)}>}
 * Throws if the database fails; callers decide whether to fail open or closed.
 */
async function consume(key, { limit, windowSeconds }, { cost = 1 } = {}) {
  cleanupSometimes();
  const { rows } = await db.query(CONSUME_SQL, [key, limit, windowSeconds, cost]);
  if (rows.length > 0) {
    const row = rows[0];
    return {
      ok: true,
      remaining: Math.max(0, limit - row.count),
      retryAfterSeconds: 0,
      windowStart: row.window_start,
    };
  }
  const retry = await db.query(RETRY_SQL, [windowSeconds]);
  return {
    ok: false,
    remaining: 0,
    retryAfterSeconds: Math.max(1, retry.rows[0]?.retry_after || windowSeconds),
    windowStart: null,
  };
}

/** Give back a successful consume (when a later check in the same request refused). */
async function refund(key, windowStart, cost = 1) {
  await db.query(REFUND_SQL, [key, windowStart, cost]);
}

/** "Try again in 12 minutes." Whole sentence: "You've hit the limit for now. Try again in 12 minutes." */
function retryMessage(seconds) {
  const s = Math.max(1, Math.ceil(Number(seconds) || 0));
  let when;
  if (s < 3600) {
    const m = Math.ceil(s / 60);
    when = `Try again in ${m} ${m === 1 ? 'minute' : 'minutes'}.`;
  } else if (s < 86400) {
    const h = Math.ceil(s / 3600);
    when = `Try again in ${h} ${h === 1 ? 'hour' : 'hours'}.`;
  } else {
    when = 'Try again tomorrow.';
  }
  return `You've hit the limit for now. ${when}`;
}

/** Test hook: let the next call clean up again. */
function _resetCleanupClock() {
  lastCleanup = 0;
}

module.exports = { consume, refund, retryMessage, _resetCleanupClock };
