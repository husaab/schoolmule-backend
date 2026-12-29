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

// Invisible characters: zero-width spaces, and the marks that turn text around.
// Not the zero-width non-joiner and joiner: Arabic and Persian names use them.
const INVISIBLE = /(?![\u200C\u200D])\p{Cf}/gu;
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

const isSchoolCode = (code) => typeof code === 'string' && CODE_RE.test(code);

// ── Link names ──────────────────────────────────────────────

// CODE_RE in lower case.
const LINK_NAME_RE = /^[a-z][a-z0-9]{2,39}$/;
const LINK_NAME_MAX = 40;

// Words the website and SchoolMule itself use: a founder can't take one.
const RESERVED_CODES = new Set([
  'SCHOOLMULE', 'SCHOOL', 'SCHOOLS', 'ADMIN', 'ADMINS', 'API', 'APP', 'WWW', 'MAIL', 'NEW', 'START', 'GETSTARTED',
  'SIGNUP', 'SIGNIN', 'LOGIN', 'LOGOUT', 'STUDENT', 'STUDENTS', 'TEACHER', 'TEACHERS', 'PARENT', 'PARENTS', 'STAFF',
  'DEMO', 'SUPPORT', 'HELP', 'CONTACT', 'ABOUT', 'PRODUCT', 'PRIVACY', 'TERMS', 'BILLING', 'PRICING', 'TEST', 'NULL',
  'UNDEFINED', 'OBSERVE', 'SETTINGS', 'DASHBOARD', 'PUBLIC',
]);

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

/** Whether a school's name passes itself off as SchoolMule, however it is spaced or capitalized. */
const nameMentionsPlatform = (name) => fold(name).toUpperCase().replace(/[^A-Z]/g, '').includes('SCHOOLMULE');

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
  isSchoolCode,
  LINK_NAME_RE,
  RESERVED_CODES,
  isReservedCode,
  linkNameFromName,
  nameMentionsPlatform,
  suggestLinkNames,
};
