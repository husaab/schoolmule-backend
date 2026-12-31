// services/listImport/headings.js
//
// Which row of a sheet holds the headings, and the columns under it. Pure.
//
// A row is the headings only when at least two of its cells read like headings;
// a list that starts straight away with people has none (0). The rows above it
// aren't brought in, so a lower row is never preferred over one that would do
// when there are records between them, and how many rows were skipped is told.

const { plain } = require('./values');
const { isDetail, flat, profileColumn } = require('./profile');

const LOOK_AT = 20; // non-blank rows from the top
const MAX_HEADING_CHARS = 80;

const words = (list) => new Set(list.split(' '));
const KEYS = words('name names first last middle surname given family legal preferred full student students child children pupil learner kid grade grades gr level class classes homeroom room section '
  + 'gender sex dob birth birthdate birthday born date oen health card medical allergy allergies medication notes note comments address street city town province postal code zip '
  + 'email emails mail phone phones telephone tel cell mobile number contact contacts emergency parent parents guardian guardians mother father mom dad mum caregiver relationship '
  + 'teacher teachers instructor subject subjects course courses staff employee role position job title department status id term semester period block time day days start end '
  + 'username login division sec stream groupe program language school year author isbn copies quantity qty item price total barcode type location description category '
  + 'nom prenom prenoms courriel telephone adresse niveau annee classe matiere cours enseignant enseignante sexe genre naissance mere pere poste ville');
const FILLERS = words("s the of and or a an in for to at no yes if any their your de du la le l et home work main own current new primary secondary optional required yyyy mm dd mmm");
// In a cell, these say something about a child, which is no heading: "Lives with father", "No contact with mother".
const SAYS_SOMETHING = words('no not never none without with only lives live living has have had is are was were be been does do did done can cannot may might must should will would need needs needed see call calls ask pick picks picked allowed '
  + 'authorized authorised unauthorized custody condition conditions diagnosed to from until till if when because due after before pas sans avec chez vit habite est ont ne jamais seulement si quand garde interdit');
// "2026-2027" and "26/27" beside a heading name the school year.
const SCHOOL_YEAR = /(?<![\d/.-]\s?)(?:20)?(\d\d)\s?[-/]\s?(?:20)?(\d\d)(?!\s?[\d/.-]\s?\d|\d)/g;
const withoutSchoolYear = (text) => text.replace(SCHOOL_YEAR, (all, from, to) => (Number(to) === Number(from) + 1 ? ' ' : all));
// "Parent 1 Name", "2nd Contact", "Phone 2". Not "Grade 4" or "Room 4", which are what a cell says.
const NUMBERED = /\b(?:parents?|guardians?|contacts?|caregivers?|address|phones?|tel|telephone|cell|emails?|line|names?|emergency|adult) ?[1-4]\b|\b[1-4](?:st|nd|rd|th)? (?:parent|guardian|contact|emergency|phone|email)/g;

/** A heading as plain words: "studentFirstName", "guardian_email", "D.O.B." -> "student first name", "guardian email", "dob". */
const headingWords = (heading) => plain(flat(heading).replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))
  .replace(/\bd\.? ?o\.? ?b\b\.?/, 'dob').replace(/\be-?mails?\b/g, 'email').replace(/['’]s\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Does this cell read like a heading rather than something on the list? */
function readsLikeHeading(cell) {
  const typed = withoutSchoolYear(flat(cell));
  if (!typed || typed.length > MAX_HEADING_CHARS || isDetail(typed)) return false;
  const text = headingWords(typed).replace(NUMBERED, (hit) => hit.replace(/[1-4](?:st|nd|rd|th)?/, '').trim() || hit);
  if (/\d/.test(text)) return false;
  const all = text.split(/\s+/).filter(Boolean);
  // A "no" at the end is a number: "Phone No."
  if (all.some((w, i) => SAYS_SOMETHING.has(w) && !(w === 'no' && i === all.length - 1 && i > 0))) return false;
  const keys = all.filter((w) => KEYS.has(w)).length;
  return keys > 0 && all.filter((w) => !KEYS.has(w) && !FILLERS.has(w)).length <= 2;
}

/** A row that nobody's details are in, as far as its patterns tell. */
const holdsNoDetails = (row) => row.every((cell) => !cell || !isDetail(withoutSchoolYear(flat(cell))) || readsLikeHeading(cell));

/**
 * The first rows of a sheet with how many of their cells read like headings:
 * [{ at, filled, score }]. A cell said again further down its own column is
 * what the column holds. Each column is read once, whatever the rows above it.
 */
function scoreRows(rows, upTo) {
  const top = [];
  for (let at = 0; at < rows.length && top.length < upTo; at += 1) if (rows[at].some(Boolean)) top.push(at);
  const columns = new Set(top.flatMap((at) => rows[at].flatMap((cell, c) => (cell && readsLikeHeading(cell) ? [c] : []))));
  const last = new Map(); // column -> text -> the last row that says it
  for (const c of columns) {
    const wanted = new Set(top.map((at) => rows[at][c]).filter(Boolean).map(flat));
    const seen = new Map();
    for (let at = 0; at < rows.length; at += 1) {
      const cell = rows[at][c];
      if (!cell || cell.length > MAX_HEADING_CHARS * 2) continue;
      const text = flat(cell);
      if (wanted.has(text)) seen.set(text, at);
    }
    last.set(c, seen);
  }
  return top.map((at) => ({
    at,
    filled: rows[at].filter(Boolean).length,
    score: holdsNoDetails(rows[at]) ? rows[at].filter((cell, c) => cell && last.has(c) && readsLikeHeading(cell) && !(last.get(c).get(flat(cell)) > at)).length : 0,
  }));
}

/** Anything at all between two rows may be somebody on the list, so a lower row is never taken over it. */
const rowsBetween = (scored, above, below) => scored.some((row) => row.at > above && row.at < below);

/** The 1-based row of the headings, or 0 when the list has none. */
function findHeadingRow(rows) {
  const scored = scoreRows(rows, LOOK_AT);
  const oneColumn = rows.every((row) => row.length <= 1);
  let best = null;
  for (const row of scored) {
    if (row.score < 2 && !(row.score === 1 && oneColumn)) continue;
    if (!best || (row.score > best.score && !rowsBetween(scored, best.at, row.at))) best = row;
  }
  return best ? best.at + 1 : 0;
}

const couldBe = (scored, headerRow, current) => {
  const row = scored.find((r) => r.at === headerRow - 1);
  return Boolean(row) && row.score >= 2 && !rowsBetween(scored, current - 1, row.at);
};
/** Rows the model may choose for the headings instead of ours (`current`): never with a filled row in between. */
function otherHeadingRows(rows, current = 0) {
  const scored = scoreRows(rows, LOOK_AT * 2);
  return scored.map((row) => row.at + 1).filter((headerRow) => headerRow !== current && couldBe(scored, headerRow, current));
}

const sameWords = (a, b) => plain(a) === plain(b);

/**
 * The headings of a sheet, by column. Where two rows make them ("Parent 1" over
 * Name, Phone, Email, then "Parent 2" over the same), the upper one is put in
 * front, which is what tells the two phones apart.
 */
function headingsOf(rows, headerRow) {
  if (!headerRow) return [];
  const headings = (rows[headerRow - 1] || []).map((cell) => flat(cell) || null);
  const above = headerRow > 1 ? rows[headerRow - 2] : [];
  const repeated = headings.some((h, i) => h && headings.some((other, j) => j < i && other && sameWords(h, other)));
  if (!repeated || !above.some(readsLikeHeading)) return headings;
  let group = null;
  return headings.map((heading, c) => {
    if (above[c]) group = readsLikeHeading(above[c]) ? flat(above[c]) : null;
    return heading && group && !sameWords(heading, group) ? `${group} ${heading}` : heading;
  });
}

/** The rows under the headings that hold something. */
const dataRows = (rows, headerRow) => rows.slice(headerRow).filter((row) => row.length > 0);

/** Everything known about a sheet but its columns, and a function that makes each column, or null for an empty one. */
function sheetParts(rows, headerRow) {
  const headings = headingsOf(rows, headerRow);
  const body = dataRows(rows, headerRow);
  const width = body.reduce((most, row) => Math.max(most, row.length), headings.length);
  const columnAt = (index) => {
    const heading = headings[index] || null;
    const profile = profileColumn(body.map((row) => row[index] ?? ''));
    return heading || profile.filled ? { index, heading, ...profile } : null;
  };
  const facts = {
    headerRow, rowCount: body.length,
    // Every filled row above the headings: none of them is brought in.
    skippedAbove: headerRow ? rows.slice(0, headerRow - 1).filter((row) => row.some(Boolean)).length : 0,
  };
  return { facts, width, columnAt };
}

/**
 * Rows of text -> what is known about them before anyone maps them:
 * { headerRow, columns: [{ index, heading, type, filled, distinct, holds?, long? }], rowCount, skippedAbove }
 * All at once, a fifth of a second for a full sheet: for the child process
 * (readFiles.js) and tests. The server uses describeGently.
 */
function describeSheet(rows, headerRow = findHeadingRow(rows)) {
  const { facts, width, columnAt } = sheetParts(rows, headerRow);
  return { ...facts, columns: Array.from({ length: width }, (_, index) => columnAt(index)).filter(Boolean) };
}

/** The same, a column at a time, so that other requests are answered in between. The heading row has been chosen. */
async function describeGently(rows, headerRow) {
  const { facts, width, columnAt } = sheetParts(rows, headerRow);
  const columns = [];
  for (let index = 0; index < width; index += 1) {
    const column = columnAt(index);
    if (column) columns.push(column);
    await new Promise((resolve) => { setImmediate(resolve); });
  }
  return { ...facts, columns };
}

module.exports = {
  headingWords, readsLikeHeading, findHeadingRow, otherHeadingRows, headingsOf, dataRows, describeSheet, describeGently,
};
