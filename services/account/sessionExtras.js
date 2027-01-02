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
//   schoolTrialEndsAt  when its free trial ends; null for a school without one,
//                  and with BILLING on also for one that pays or was let off
//   schoolSetupOpen    the Get started checklist is open and this person is a
//                  full admin, who can use it (services/schoolSetup)
//   schoolReportWording  how its built-in reports are worded, 'neutral' or
//                  'islamic' (services/schools/reportWording.js); left out when
//                  it can't be read, and the client keeps what it had
//   schoolBilling  { state, ownerSet, daysLeft, until, lastDay, ending, firstChargeOn,
//                  readOnlyFrom, cancelledBeforeStart, chooseAgainFrom } of the
//                  school's plan, for the banners (services/billing/state.js);
//                  null while BILLING is off and for a school billing never touches.
//                  For a founder school that billing was started for: only to its
//                  full admins, or to everybody once it is read-only
//   highSchool     { topGrade: '9'..'12', credits } where the school has high school
//                  grades (services/secondary); null for a JK to Grade 8 school
// Never fails a sign-in: on an error it answers the safe defaults.

const db = require('../../config/database');
const logger = require('../../logger');
const { logoUrlsFor } = require('../schools/brand');
const { SETUP_OPEN } = require('../schoolSetup/setup');
const { withBillingColumns } = require('../billing/columns');
const { billingOn } = require('../billing/rules');
const { sessionView } = require('../billing/billing');
const { sessionView: highSchoolView } = require('../secondary/creditAuthority');

const selectExtras = (columns) => `
  SELECT u.password_set_at IS NOT NULL AS has_password,
         s.name, s.logo_path, s.logo_email_path, s.last_updated_at, s.report_wording, ${columns},
         u.role = 'ADMIN' AND u.staff_role_id IS NULL AS full_admin,
         ${SETUP_OPEN} AND u.role = 'ADMIN' AND u.staff_role_id IS NULL AS setup_open
  FROM users u
  LEFT JOIN schools s ON s.school_code = u.school
  WHERE u.user_id = $1
`;

// Paying, late or not: its trial is behind it.
const PAST_TRIAL = new Set(['active', 'past_due']);

async function sessionExtras(user) {
  const schoolSlug = user.school ? String(user.school).toLowerCase() : null;
  const unknown = {
    schoolName: null, schoolLogoUrl: null, hasPassword: true, schoolSlug, schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null, highSchool: null,
  };
  try {
    const { rows: [row] } = await withBillingColumns(({ state }) => db.query(selectExtras(state), [user.user_id]));
    if (!row) return unknown;
    const schoolBilling = billingOn() ? sessionView(row, { fullAdmin: row.full_admin }) : null;
    const showTrial = !billingOn() || (schoolBilling && !schoolBilling.ownerSet && !PAST_TRIAL.has(schoolBilling.state));
    return {
      schoolName: row.name || null,
      schoolLogoUrl: logoUrlsFor(row).logoUrl,
      hasPassword: row.has_password,
      schoolSlug,
      schoolTrialEndsAt: (showTrial && row.trial_ends_at?.toISOString()) || null,
      schoolSetupOpen: Boolean(row.setup_open),
      ...(row.report_wording ? { schoolReportWording: row.report_wording } : {}),
      schoolBilling,
      highSchool: user.school ? await highSchoolView(user.school) : null,
    };
  } catch (err) {
    logger.warn({ err, userId: user.user_id }, 'Session extras could not be read');
    return unknown;
  }
}

module.exports = { sessionExtras };
