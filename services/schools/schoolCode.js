// services/schools/schoolCode.js
//
// A school's code is its label in the Postgres `school` enum and the key every
// table, file path and sign-in uses. It is made from the name once, when the
// school is created, and never changes (enum labels can't be renamed safely or
// dropped). The web's signup slug is the code in lowercase
// (/signup/greenhillislamicschool); schools.slug is the separate kebab-case
// slug of the public registration forms.

// Letters and digits only: `ALTER TYPE ... ADD VALUE` can't take a bind
// parameter, so the code is checked against this before it is ever written
// into SQL.
const CODE_RE = /^[A-Z][A-Z0-9]{2,39}$/;
const NAME_MIN = 2;
const NAME_MAX = 120;

// Accents fold to their letter ("École" -> "ECOLE") before everything that
// isn't A-Z or 0-9 is dropped.
const fold = (s) => String(s ?? '').normalize('NFKD').replace(/[̀-ͯ]/g, '');

/** "Greenhill Islamic School" -> "GREENHILLISLAMICSCHOOL" (at most 40 characters). */
function codeFromName(name) {
  return fold(name).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 40);
}

/** "Greenhill Islamic School" -> "greenhill-islamic-school" (registration-forms slug). */
function slugFromName(name) {
  return fold(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 90);
}

/** The trimmed name, or null when it is too short or too long to be a school's name. */
function cleanSchoolName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(/\s+/g, ' ').trim();
  return name.length >= NAME_MIN && name.length <= NAME_MAX ? name : null;
}

const isSchoolCode = (code) => typeof code === 'string' && CODE_RE.test(code);

// A school's public pages (registration forms, its schedule, its shop) live
// at /<slug> on the website, so a slug must never be a top-level path the
// website serves itself: that page would hide the school's. Kept in step with
// the web (schoolmule): WEBSITE_SECTIONS in src/lib/publicRoutes.ts, the
// top-level folders of src/app (the (prelogin), (public) and (user) groups
// included), and the folders of public/.
const RESERVED_SLUGS = new Set([
  // WEBSITE_SECTIONS
  'for', 'about', 'product', 'demo', 'contact', 'privacy', 'terms', 'delete-account', 'bell',
  'timetable-generator', 'timetable',
  // Other public pages
  'pay', 'signup', 'login', 'forgot-password', 'reset-password', 'verify-email', 'verify-email-token',
  'email-login', 'school-approval', 'student-invite', 'forbidden',
  // Signed-in pages
  'admin-panel', 'analytics', 'attendance', 'classes', 'contact-us', 'dashboard', 'finance', 'gradebook',
  'media-library', 'messages', 'my-attendance', 'my-meetings', 'my-schedule', 'observe', 'parent', 'qr',
  'report-cards', 'reports', 'school-schedule', 'settings', 'staff-attendance', 'student', 'student-views',
  'students', 'support', 'whats-new',
  // The web's own routes and files
  'api', '_next',
  'avatars', 'badges', 'bells', 'certificate-fonts', 'class-banners', 'class-icons', 'email', 'images', 'logo',
  'marketing', 'report-assets', 'report-fonts', 'schools', 'videos',
]);
const isReservedSlug = (slug) => RESERVED_SLUGS.has(String(slug ?? '').toLowerCase());

module.exports = { CODE_RE, NAME_MIN, NAME_MAX, RESERVED_SLUGS, codeFromName, slugFromName, cleanSchoolName, isSchoolCode, isReservedSlug };
