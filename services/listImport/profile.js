// services/listImport/profile.js
//
// The privacy boundary of the list import. The AI model never sees a row; it
// sees, for each column, a profile made here, and every string in it is one of
// two things:
//
//   a word of ours   vocabulary.js: "Grade 4", "Teacher", "Math"
//   a shape          every letter as a or A, every digit as 9: "Aaaaa Aaaaaa"
//
//   type      what most of the column looks like: email | phone | date |
//             number | postal_code | text
//   filled    how many cells hold something; distinct: how many different ones
//   values    the different values that are ours, the commonest first and never
//             in the order of the rows. Only under a heading about a category
//             (vocabulary.js categoryOf), only that category's words, and only
//             when 5 rows or more are filled and 7 in 10 of them hold one.
//   shapes    for every other column, up to three examples
//
// What looks like an email, a phone number, a date, a postal code, a health
// card or any number of six digits or more isn't even sent as a shape.

const {
  VALUES, alsoAName, isGradeForm, SALUTATIONS, fold, HEADING_WORDS, HEADING_ALSO_NAMES, HEALTH, NOUNS, PERSON_WORDS, SAYS_SOMETHING,
} = require('./vocabulary');

const MAX_CATEGORIES = 12;
const MAX_READ_AS = 60; // a column of more different values than this is no category
const MIN_ROWS = 5; // fewer than this is a family, not a category
const MOSTLY = 0.7; // of the filled rows, before any value goes as typed
const MAX_SHAPES = 3;
const MAX_SHAPE_CHARS = 40;
const MAX_READ_CHARS = 200; // anything longer is never looked into, and never sent
const MAX_LABEL_CHARS = 80;
const MAX_LABEL_WORDS = 5;

/** One line of ordinary characters: full-width digits, invisible marks and odd dashes are how a number slips past a pattern. */
const flat = (text) => String(text ?? '').normalize('NFKC').replace(/\p{Cf}/gu, '').replace(/[\p{Pd}\u2212]/gu, '-').replace(/[\s\p{Cc}]+/gu, ' ').trim();

// ── What isn't sent even as a shape ───

const MONTH = '(?:jan(?:uary|v|vier)?|f[eé]b(?:ruary)?|f[eé]v(?:r|rier)?|mar(?:ch|s)?|apr(?:il)?|avr(?:il)?|may|mai|june?|juin|july?|juil(?:let)?|aug(?:ust)?|ao[uû]t|sept?(?:ember|embre)?|oct(?:ober|obre)?|nov(?:ember|embre)?|d[eé]c(?:ember|embre)?)';
const NTH = '(?:st|nd|rd|th|er)?';
const JOIN = '[\\s.,\\-/_]{0,3}';
// Six digits or more with anything but letters between them: phones, health cards, OENs, birth dates.
const LONG_NUMBER = /\p{N}(?:[^\p{L}\p{N}]{0,4}\p{N}){5,}/gu;
const PRIVATE = [
  /@/,
  new RegExp(LONG_NUMBER.source, 'u'),
  new RegExp(`(?<!\\p{L})(?:\\p{N}{1,4}${NTH}${JOIN}(?:of\\s|de\\s)?${MONTH}|${MONTH}${JOIN}\\p{N}{1,4})(?!\\p{L})`, 'iu'),
  /\p{N}{1,4}\s?[/.-]\s?\p{N}{1,2}\s?[/.-]\s?\p{N}{1,4}/u,
  /[A-Z]\p{N}[A-Z][\s-]{0,2}\p{N}[A-Z]\p{N}/iu,
];

/** Does this hold an email, a date, a postal code or a long number anywhere in it? `text` is already flat(). */
const isPrivate = (text) => text.length > MAX_READ_CHARS || PRIVATE.some((part) => part.test(text));

// ── Shapes ───

const maskChar = (ch) => {
  if (/\p{M}/u.test(ch)) return '';
  if (/\p{Lu}|\p{Lt}/u.test(ch)) return 'A';
  if (/\p{L}/u.test(ch)) return 'a';
  if (/\p{N}/u.test(ch)) return '9';
  return /[ .,'"()&/#+:;_*!-]/.test(ch) ? ch : '?';
};

/** "Amina Test-4b" -> "Aaaaa Aaaa-9a". */
function shapeOf(raw) {
  const chars = [...flat(raw).normalize('NFC')];
  return chars.slice(0, MAX_SHAPE_CHARS).map(maskChar).join('') + (chars.length > MAX_SHAPE_CHARS ? '…' : '');
}

// "D.O.B.", "E-mail" and "M/F" are one word each, when nothing is written on to them.
const TOGETHER = "d\\.o\\.b\\.?(?!\\p{L})|(?<!\\p{L})e-mails?(?!\\p{L})|(?<!\\p{L})[mfbg]/[mfbg](?!\\p{L})";
const PIECES = new RegExp(`${TOGETHER}|\\p{L}+|\\p{N}+|[^\\p{L}\\p{N}]+`, 'giu');
const ONE_WORD = new RegExp(`^(?:${TOGETHER})$`, 'iu');
const DATE_FORMAT = /\(?\b[dmy]{2,4}[-/. ][dmy]{2,4}[-/. ][dmy]{2,4}\b\)?/i; // "(yyyy-mm-dd)"
const NUMBER_SIGN = /(\b(?:phone|cell|mobile|tel|telephone|card|id|student|room|contact)\s)no\b\.?/i; // "Phone No."

const mask = (text) => [...text].map(maskChar).join('');
// "2026-2027" and "26/27" beside a heading name the school year, and nobody.
const SCHOOL_YEAR = /(?<![\d/.-]\s?)(?:20)?(\d\d)\s?[-/]\s?(?:20)?(\d\d)(?!\s?[\d/.-]\s?\d|\d)/g;
const withoutSchoolYear = (text, instead = ' ') => text.replace(SCHOOL_YEAR, (all, from, to) => (Number(to) === Number(from) + 1 ? instead : all));
const HAS_LONG_NUMBER = new RegExp(LONG_NUMBER.source, 'u');
/** Letters as they are written together, taken apart at a capital: "studentFirstName" -> student, First, Name. */
const camel = (piece) => (HEADING_WORDS.has(fold(piece)) ? [piece] : piece.split(/(?<=\p{Ll})(?=\p{Lu})/u));

/** A label as its words: [{ text, letters, known }], or null when none of it may be shown. */
function readLabel(raw, strict) {
  const text = flat(raw).slice(0, MAX_LABEL_CHARS + 1);
  if (!text || text.length > MAX_LABEL_CHARS) return null;
  const pieces = (text.match(PIECES) || []).flatMap((piece) => {
    if (ONE_WORD.test(piece)) return [{ text: piece, letters: true, known: true, word: 'email' }];
    if (!/^\p{L}/u.test(piece)) return [{ text: piece, letters: false }];
    return camel(piece).map((part) => ({ text: part, letters: true, known: HEADING_WORDS.has(fold(part)), word: fold(part) }));
  });
  const said = pieces.filter((p) => p.letters);
  const counted = flat(raw).replace(DATE_FORMAT, '').match(/\p{L}+/gu) || [];
  const statement = (flat(raw).replace(NUMBER_SIGN, '$1').match(/\p{L}+/gu) || []).some((w) => SAYS_SOMETHING.has(fold(w)));
  if (statement || counted.length > MAX_LABEL_WORDS) return null;

  const known = said.filter((p) => p.known).map((p) => p.word);
  const unknown = said.length - known.length - (DATE_FORMAT.test(text) ? 3 : 0);
  const sound = known.filter((w) => NOUNS.has(w) && !HEADING_ALSO_NAMES.has(w)); // a column noun that is nobody's name
  if (known.some((w) => HEALTH.has(w)) && (unknown > 0 || known.some((w) => PERSON_WORDS.has(w)))) return null;
  if (unknown > 0 || strict) return sound.length ? pieces : null;
  return known.some((w) => NOUNS.has(w) || HEADING_ALSO_NAMES.has(w)) ? pieces : null;
}

/** Is this cell what a column can be called, in our own words? */
const isColumnLabel = (raw) => { const text = withoutSchoolYear(flat(raw)); return !HAS_LONG_NUMBER.test(text) && readLabel(text, false) !== null; };

/** Any label as nothing but its shape. */
const hideLabel = (raw) => mask(flat(raw).slice(0, MAX_LABEL_CHARS).replace(LONG_NUMBER, '#'));

/**
 * A heading or a tab's name as it may be sent. When it is what a column can be
 * called, our own words are as typed, and the 1 or 2 of "Parent 1"; all else
 * is a shape. A statement, a name or a whole sentence is only ever a shape.
 * @param {{ strict?: boolean }} [how]  strict: a tab, which has no row of headings around it to vouch for it
 */
function maskLabel(raw, { strict = false } = {}) {
  const text = withoutSchoolYear(flat(raw), '#');
  const pieces = HAS_LONG_NUMBER.test(text) ? null : readLabel(text, strict);
  if (!pieces) return hideLabel(raw);
  let whose = false; // the last word is somebody who may be numbered
  return pieces.map((piece) => {
    if (piece.letters) { whose = PERSON_WORDS.has(piece.word); return piece.known ? piece.text : mask(piece.text); }
    if (/^\p{N}/u.test(piece.text)) { const mine = whose && /^[12]$/.test(piece.text); whose = false; return mine ? piece.text : mask(piece.text); }
    return mask(piece.text);
  }).join('');
}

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

const byCount = (a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1);

/** Which category most rows of a column hold, by our own reading. For the mapping rules here: it is never sent. */
function holdsMostly(counts, filled) {
  const readings = { grade: isGradeForm, gender: VALUES.gender, subject: VALUES.subject, salutation: (text) => SALUTATIONS.has(fold(text)), role: VALUES.role };
  return Object.keys(readings).find((name) => {
    let rows = 0;
    for (const [text, n] of counts) if (readings[name](text)) rows += n;
    return filled > 0 && rows >= filled * MOSTLY;
  }) ?? null;
}

/**
 * The profile of one column. `cells` are what stands under its heading, blank
 * ones included; `category` what the heading says it is about, or null.
 * `holds` is for this server only (mapper.buildQuestion doesn't send it).
 */
function profileColumn(cells, category = null) {
  const counts = new Map(); // value -> how often
  let filled = 0;
  for (const cell of cells) {
    if (!cell) continue;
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
  const holds = distinct <= MAX_READ_AS && (type === 'text' || type === 'number') ? holdsMostly(counts, filled) : null;
  const profile = { type, filled, distinct, ...(holds ? { holds } : {}) };
  if (type !== 'text' && type !== 'number') return profile;

  if (category && filled >= MIN_ROWS && distinct <= MAX_CATEGORIES) {
    const ours = [...counts].filter(([text]) => VALUES[category](text)).sort(byCount);
    const rows = ours.reduce((sum, [, n]) => sum + n, 0);
    if (rows >= filled * MOSTLY && ours.some(([text]) => !alsoAName(text))) return { ...profile, values: ours.map(([text]) => text) };
  }

  const shapes = new Map();
  for (const [text, n] of counts) if (!isPrivate(text)) { const s = shapeOf(text); shapes.set(s, (shapes.get(s) || 0) + n); }
  const examples = [...shapes].sort(byCount).slice(0, MAX_SHAPES).map(([s]) => s);
  return examples.length ? { ...profile, shapes: examples } : profile;
}

module.exports = { MAX_CATEGORIES, MIN_ROWS, flat, isPrivate, typeOf, shapeOf, maskLabel, hideLabel, isColumnLabel, withoutSchoolYear, profileColumn };
