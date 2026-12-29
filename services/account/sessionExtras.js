// services/account/sessionExtras.js
//
// The parts of a session payload (login, /auth/me, the view switch, an admin
// preview) read fresh on each call rather than kept in the token:
//   schoolName     the school's name as the schools table has it
//   schoolLogoUrl  the logo uploaded in Observe → Schools (null: the built-in
//                  file or an initial, which the client picks)
//   hasPassword    whether the person knows a password for this account
//                  (users.password_set_at); Settings offers "Set a password"
//                  when they don't (signed up or joined with Google/Apple).
//   schoolSlug     the end of the school's sign-up page address, /signup/<slug>
//   schoolTrialEndsAt  when its free trial ends; null for a school without one
//   schoolSetupOpen    the Get started checklist is open and this person is a
//                  full admin, who can use it (services/schoolSetup)
// Never fails a sign-in: on an error it answers the safe defaults.

const db = require('../../config/database');
const logger = require('../../logger');
const { logoUrlsFor } = require('../schools/brand');
const { SETUP_OPEN } = require('../schoolSetup/setup');

const selectExtras = `
  SELECT u.password_set_at IS NOT NULL AS has_password,
         s.name, s.logo_path, s.logo_email_path, s.last_updated_at, s.trial_ends_at,
         ${SETUP_OPEN} AND u.role = 'ADMIN' AND u.staff_role_id IS NULL AS setup_open
  FROM users u
  LEFT JOIN schools s ON s.school_code = u.school
  WHERE u.user_id = $1
`;

async function sessionExtras(user) {
  const schoolSlug = user.school ? String(user.school).toLowerCase() : null;
  const unknown = {
    schoolName: null, schoolLogoUrl: null, hasPassword: true, schoolSlug, schoolTrialEndsAt: null, schoolSetupOpen: false,
  };
  try {
    const { rows: [row] } = await db.query(selectExtras, [user.user_id]);
    if (!row) return unknown;
    return {
      schoolName: row.name || null,
      schoolLogoUrl: logoUrlsFor(row).logoUrl,
      hasPassword: row.has_password,
      schoolSlug,
      schoolTrialEndsAt: row.trial_ends_at?.toISOString() ?? null,
      schoolSetupOpen: Boolean(row.setup_open),
    };
  } catch (err) {
    logger.warn({ err, userId: user.user_id }, 'Session extras could not be read');
    return unknown;
  }
}

module.exports = { sessionExtras };
