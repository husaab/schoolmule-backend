// services/schools/lastAdmin.js
//
// A school that made itself always keeps one administrator who can run it:
// deleting, archiving or changing the last one is refused with 409 LAST_ADMIN.
// SchoolMule's owner set up every other school and looks after its admins, so
// nothing changes for those.
//
// "Can run it" is a full administrator (no restricted access role), not
// archived, who has got in: they set a password, signed in at least once, or
// made the school. An invitation nobody took up doesn't count.

const db = require('../../config/database');
const { SchoolError } = require('./schools');
const { standingOf } = require('./standing');

// `u` a users row, `s` its school.
const RUNS_IT = `(u.role = 'ADMIN' AND NOT u.is_archived AND u.staff_role_id IS NULL
  AND (u.password <> '!' OR u.last_login_at IS NOT NULL OR u.user_id = s.created_by_user_id))`;

// The school's row is locked until the caller's transaction ends, so two admins
// can't each leave because the other is still there. No row: this account isn't
// one the rule protects. $1 user_id
const lockSchool = `
  SELECT s.school_id
  FROM users u JOIN schools s ON s.school_code = u.school
  WHERE u.user_id = $1 AND s.origin = 'self_serve' AND ${RUNS_IT}
  FOR NO KEY UPDATE OF s`;

// $1 school_id, $2 user_id
const selectAnother = `
  SELECT 1 FROM users u JOIN schools s ON s.school_code = u.school
  WHERE s.school_id = $1 AND u.user_id <> $2 AND ${RUNS_IT} LIMIT 1`;

/**
 * Call inside the transaction that takes this account out of its school's
 * administrators, before any other statement in it.
 * @throws {SchoolError} 409 LAST_ADMIN
 */
async function assertNotLastAdmin(client, userId) {
  const { rows: [school] } = await client.query(lockSchool, [userId]);
  if (!school) return;
  const { rows: others } = await client.query(selectAnother, [school.school_id, userId]);
  if (others.length) return;
  throw new SchoolError(409, 'LAST_ADMIN', "You're the only admin at this school. Add another admin first, or contact SchoolMule to close the school.");
}

/**
 * Runs `work(client)`, the statement that takes an account out of its school's
 * administrators, unless it is the last one. At a school SchoolMule's owner
 * made, `work` simply runs.
 */
async function keepingAnAdmin({ school, userId }, work) {
  if ((await standingOf(school)).origin !== 'self_serve') return work(db);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await assertNotLastAdmin(client, userId);
    const out = await work(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** Answers a LAST_ADMIN refusal; false when `error` is anything else. */
function refusedLastAdmin(res, error) {
  if (error.code !== 'LAST_ADMIN') return false;
  res.status(error.status).json({ success: false, status: 'failed', code: error.code, message: error.message });
  return true;
}

module.exports = { assertNotLastAdmin, keepingAnAdmin, refusedLastAdmin };
