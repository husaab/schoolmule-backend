// services/schools/signupActivity.js
//
// Observe → Schools, "Sign-ups": how many people began starting a school on the
// website this week, how far they got, and the latest of them.

const db = require('../../config/database');

const RECENT = 30;

const selectCounts = `
  SELECT count(*)::int AS started, count(verified_at)::int AS proven, count(completed_at)::int AS created
  FROM school_signups WHERE created_at > NOW() - interval '7 days'
`;

const selectRecent = `
  SELECT email, full_name, method, school_code, heard_from, came_from, created_at,
         CASE WHEN completed_at IS NOT NULL THEN 'created'
              WHEN verified_at IS NOT NULL THEN 'proven'
              WHEN has_account THEN 'has_account'
              ELSE 'code_sent' END AS state
  FROM school_signups ORDER BY created_at DESC LIMIT ${RECENT}
`;

/**
 * `last7Days` follows the sign-ups begun in the last 7 days. `state`:
 * 'code_sent' | 'has_account' (the address already had an account) | 'proven' | 'created'.
 * `heardFrom` and `cameFrom` (schoolSignup/source.js) are known once the school is made, when given.
 */
async function signupActivity() {
  const [{ rows: [last7Days] }, { rows }] = await Promise.all([db.query(selectCounts), db.query(selectRecent)]);
  return {
    counts: { last7Days },
    recent: rows.map((r) => ({
      email: r.email,
      fullName: r.full_name,
      method: r.method,
      state: r.state,
      schoolCode: r.school_code,
      heardFrom: r.heard_from,
      cameFrom: r.came_from,
      createdAt: r.created_at,
    })),
  };
}

module.exports = { signupActivity };
