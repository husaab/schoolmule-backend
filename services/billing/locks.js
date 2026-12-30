// services/billing/locks.js
//
// One request at a time opens a school's payment page, on any server: a row of
// billing_locks per school, with whose it is and when it runs out. Taking,
// keeping and letting go are one short statement each, so no connection is held
// while Stripe is asked, and nothing depends on two statements reaching the same
// one: behind a connection pooler they may not. A server that dies leaves a row
// that runs out by itself.

const { randomUUID } = require('crypto');
const db = require('../../config/database');

// Longer than the longest wait between two keeps (checkout.js): four questions to Stripe, 15 seconds each.
const TTL_SECONDS = 90;

const take = `
  INSERT INTO billing_locks (school, holder, expires_at) VALUES ($1, $2, NOW() + make_interval(secs => $3))
  ON CONFLICT (school) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
    WHERE billing_locks.expires_at <= NOW()
  RETURNING school`;
const keep = 'UPDATE billing_locks SET expires_at = NOW() + make_interval(secs => $3) WHERE school = $1 AND holder = $2 RETURNING school';
const letGo = 'DELETE FROM billing_locks WHERE school = $1 AND holder = $2';

/**
 * Run `work(stillMine)` while no other request of this school is at it; refused,
 * not queued, when one is, unless `waitMs` says how long to try. `stillMine` is for just before anything that must not
 * happen twice: it throws too when the lock ran out and somebody else has it.
 * @template T
 * @param {string} code
 * @param {() => Error} busy what to throw
 * @param {(stillMine: () => Promise<void>) => Promise<T>} work
 * @param {{ waitMs?: number }} [options]
 * @returns {Promise<T>}
 */
async function withSchoolLock(code, busy, work, { waitMs = 0 } = {}) {
  const holder = randomUUID();
  const mine = async (sql) => (await db.query(sql, [code, holder, TTL_SECONDS])).rows.length > 0;
  const hold = async (sql) => { if (!(await mine(sql))) throw busy(); };
  for (const until = Date.now() + waitMs; !(await mine(take));) {
    if (Date.now() >= until) throw busy();
    await new Promise((resolve) => { setTimeout(resolve, 400); });
  }
  try {
    return await work(() => hold(keep));
  } finally {
    // Not let go of (the database is away): it runs out.
    await db.query(letGo, [code, holder]).catch(() => {});
  }
}

module.exports = { withSchoolLock, TTL_SECONDS };
