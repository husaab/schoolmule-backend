// services/listImport/profile.js
//
// What a column holds, worked out here from its cells: for the admin's screen
// ("142 filled, email addresses"), for the heading rules when there is no AI
// (suggest.js), and to judge the model's answer by (a phone column is no grade).
//
//   type      what most of it looks like: email | phone | date | number | postal_code | text
//   filled    how many cells hold something; distinct: how many different ones
//   holds     what most of its rows read as: role | grade | gender | subject | salutation | code (A, B1, Blue)
//   long      true for a column of long numbers: health cards or OENs, never a grade

const { plain, readGrade, readGender, readRole } = require('./values');

const MAX_READ_AS = 60; // a column of more different values than this is no grade, gender or subject
const MOSTLY = 0.7; // of its filled rows
const MAX_READ_CHARS = 200; // anything longer is just text

/** One line of ordinary characters: full-width digits, invisible marks and odd dashes made plain. */
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Pd}\u2212]/gu, '-').replace(/[\s\p{Cc}]+/gu, ' ').trim();

/** Text cut to a length, never inside a character: half an emoji is nothing Postgres will keep. */
const clip = (text, length) => String(text ?? '').slice(0, length).replace(/[\ud800-\udbff]$/, '').toWellFormed();

// ── Details ───

const MONTH = '(?:jan(?:uary|v|vier)?|f[eé]b(?:ruary)?|f[eé]v(?:r|rier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|june?|juin|july?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sept?(?:ember|embre)?|oct(?:ober|obre)?|nov(?:ember|embre)?|d[eé]c(?:ember|embre)?)';
const NTH = '(?:st|nd|rd|th|er)?';
const JOIN = '[\\s.,\\-/_]{0,3}';
// Six digits or more with anything but letters between them: phones, health cards, OENs, birth dates.
const LONG_NUMBER = /\p{N}(?:[^\p{L}\p{N}]{0,4}\p{N}){5,}/u;
const DETAILS = [
  /@/,
  LONG_NUMBER,
  new RegExp(`(?<!\\p{L})(?:\\p{N}{1,4}${NTH}${JOIN}(?:of\\s|de\\s)?${MONTH}|${MONTH}${JOIN}\\p{N}{1,4})(?!\\p{L})`, 'iu'),
  /\p{N}{1,4}\s?[/.-]\s?\p{N}{1,2}\s?[/.-]\s?\p{N}{1,4}/u,
  /[A-Z]\p{N}[A-Z][\s-]{0,2}\p{N}[A-Z]\p{N}/iu,
];
/** Does this hold an email, a date, a postal code or a long number? Then it is somebody's, and no heading. `text` is flat(). */
const isDetail = (text) => text.length > MAX_READ_CHARS || DETAILS.some((part) => part.test(text));

// ── What a value is ───

const EMAIL = /^[^\s@,;<>]{1,80}@[^\s@,;<>]{1,80}\.[^\s@,;<>]{1,30}$/;
const POSTAL = /^[A-Z]\d[A-Z][\s-]{0,2}\d[A-Z]\d$/i;
const DATE = new RegExp(`^(?:\\d{4}\\s?[-/.]\\s?\\d{1,2}\\s?[-/.]\\s?\\d{1,2}(?:[T ][\\d:.Z+ -]{4,20})?|\\d{1,2}\\s?[-/.]\\s?\\d{1,2}\\s?[-/.]\\s?(?:\\d{4}|\\d{2})|(?:19|20)\\d\\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])|\\d{1,4}${NTH}${JOIN}${MONTH}${JOIN}(?:\\d{2,4})?|${MONTH}${JOIN}\\d{1,2}${NTH}(?:${JOIN}\\d{2,4})?)$`, 'iu');
const NUMBER = /^#?\s?\d[\d\s.,-]*(?:[A-Z]{2})?$/;
const PHONE = /^(?:\+?1[\s.-]{0,3})?(?:\(?[2-9]\d\d\)?[\s./-]{0,3}[2-9]\d\d[\s.-]{0,3}\d{4}|[2-9]\d\d[\s.-]\d{4})(?:\s?(?:x|ext\.?|#)\s?\d{1,6})?$|^\+\d[\d\s().-]{7,20}$/i;

const every = (text, pattern) => text.split(/\s*[;,|]\s*|\s+[/&]\s+|\s+(?:or|and)\s+/i).filter(Boolean).every((part) => pattern.test(part));

/** One value's type. */
function typeOf(raw) {
  const text = flat(raw);
  if (!text || text.length > MAX_READ_CHARS) return 'text';
  if (every(text, EMAIL)) return 'email';
  if (POSTAL.test(text)) return 'postal_code';
  if (DATE.test(text)) return 'date';
  if (every(text, PHONE)) return 'phone';
  return NUMBER.test(text) ? 'number' : 'text';
}

// ── What a column holds ───

const KINDERGARTEN = /^(?:k|kg|kindergarten|maternelle)$/;
const oneGrade = (text) => { const { grade, outside } = readGrade(text); return grade !== null || outside || KINDERGARTEN.test(plain(text)); };
const JOB = /\b(?:admin\w*|office|secretary|secretaire|receptionist|registrar|clerk|bookkeeper|accountant|custodian|caretaker|janitor|counsell?or|nurse|supervisor|coordinator|driver|volunteer|imam|chaplain|dean)\b/;
const SUBJECT = new RegExp(`\\b(?:math(?:s|ematics|ematiques)?|numeracy|algebra|science|biology|chemistry|physics|technology|computers?|coding|robotics|english|language|literacy|reading|writing|spelling|grammar|phonics|library|drama|dance|music|musique|art|arts|gym|phys ?ed|physical education|health|social studies|history|histoire|geography|geographie|civics|business|french|francais|spanish|arabic|arabe|quran|qur.an|hifz|tajweed|seerah|fiqh|hadith|islamic|religio\\w*|hebrew|bible)\\b`);
// A job first: "Grade 4 Teacher" also begins like a grade.
const READS = {
  role: (text) => readRole(text) !== null || JOB.test(plain(text)),
  grade: (text) => oneGrade(text) || (/^[^/]+\/[^/]+$/.test(text) && text.split('/').every(oneGrade)), // "3/4" is a split class
  gender: (text) => readGender(text) !== null || /^g$/i.test(text),
  subject: (text) => SUBJECT.test(plain(text)),
  salutation: (text) => /^(?:mr|mrs|ms|miss|mx|dr|mme|mlle|m)\.?$/i.test(text),
  code: (text) => /^(?=.*\p{L})[\p{L}\p{N}]{1,4}$/u.test(text),
};

/** The profile of one column. `cells` are what stands under its heading, blank ones included. */
function profileColumn(cells) {
  const counts = new Map(); // value -> how often
  let filled = 0;
  for (const cell of cells) {
    const text = cell ? flat(cell) : '';
    if (!text) continue;
    filled += 1;
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  /** How many rows hold a value like this. */
  const rowsOf = (test) => { let rows = 0; for (const [text, n] of counts) if (test(text)) rows += n; return rows; };

  const types = new Map();
  for (const [text, n] of counts) { const t = typeOf(text); types.set(t, (types.get(t) || 0) + n); }
  const [top] = [...types].sort((a, b) => b[1] - a[1]);
  const type = top && top[1] >= filled * 0.6 ? top[0] : 'text';
  const profile = { type, filled, distinct: counts.size };
  if (!filled || (type !== 'text' && type !== 'number')) return profile;

  if (type === 'number' && rowsOf((text) => LONG_NUMBER.test(text)) >= filled * MOSTLY) return { ...profile, long: true };
  const holds = counts.size <= MAX_READ_AS && Object.keys(READS).find((name) => rowsOf(READS[name]) >= filled * MOSTLY);
  return holds ? { ...profile, holds } : profile;
}

module.exports = { flat, clip, isDetail, typeOf, profileColumn };
