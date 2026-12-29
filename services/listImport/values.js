// services/listImport/values.js
//
// Reading what a school wrote in a grade, gender or role cell. Pure. These
// readers come first; the model only fills in what they can't read, and the
// admin can change either.

const { GRADE_VALUES, GENDER_VALUES } = require('../import/studentImportTarget');

const ROLE_VALUES = Object.freeze(['TEACHER', 'ADMIN']);

/** Lower case, no accents, no odd spaces: "  Prénom " -> "prenom". */
const plain = (text) => String(text ?? '').normalize('NFKD').replace(/[\p{M}\p{Cf}]/gu, '').toLowerCase().replace(/\s+/g, ' ').trim();

const NUMBER_WORDS = Object.freeze({
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10, eleven: 11, twelve: 12,
  first: 1, second: 2, third: 3, fourth: 4, fifth: 5, sixth: 6, seventh: 7, eighth: 8, ninth: 9, tenth: 10, eleventh: 11, twelfth: 12,
});
const JK = /^(?:jk|jr\.? ?k(?:indergarten|g)?|junior (?:k|kg|kindergarten)|kg ?1|k1|maternelle)(?![a-z0-9])/;
const SK = /^(?:sk|sr\.? ?k(?:indergarten|g)?|senior (?:k|kg|kindergarten)|kg ?2|k2|jardin(?: d.enfants)?)(?![a-z0-9])/;
const BEFORE_KINDERGARTEN = /^(?:pre[ -]?k(?:g|indergarten)?|pre[ -]?school|nursery|toddlers?|infants?|daycare|pk)(?![a-z])/;
const GRADE_WORD = /^(?:grade|grades|gr\.?|g|year|yr\.?|level|class|niveau|annee)[ .:#-]*(?=\d|[a-z])/;

const NOTHING = Object.freeze({ grade: null, section: null, outside: false });

/** What follows the grade: "A", "- B", "(Boys)", "Section C". undefined when it means something else. */
function sectionOf(rest, spelledOut) {
  const text = rest.replace(/[()[\]]/g, ' ').replace(/^[\s\-–—/:,.]+|[\s\-–—/:,.]+$/g, '').replace(/^(?:section|sec\.?|room|class)\s+/i, '').trim();
  if (!text) return null;
  if (/^(?:jk|sk|kg?)$/i.test(text)) return undefined; // "JK/SK" is a split class
  if (/^\p{L}$/u.test(text)) return text.toUpperCase();
  // "Grade 4 Boys" says it is a grade; "4 boxes" doesn't.
  return (spelledOut || /^(?:boys|girls)$/i.test(text)) && /^[\p{L}' ]{1,20}$/u.test(text) ? text : undefined;
}

/**
 * One grade cell. -> { grade: 'JK'|'SK'|'1'..'8'|null, section: string|null, outside: boolean }
 * outside: it clearly means a grade SchoolMule doesn't cover (9 to 12, or
 * before JK). A split class ("4/5") or a bare "Kindergarten" is neither: null.
 */
function readGrade(raw) {
  const typed = String(raw ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/\s+/g, ' ').trim();
  const text = plain(typed);
  if (!text || text.length > 60) return NOTHING;
  if (BEFORE_KINDERGARTEN.test(text)) return { ...NOTHING, outside: true };

  const rest = text.replace(GRADE_WORD, '');
  const spelledOut = rest !== text;
  // The section keeps the capitals it was typed with; both texts end alike unless accents were dropped.
  const tail = (length) => (typed.length === text.length ? typed : text).slice(text.length - length);

  for (const [grade, pattern] of [['JK', JK], ['SK', SK]]) {
    const hit = pattern.exec(rest);
    if (!hit) continue;
    const section = sectionOf(tail(rest.length - hit[0].length), true);
    return section === undefined ? NOTHING : { grade, section, outside: false };
  }

  const number = /^(\d{1,2})(?:\.0+)?(?:st|nd|rd|th|re|ere|eme|e)?(?!\d)(?: (?:grade|annee))?/.exec(rest);
  const inWords = /^([a-z]+)(?: grade)?(?![a-z])/.exec(rest);
  const n = number ? Number(number[1]) : NUMBER_WORDS[inWords?.[1]];
  if (!n || n > 12) return NOTHING;
  const after = tail(rest.length - (number || inWords)[0].length);
  const section = sectionOf(after, spelledOut || !number || / (?:grade|annee)$/.test(number[0]));
  if (section === undefined) return NOTHING;
  return n > 8 ? { grade: null, section, outside: true } : { grade: String(n), section, outside: false };
}

/**
 * "F", "Girl", "Fille" -> 'female'; "M", "Boy", "Garçon" -> 'male'; anything else null.
 * G is a girl beside B and a garçon beside F, so it is read only with the
 * column's other values at hand.
 */
function readGender(raw, column = []) {
  const text = plain(raw).replace(/[.]/g, '');
  if (text === 'g') {
    const has = (letter) => column.some((other) => plain(other).replace(/[.]/g, '') === letter);
    if (has('b') === has('f')) return null;
    return has('b') ? 'female' : 'male';
  }
  if (/^(?:f|female|girls?|woman|fille|feminin|femme)$/.test(text)) return 'female';
  if (/^(?:m|male|boys?|b|man|garcon|masculin|homme)$/.test(text)) return 'male';
  return null;
}

// An ADMIN account opens the whole school, so only a title that says so gives
// one. A secretary or a registrar is the admin's own call.
const ADMIN_TITLE = /^(?:(?:school |system |super )?admin(?:istrator|istration)?|(?:assistant |vice[ -]?|deputy |co[ -]?)?principal|vp|head of school|headmaster|headmistress|head ?teacher|(?:assistant |deputy |executive )?director|directeur|directrice)$/;
const TEACHER_TITLE = /teacher|\bteaching\b|educator|instructor|enseignante?|professeure?|\bece\b|\bdece\b|\bta\b|\bea\b|assistant|librarian|tutor|coach/;

/** A staff list's role cell -> 'ADMIN' | 'TEACHER' | null (not known; an empty cell means TEACHER when the staff are made). */
function readRole(raw) {
  const text = plain(raw).replace(/\s*[(/,].*$/, '').trim();
  if (ADMIN_TITLE.test(text)) return 'ADMIN';
  if (/admin|office|secretar/.test(text)) return null;
  return TEACHER_TITLE.test(text) ? 'TEACHER' : null;
}

// Each takes the cell and the different values of its column.
const READERS = Object.freeze({ grade: (raw) => readGrade(raw).grade, gender: readGender, role: readRole });
const ALLOWED = Object.freeze({ grade: GRADE_VALUES, gender: GENDER_VALUES, role: ROLE_VALUES });

/** "Test, Amina" -> { firstName: 'Amina', lastName: 'Test', name: 'Amina Test' }; "Amina Test" the same, split at the last space. */
function readPersonName(raw) {
  const text = String(raw ?? '').replace(/\s+/g, ' ').trim();
  const comma = /^([^,]+),\s*([^,]+)$/.exec(text);
  if (comma) return { firstName: comma[2].trim(), lastName: comma[1].trim(), name: `${comma[2].trim()} ${comma[1].trim()}` };
  const at = text.lastIndexOf(' ');
  return at < 0 ? { firstName: text, lastName: '', name: text } : { firstName: text.slice(0, at), lastName: text.slice(at + 1), name: text };
}

const SUBJECT_WORDS = new Set(('math maths mathematics numeracy science sciences english french arabic spanish quran qur koran hifz islamic islam studies study religion religious '
  + 'bible social history geography language languages arts art visual music drama dance physical education ed phys pe gym health computer computers coding technology tech ict '
  + 'stem robotics reading writing literacy spelling grammar library homeroom core kindergarten civics francais mathematiques musique sciences').split(' '));
const SMALL_WORDS = new Set(['and', 'the', 'of', 'a', 'an', 'et', 'grade', 'gr', 'junior', 'senior', 'intermediate', 'primary', 'class']);
const PLAIN_ANSWERS = /^(?:g|y|n|yes|no|oui|non|true|false|active|inactive|full[ -]?time|part[ -]?time|office|secretary|registrar|custodian|kindergarten|k|kg)$/;

function isSubject(text) {
  const words = plain(text).replace(/['’.]/g, '').split(/[^a-z0-9]+/).filter(Boolean);
  return words.some((w) => SUBJECT_WORDS.has(w)) && words.every((w) => SUBJECT_WORDS.has(w) || SMALL_WORDS.has(w) || /^\d{1,2}[a-z]?$|^[a-f]$/.test(w));
}

/** Is any word of this one that grades, subjects and jobs are written with? */
const hasListWord = (raw) => plain(raw).split(/[^a-z]+/).some((w) => SUBJECT_WORDS.has(w) || SMALL_WORDS.has(w)) || TEACHER_TITLE.test(plain(raw)) || /admin|office|principal|director|secretar/.test(plain(raw));

/** "4A", "Grade 5", "JK Girls": a grade or a class code and nothing more ("Grade 4 Haddad" isn't). */
function isGradeCode(raw) {
  const { grade, section, outside } = readGrade(raw);
  return Boolean(grade || outside) && (!section || section.length === 1 || /^(?:boys|girls)$/i.test(section));
}

/** Is this one of the words lists are made of (a grade, gender, role, subject, yes or no) and so never a person? */
function isKnownValue(raw) {
  return isGradeCode(raw) || Boolean(readGender(raw) || readRole(raw)) || PLAIN_ANSWERS.test(plain(raw)) || isSubject(raw);
}

module.exports = { ROLE_VALUES, READERS, ALLOWED, plain, readGrade, readGender, readRole, readPersonName, isGradeCode, hasListWord, isKnownValue };
