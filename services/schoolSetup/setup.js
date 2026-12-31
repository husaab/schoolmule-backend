// services/schoolSetup/setup.js
//
// Setting up a school from the inside: what the Get started checklist shows,
// hiding it and bringing it back, and the QR code of the school's sign-up page.
// Every function takes the school's code, which is always the caller's own
// (controllers/schoolSetup.controller.js); null means there is no such school.

const db = require('../../config/database');
const { logoUrlsFor } = require('../schools/brand');
const { siteUrl, siteQr } = require('../../utils/siteQr');
const { listImportOn } = require('../listImport/rules');

/**
 * Is the checklist open at a school (alias `s`)? Only a school that made itself
 * has one, until its admins hide it. Null when there is no schools row.
 */
const SETUP_OPEN = "(s.origin = 'self_serve' AND s.setup_dismissed_at IS NULL)";

const signupPath = (code) => `/signup/${code.toLowerCase()}`;

// Students are kept as one row a school year, so a child who carries on into
// the next year is counted by their first row alone.
const selectSetup = `
  SELECT s.school_code::text AS code, s.name, s.origin, s.trial_ends_at, s.signup_listed,
         s.logo_path, s.logo_email_path, s.last_updated_at,
         s.signup_link_shared_at IS NOT NULL AS shared,
         ${SETUP_OPEN} AS open,
         (SELECT u.password_set_at IS NOT NULL FROM users u WHERE u.user_id = $2) AS has_password,
         (SELECT count(*) FROM students st
           WHERE st.school::text = s.school_code::text AND st.previous_student_id IS NULL)::int AS students,
         (SELECT count(*) FROM users u
           WHERE u.school = s.school_code AND u.role IN ('ADMIN', 'TEACHER') AND u.user_id <> $2 AND NOT u.is_archived)::int AS staff
  FROM schools s
  WHERE s.school_code::text = $1`;

/** GET /api/school-setup: the school's facts and how far it has got. `userId` is the person asking. */
async function getSetup(school, userId) {
  const { rows: [row] } = await db.query(selectSetup, [school, userId]);
  if (!row) return null;
  return {
    school: {
      code: row.code,
      name: row.name,
      linkName: row.code.toLowerCase(),
      signupUrl: `${siteUrl()}${signupPath(row.code)}`,
      logoUrl: logoUrlsFor(row).logoUrl,
      origin: row.origin,
      trialEndsAt: row.trial_ends_at,
      listed: row.signup_listed,
    },
    steps: {
      password: Boolean(row.has_password),
      students: row.students,
      staff: row.staff,
      shared: row.shared,
      logo: Boolean(row.logo_path),
    },
    open: row.open,
    features: { listImport: listImportOn() },
  };
}

/** Is the checklist open at this school? The part of schoolSetupOpen (sessionExtras) that is the school's. */
async function isSetupOpen(school) {
  const { rows: [row] } = await db.query(`SELECT ${SETUP_OPEN} AS open FROM schools s WHERE s.school_code::text = $1`, [school]);
  return Boolean(row?.open);
}

/** The sign-up link was copied, or its QR code or poster taken. The first time is the one kept. */
async function markShared(school) {
  const { rows: [row] } = await db.query(
    `UPDATE schools SET signup_link_shared_at = COALESCE(signup_link_shared_at, NOW())
     WHERE school_code::text = $1 RETURNING school_id`, [school]);
  return row ? { shared: true } : null;
}

/** Hide the checklist for the school's admins, or bring it back. -> whether it is open now */
async function setDismissed(school, dismissed) {
  const { rows: [row] } = await db.query(
    `UPDATE schools s SET setup_dismissed_at = CASE WHEN $2 THEN COALESCE(s.setup_dismissed_at, NOW()) END
     WHERE s.school_code::text = $1 RETURNING ${SETUP_OPEN} AS open`, [school, dismissed]);
  return row ? { open: row.open } : null;
}

/** GET /api/school-setup/signup-qr: { svg, url } of the school's sign-up page. */
const signupQr = (school) => siteQr(signupPath(school));

module.exports = { SETUP_OPEN, getSetup, isSetupOpen, markShared, setDismissed, signupQr };
