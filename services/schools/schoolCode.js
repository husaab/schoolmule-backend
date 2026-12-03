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

module.exports = { CODE_RE, NAME_MIN, NAME_MAX, codeFromName, slugFromName, cleanSchoolName, isSchoolCode };
