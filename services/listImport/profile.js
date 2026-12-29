// services/listImport/profile.js
//
// The privacy boundary of the list import. The AI model may see a sheet's
// headings and, for each column, a profile made here; it never sees a row, and
// nothing in a profile may identify anyone:
//
//   type      what most of the column looks like: email | phone | date |
//             number | postal_code | text
//   filled    how many cells hold something; distinct: how many different ones
//   values    the different values as typed. Only for a column of categories
//             (grades, genders, subjects, roles): 12 different ones or fewer,
//             in the order of how common they are and never of the rows.
//   shapes    for any other text, up to three examples with every letter
//             turned into a or A and every digit into 9 ("Aaaaa Aaaaaa")
//
// Anything that looks like an email, a phone number, a date, a postal code, a
// health card or any number of six digits or more is never sent, not even its
// shape, wherever it stands: alone, in a sentence, in a heading, in a file name.
//
// "12 different values or fewer" would also be true of the names in a small
// school's list, or a handful of medical notes. So a column whose heading says
// it is about people, health, addresses or remarks is only ever masked (but for
// a grade under "Homeroom", which can't be a person), and
// under a heading that says nothing a value goes as typed only when it is a
// word lists are made of, or repeats down the column and isn't shaped like a name.

const { plain, isKnownValue, isGradeCode, hasListWord } = require('./values');

const MAX_CATEGORIES = 12;
const MAX_SHAPES = 3;
const MAX_SHAPE_CHARS = 40;
const MAX_TYPED_CHARS = 40; // a longer value is a sentence, not a category
const MAX_READ_CHARS = 200; // anything longer is never looked into, and never sent
const MAX_TEXT_CHARS = 120; // a heading, sheet or file name
const HIDDEN = '[hidden]';

/** One line of ordinary characters: full-width digits and invisible marks are how a number slips past a pattern. */
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\s\p{Cc}]+/gu, ' ').trim();

// ── What is private ───

const MONTH = '(?:jan(?:uary|v|vier)?|f[eé]b(?:ruary)?|f[eé]v(?:r|rier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|june?|juin|july?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sept?(?:ember|embre)?|oct(?:ober|obre)?|nov(?:ember|embre)?|d[eé]c(?:ember|embre)?)';
const NTH = '(?:st|nd|rd|th|er)?';
const JOIN = '[\\s.,\\-–/_]{0,3}';

// Each finds the private part of a longer text; scrub() takes it out.
const PRIVATE_PARTS = [
  // An email address, or the pieces around a stray @; then one with the @ or the dots spelled out; then any web address.
  /[^\s,;<>()[\]]{0,80}@[^\s,;<>()[\]]{0,80}/gu,
  /[\p{L}\p{N}._+-]{1,64}\s?(?:[([{]\s?at\s?[)\]}]|\sat\s)\s?[\p{L}\p{N}._-]{1,64}(?:\s?(?:[([{]\s?dot\s?[)\]}]|\sdot\s)\s?[\p{L}\p{N}-]{1,20}){0,3}/giu,
  /[\p{L}\p{N}_-]{1,64}(?:\.[\p{L}\p{N}_-]{1,64}){0,4}\.(?:com|ca|org|net|edu|gov|test|example|fr|uk)(?![\p{L}\p{N}])/giu,
  // A date with its month in words, then one in figures.
  new RegExp(`(?<!\\p{L})(?:\\p{N}{1,4}${NTH}${JOIN}(?:of\\s|de\\s)?${MONTH}(?:${JOIN}\\p{N}{1,4}${NTH}){0,2}|${MONTH}(?:${JOIN}\\p{N}{1,4}${NTH}){1,2})(?!\\p{L})`, 'giu'),
  /\p{N}{1,4}\s?[/.\-–]\s?\p{N}{1,2}\s?[/.\-–]\s?\p{N}{1,4}/gu,
  // A postal code.
  /[A-Z]\p{N}[A-Z][\s-]{0,2}\p{N}[A-Z]\p{N}/giu,
  // Six digits or more, however they are spaced: phones with their extension, health cards, OENs, any long number.
  /[+(]{0,2}\p{N}(?:[\s().,\-–—−/+:·•*#_|]{0,4}\p{N}){5,}(?:\s?(?:x|ext\.?)\s?\p{N}{1,6})?/giu,
];

/** Does this hold a contact detail, a date, a postal code or a long number anywhere in it? */
function isPrivate(raw) {
  const text = flat(raw);
  return text.length > MAX_READ_CHARS || PRIVATE_PARTS.some((part) => { part.lastIndex = 0; return part.test(text); });
}

// "2026-2027" and "26/27" on a list name the school year, and nobody.
const SCHOOL_YEAR = /(?<![\d/.\-–]\s?)(?:20)?(\d\d)\s?[-–/]\s?(?:20)?(\d\d)(?!\s?[\d/.\-–]\s?\d|\d)/g;
const withoutSchoolYear = (text) => text.replace(SCHOOL_YEAR, (all, from, to) => (Number(to) === Number(from) + 1 ? ' ' : all));

/** A heading, sheet name or file name as it may be sent: as typed, with any private part taken out. */
function scrub(raw) {
  const text = flat(raw);
  const short = text.length > MAX_TEXT_CHARS ? `${text.slice(0, MAX_TEXT_CHARS)}…` : text;
  if (!isPrivate(withoutSchoolYear(short))) return short;
  const cleaned = PRIVATE_PARTS.reduce((left, part) => left.replace(part, HIDDEN), short).slice(0, MAX_TEXT_CHARS);
  return isPrivate(cleaned) ? HIDDEN : cleaned;
}

// ── What a value is ───

const EMAIL = /^[^\s@,;<>]{1,80}@[^\s@,;<>]{1,80}\.[^\s@,;<>]{1,30}$/;
const POSTAL = /^[A-Z]\d[A-Z][\s-]{0,2}\d[A-Z]\d$/i;
const DATE = new RegExp(`^(?:\\d{4}\\s?[-/.]\\s?\\d{1,2}\\s?[-/.]\\s?\\d{1,2}(?:[T ][\\d:.Z+ -]{4,20})?|\\d{1,2}\\s?[-/.]\\s?\\d{1,2}\\s?[-/.]\\s?(?:\\d{4}|\\d{2})|(?:19|20)\\d\\d(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\\d|3[01])|\\d{1,4}${NTH}${JOIN}${MONTH}${JOIN}(?:\\d{2,4})?|${MONTH}${JOIN}\\d{1,2}${NTH}(?:${JOIN}\\d{2,4})?)$`, 'iu');
const NUMBER = /^#?\s?\d[\d\s.,-]*(?:[\s-]?[A-Z]{2})?$/;
const PHONE = /^(?:\+?1[\s.-]{0,3})?(?:\(?[2-9]\d\d\)?[\s./–-]{0,3}[2-9]\d\d[\s.–-]{0,3}\d{4}|[2-9]\d\d[\s.–-]\d{4})(?:\s?(?:x|ext\.?|#)\s?\d{1,6})?$|^\+\d[\d\s().-]{7,20}$/i;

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

/** "Amina Test-4b" -> "Aaaaa Aaaa-9a". */
function shapeOf(raw) {
  let shape = '';
  let length = 0;
  for (const ch of flat(raw).normalize('NFC')) {
    if (/\p{M}/u.test(ch)) continue;
    if (length === MAX_SHAPE_CHARS) return `${shape}…`;
    if (/\p{Lu}|\p{Lt}/u.test(ch)) shape += 'A';
    else if (/\p{L}/u.test(ch)) shape += 'a';
    else if (/\p{N}/u.test(ch)) shape += '9';
    else shape += /[ .,'’‘"()&/#+:;_*!\-–—]/.test(ch) ? ch : '?';
    length += 1;
  }
  return shape;
}

// ── What a heading says about its column ───

const words = (list) => new Set(list.split(' '));
const PERSONAL = /\b(?:medical|medications?|medicines?|allerg\w*|health|conditions?|diagnos\w*|iep|custody|concerns?|needs|accommodations?|notes?|comments?|remarks?|details?|descriptions?|reasons?|emergency|address\w*|adresse|street|rue|city|ville|town|postal|dob|born|birth\w*|naissance|age|passwords?|sin|oen|cards?|phones?|telephone|tel|cell|mobile|emails?|mail|courriel)\b/;
const PEOPLE = words('name names nom prenom surname student students child children pupil learner parent parents guardian guardians mother father mom dad mum mere pere family famille teacher teachers instructor educator enseignant enseignante staff employee faculty contact contacts principal homeroom advisor adviser coach supervisor sibling siblings brother sister relative by username login person people');
const CATEGORY = words('grade grades gr level niveau annee class classe gender sex sexe role position job title subject subjects matiere course courses division department program programme section status term semester type group room block stream language');
const NAMES_A_THING = words('name names nom title code'); // "Course name" is the course, "Student name" the student

/** 'personal' (health, birth, address, phone, email, remarks) | 'people' | 'category' | 'unknown' */
function headingSays(heading) {
  if (!heading) return 'unknown';
  const text = plain(heading).replace(/['’]s\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
  if (PERSONAL.test(text)) return 'personal';
  const said = text.replace(/ (?:of|de|du) .*$/, '').split(' ').filter((w) => PEOPLE.has(w) || CATEGORY.has(w));
  const all = text.split(' ');
  const last = said[said.length - 1];
  if (last && NAMES_A_THING.has(last)) return all.some((w) => CATEGORY.has(w) && !NAMES_A_THING.has(w)) || all.join(' ') === 'title' || /\bjob title\b/.test(text) ? 'category' : 'people';
  if (last) return CATEGORY.has(last) ? 'category' : 'people';
  return all.some((w) => PEOPLE.has(w)) ? 'people' : 'unknown';
}

const HONORIFIC = /(?:^|[^\p{L}])(?:mr|mrs|ms|miss|mme|mlle|m\.|dr|prof|sr|br|sister|brother|imam|sheikh|shaykh|ustadh\w*|ustaz\w*|father|rev)\.?\s+\p{L}/iu;
const STREET = /^\d{1,5}(?:\s?-\s?\d{1,5})?[a-z]?,?\s.*\b(?:street|st|road|rd|avenue|ave|drive|dr|lane|ln|court|crt|ct|crescent|cres|boulevard|blvd|way|place|pl|terrace|trail|circle|parkway|highway|hwy)\b|^\d{1,5}[a-z]?,?\s(?:rue|chemin|avenue|boulevard)\b/i;
const NAME_SHAPED = /^\p{Lu}[\p{L}'’.-]*,?(?:\s+\p{Lu}[\p{L}'’.-]*){1,3}$/u;

/** "Amina Test", "Test, Amina", "Ms. Test": what a person's name looks like. */
const looksLikeName = (text) => NAME_SHAPED.test(text) || HONORIFIC.test(text);

/** The profile of one column, safe to send. `values` are its cells under the heading, blank ones included. */
function profileColumn(heading, cells) {
  const counts = new Map(); // value -> how often
  let filled = 0;
  for (const cell of cells) {
    const text = flat(cell);
    if (!text) continue;
    filled += 1;
    counts.set(text, (counts.get(text) || 0) + 1);
  }
  const distinct = counts.size;

  const types = new Map();
  for (const [text, n] of counts) { const t = typeOf(text); types.set(t, (types.get(t) || 0) + n); }
  const [top] = [...types].sort((a, b) => b[1] - a[1]);
  const type = top && top[1] >= filled * 0.6 ? top[0] : 'text';
  const profile = { type, filled, distinct };
  if (type !== 'text' && type !== 'number') return profile;

  const byCount = [...counts].filter(([text]) => !isPrivate(text))
    .sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
  const says = headingSays(heading);
  const repeats = filled >= distinct * 3;
  const asTyped = ([text, n]) => {
    if (distinct > MAX_CATEGORIES || says === 'personal' || text.length > MAX_TYPED_CHARS) return false;
    if (isGradeCode(text)) return true; // also under "Homeroom", which may hold 4A as well as a teacher
    if (says === 'people' || HONORIFIC.test(text) || STREET.test(text)) return false;
    if (isKnownValue(text)) return true;
    // "Class" may hold a teacher's full name; "Social Skills" has a word of ours in it.
    if (NAME_SHAPED.test(text) && !hasListWord(text)) return false;
    return says === 'category' || (Boolean(heading) && repeats && n > 1 && text.split(' ').length <= 4);
  };

  const values = byCount.filter(asTyped).map(([text]) => text);
  if (values.length) return { ...profile, values };

  const shapes = new Map();
  for (const [text, n] of byCount) { const s = shapeOf(text); shapes.set(s, (shapes.get(s) || 0) + n); }
  const examples = [...shapes].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, MAX_SHAPES).map(([s]) => s);
  return examples.length ? { ...profile, shapes: examples } : profile;
}

module.exports = { MAX_CATEGORIES, flat, isPrivate, scrub, withoutSchoolYear, typeOf, shapeOf, looksLikeName, profileColumn };
