// services/listImport/profile.js
//
// The privacy boundary of the list import. The AI model never sees a row; it
// sees, for each column, a profile made here, and every string in it is one of
// two things:
//
//   a word of ours   vocabulary.js, word for word: "Grade 4", "Teacher", "Math"
//   a shape          every letter as a or A, every digit as 9: "Aaaaa Aaaaaa"
//
//   type      what most of the column looks like: email | phone | date |
//             number | postal_code | text
//   filled    how many cells hold something; distinct: how many different ones
//   values    the different values that are ours, for a column that is mostly
//             made of them (12 different ones or fewer), the commonest first and
//             never in the order of the rows
//   shapes    for any other text, up to three examples
//
// What looks like an email, a phone number, a date, a postal code, a health
// card or any number of six digits or more isn't even sent as a shape. The
// heading has no say in any of this: "Class" may well hold children's names.

const { inVocabulary, alsoAName, HEADING_WORDS, fold } = require('./vocabulary');

const MAX_CATEGORIES = 12;
const MOSTLY = 0.7; // of a column's different values, before any of them goes as typed
const MAX_SHAPES = 3;
const MAX_SHAPE_CHARS = 40;
const MAX_READ_CHARS = 200; // anything longer is never looked into, and never sent
const MAX_LABEL_CHARS = 120;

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

// "D.O.B.", "E-mail" and "M/F" are one word each.
const PIECES = /d\.o\.b\.?|e-mails?|(?<!\p{L})[mfbg]\/[mfbg](?!\p{L})|\p{L}+|\p{N}+|[^\p{L}\p{N}]+/giu;
const mask = (text) => [...text].map(maskChar).join('');
const maskWord = (word) => (HEADING_WORDS.has(fold(word)) ? word : mask(word));

/**
 * A heading or a tab's name as it may be sent: our own words as typed, and 1 or
 * 2 ("Parent 1"); every other word as its shape; a long number as "#".
 */
function maskLabel(raw) {
  const text = flat(raw).slice(0, MAX_LABEL_CHARS).replace(LONG_NUMBER, '#');
  return (text.match(PIECES) || []).map((piece) => {
    if (/^(?:d\.o\.b\.?|e-mails?|[mfbg]\/[mfbg])$/i.test(piece) || /^[12]$/.test(piece)) return piece;
    if (!/^\p{L}+$/u.test(piece)) return mask(piece);
    // "studentFirstName", as an export writes it, is three words.
    return HEADING_WORDS.has(fold(piece)) ? piece : piece.split(/(?<=\p{Ll})(?=\p{Lu})/u).map(maskWord).join('');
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

/** The profile of one column, safe to send. `cells` are what stands under its heading, blank ones included. */
function profileColumn(cells) {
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
  const profile = { type, filled, distinct };
  if (type !== 'text' && type !== 'number') return profile;

  if (distinct <= MAX_CATEGORIES) {
    const ours = [...counts].filter(([text]) => inVocabulary(text)).sort(byCount).map(([text]) => text);
    if (ours.length >= distinct * MOSTLY && ours.some((text) => !alsoAName(text))) return { ...profile, values: ours };
  }

  const shapes = new Map();
  for (const [text, n] of counts) if (!isPrivate(text)) { const s = shapeOf(text); shapes.set(s, (shapes.get(s) || 0) + n); }
  const examples = [...shapes].sort(byCount).slice(0, MAX_SHAPES).map(([s]) => s);
  return examples.length ? { ...profile, shapes: examples } : profile;
}

module.exports = { MAX_CATEGORIES, flat, isPrivate, typeOf, shapeOf, maskLabel, profileColumn };
