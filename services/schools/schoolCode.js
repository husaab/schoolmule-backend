// services/schools/schoolCode.js
//
// A school's code is its label in the Postgres `school` enum and the key every
// table, file path and sign-in uses. It is made from the name once, when the
// school is created, and never changes (enum labels can't be renamed safely or
// dropped). The web's signup slug is the code in lowercase
// (/signup/greenhillislamicschool); schools.slug is the separate kebab-case
// slug of the public registration forms.
//
// A founder who creates their own school picks the slug, called the link name;
// the code is then its upper case.

const crypto = require('crypto');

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
  return fold(name).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+/, '').slice(0, 90).replace(/-+$/, '');
}

// Invisible characters: zero-width spaces, the marks that turn text around, and
// fillers that count as letters but print as nothing (U+3164). Not the
// zero-width non-joiner and joiner: Arabic and Persian names use them.
const INVISIBLE = /(?![\u200C\u200D])[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const JOINERS = /[\u200C\u200D]/g;

/**
 * A typed name on one line, without invisible characters. Null when it isn't
 * text or holds a control character (a pasted tab or line break is only a space).
 */
function tidyName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();
  return /\p{Cc}/u.test(name) ? null : name;
}

/** The tidied name, or null when it isn't one a school can have (2 to 120 characters). */
function cleanSchoolName(raw) {
  const name = tidyName(raw) ?? '';
  return name.replace(JOINERS, '').length >= NAME_MIN && name.length <= NAME_MAX ? name : null;
}

/** What is left of a name when its capitals, accents, spaces, punctuation and anything invisible don't count. '' when nothing is. */
const nameKey = (name) => fold(name).toLowerCase().replace(/[^\p{L}\p{N}]|\p{Default_Ignorable_Code_Point}/gu, '');

const isSchoolCode = (code) => typeof code === 'string' && CODE_RE.test(code);

// ── Link names ──────────────────────────────────────────────

// CODE_RE in lower case.
const LINK_NAME_RE = /^[a-z][a-z0-9]{2,39}$/;
const LINK_NAME_MAX = 40;

// The first part of every address the website has, as it stands there. A school's
// public pages are at /<its link>/<a form> and /<its link>/shop: one called
// "finance" would send people to our page instead. Kept by hand, with the web's
// own lists beside it when a page is added:
//   schoolmule/src/lib/authRouting.ts    KNOWN_APP_ROUTES, WEBSITE_PATHS
//   schoolmule/src/lib/publicRoutes.ts   WEBSITE_SECTIONS
//   src/app/(public), the redirects of next.config, the folders of public/
const WEBSITE_SEGMENTS = [
  '_next', 'about', 'admin-panel', 'analytics', 'api', 'attendance', 'bell', 'billing', 'classes', 'contact', 'contact-us', 'dashboard', 'delete-account', 'demo', 'email-login', 'finance', 'for',
  'forbidden', 'forgot-password', 'get-started', 'gradebook', 'login', 'media-library', 'messages', 'my-attendance', 'my-meetings', 'my-schedule', 'observe', 'parent', 'pay', 'pricing', 'privacy',
  'product', 'qr', 'report-cards', 'reports', 'reset-password', 'school-approval', 'school-schedule', 'settings', 'signup', 'staff-attendance', 'start', 'student', 'student-invite', 'student-views',
  'students', 'support', 'terms', 'verify-email', 'verify-email-token', 'whats-new',
  // The free timetable generator: its page, and its shared timetables at /timetable/<link>.
  'timetable', 'timetable-generator',
  'book-a-demo', 'features', 'islamic-schools',
  'avatars', 'badges', 'bells', 'certificate-fonts', 'class-banners', 'class-icons', 'email', 'images', 'logo', 'marketing', 'report-assets', 'report-fonts', 'schools', 'videos',
];
// Words people would take for ours, though the website has no such page.
const OUR_WORDS = [
  'SCHOOLMULE', 'SCHOOL', 'ADMIN', 'ADMINS', 'APP', 'WWW', 'MAIL', 'NEW', 'SIGNIN', 'LOGOUT', 'TEACHER', 'TEACHERS', 'PARENTS', 'STAFF', 'HELP', 'TEST', 'NULL', 'UNDEFINED', 'PUBLIC',
];
/**
 * What no new school can have as its code or link name. Without hyphens, which a
 * link name can't have: the forms' address of a school (schools.js, uniqueSlug)
 * can, and is compared without its own.
 */
const RESERVED_CODES = new Set([...OUR_WORDS, ...WEBSITE_SEGMENTS.map((segment) => segment.toUpperCase().replace(/[^A-Z0-9]/g, ''))]);

/** A code or link name no founder can take: a word above, or anything starting with SCHOOLMULE. */
function isReservedCode(code) {
  const upper = String(code ?? '').toUpperCase();
  return RESERVED_CODES.has(upper) || upper.startsWith('SCHOOLMULE');
}

/**
 * The link name a school's name suggests: "Maple Grove Academy" -> "maplegroveacademy".
 * '' when the name has no Latin letters or digits; check it against
 * LINK_NAME_RE before using it ("1st Avenue School" starts with a digit).
 */
const linkNameFromName = (name) => codeFromName(name).toLowerCase();

// Letters that look like the ones in "SchoolMule": Cyrillic, then Greek, then
// the Latin and digits people swap in ("SchooIMule" with a capital i).
const LOOKALIKES = Object.fromEntries(Object.entries({
  S: '\u0405\u0455', C: '\u0421\u0441\u03F9\u03F2', H: '\u041D\u043D\u04BA\u04BB\u0397', O: '\u041E\u043E\u039F\u03BF\u03C30', L: '\u04C0\u04CF\u0406\u0399I1|', M: '\u041C\u043C\u039C\u03FA\u03FB', U: '\u03C5\u03BC', E: '\u0415\u0435\u0404\u0454\u0395\u03B5',
}).flatMap(([latin, others]) => [...others].map((letter) => [letter, latin])));
const unmask = (text) => String(text ?? '').replace(/./gsu, (letter) => LOOKALIKES[letter] ?? letter);

/**
 * Whether a school's name passes itself off as SchoolMule, however it is
 * spaced, capitalized or spelled with letters that only look like its own.
 */
const nameMentionsPlatform = (name) =>
  unmask(fold(unmask(name))).toUpperCase().replace(/[^A-Z]/g, '').includes('SCHOOLMULE');

// One word with Latin letters and Cyrillic or Greek ones is a disguise, not a
// name. A name all in one of them, or with a word in each, is fine.
const mixesAlphabets = (name) => name.replace(JOINERS, '').split(/[^\p{L}\p{M}]+/u)
  .some((word) => /\p{Script=Latin}/u.test(word) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(word));

/**
 * What is wrong with a cleaned name that a school gives itself, or null. The
 * platform owner names schools freely in Observe.
 */
function selfServeNameProblem(name) {
  if (nameMentionsPlatform(name)) return "Use your school's own name.";
  if (mixesAlphabets(name)) return 'Use one alphabet in each word.';
  return null;
}

/** Other link names to try when `base` is taken: base2 to base9, then two random two-digit endings. */
function suggestLinkNames(base) {
  const endings = ['2', '3', '4', '5', '6', '7', '8', '9'];
  while (endings.length < 10) {
    const ending = String(crypto.randomInt(10, 100));
    if (!endings.includes(ending)) endings.push(ending);
  }
  return endings
    .map((ending) => String(base ?? '').slice(0, LINK_NAME_MAX - ending.length) + ending)
    .filter((name) => LINK_NAME_RE.test(name));
}

module.exports = {
  CODE_RE,
  NAME_MIN,
  NAME_MAX,
  codeFromName,
  slugFromName,
  tidyName,
  cleanSchoolName,
  nameKey,
  isSchoolCode,
  LINK_NAME_RE,
  RESERVED_CODES,
  isReservedCode,
  linkNameFromName,
  nameMentionsPlatform,
  selfServeNameProblem,
  suggestLinkNames,
};
