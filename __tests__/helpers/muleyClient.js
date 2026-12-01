// Muley's clients say they show the AI notice (X-Muley-Client), and people
// accept it before their first question. Tests about other things start with
// every account in the test database having read it, in both views;
// assistant.notice.test.js is where the notice itself is tested.
const { NOTICE_VERSIONS } = require('../../services/assistant/notice');

const MULEY_CLIENT = Object.freeze({ 'X-Muley-Client': '2' });

async function acceptNoticeForAll(pool) {
  await pool.query(
    `INSERT INTO assistant_notice_acceptances (user_id, view, notice_version)
     SELECT u.user_id, v.view, CASE v.view WHEN 'STAFF' THEN $1::int ELSE $2::int END
     FROM users u CROSS JOIN (VALUES ('STAFF'), ('PARENT')) AS v(view)
     ON CONFLICT DO NOTHING`,
    [NOTICE_VERSIONS.STAFF, NOTICE_VERSIONS.PARENT],
  );
}

// authenticatedRequest's default token (a full administrator) has no users
// row unless a test adds one; the notice is stored against the account.
async function addDefaultAdmin(pool) {
  await pool.query(
    `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
     VALUES ('550e8400-e29b-41d4-a716-446655440000', 'admin@test.com', 'Test Admin', 'x', 'Test', 'Admin', 'ALHAADIACADEMY', 'ADMIN', true, true)
     ON CONFLICT (user_id) DO NOTHING`,
  );
}

module.exports = { MULEY_CLIENT, acceptNoticeForAll, addDefaultAdmin };
