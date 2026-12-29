// services/listImport/headings.js
//
// Which row of a sheet holds the headings, and the columns under it. Pure.
//
// A row is the headings only when at least two of its cells read like headings;
// a list that starts straight away with people has none (0). The rows above it
// aren't brought in, so a lower row is never preferred over one that would do
// when there are records between them, and how many rows were skipped is told.

const { plain } = require('./values');
const { isPrivate, flat, isColumnLabel, withoutSchoolYear, profileColumn } = require('./profile');
const { categoryOf, fold, SAYS_SOMETHING } = require('./vocabulary');

const LOOK_AT = 20; // non-blank rows from the top
const MAX_HEADING_CHARS = 80;

const words = (list) => new Set(list.split(' '));
const KEYS = words('name names first last middle surname given family legal preferred full student students child children pupil learner kid grade grades gr level class classes homeroom room section '
  + 'gender sex dob birth birthdate birthday born date oen health card medical allergy allergies medication notes note comments address street city town province postal code zip '
  + 'email emails mail phone phones telephone tel cell mobile number contact contacts emergency parent parents guardian guardians mother father mom dad mum caregiver relationship '
  + 'teacher teachers instructor subject subjects course courses staff employee role position job title department status id term semester period block time day days start end '
  + 'username login division program language school year author isbn copies quantity qty item price total barcode type location description category '
  + 'nom prenom prenoms courriel telephone adresse niveau annee classe matiere cours enseignant enseignante sexe genre naissance mere pere poste ville');
const FILLERS = words("s the of and or a an in for to at no yes if any their your de du la le l et home work main own current new primary secondary optional required yyyy mm dd mmm");
// "Parent 1 Name", "2nd Contact", "Phone 2". Not "Grade 4" or "Room 4", which are what a cell says.
const NUMBERED = /\b(?:parents?|guardians?|contacts?|caregivers?|address|phones?|tel|telephone|cell|emails?|line|names?|emergency|adult) ?[1-4]\b|\b[1-4](?:st|nd|rd|th)? (?:parent|guardian|contact|emergency|phone|email)/g;

/** A heading as plain words: "studentFirstName", "guardian_email", "D.O.B." -> "student first name", "guardian email", "dob". */
const headingWords = (heading) => plain(flat(heading).replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2'))
  .replace(/\bd\.? ?o\.? ?b\b\.?/, 'dob').replace(/\be-?mails?\b/g, 'email').replace(/['’]s\b/g, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** Does this cell read like a heading rather than something on the list? */
function readsLikeHeading(cell) {
  const typed = withoutSchoolYear(flat(cell));
  if (!typed || typed.length > MAX_HEADING_CHARS || isPrivate(typed)) return false;
  const text = headingWords(typed).replace(NUMBERED, (hit) => hit.replace(/[1-4](?:st|nd|rd|th)?/, '').trim() || hit);
  if (/\d/.test(text)) return false;
  const all = text.split(/\s+/).filter(Boolean);
  // "Lives with father", "No contact with mother": something about a child. ("Phone No." is a number.)
  if (all.some((w, i) => SAYS_SOMETHING.has(w) && !(w === 'no' && i === all.length - 1 && i > 0))) return false;
  const keys = all.filter((w) => KEYS.has(w)).length;
  return keys > 0 && all.filter((w) => !KEYS.has(w) && !FILLERS.has(w)).length <= 2;
}

/** A row that nobody's details are in, as far as its patterns tell. */
const holdsNoDetails = (row) => row.every((cell) => !cell || !isPrivate(withoutSchoolYear(flat(cell))) || readsLikeHeading(cell));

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

/** Were these really headings? When fewer than half of the row's cells are what a column can be called, none of them is trusted. */
function headingsAreSure(rows, headerRow) {
  const cells = headerRow ? (rows[headerRow - 1] || []).filter(Boolean) : [];
  return cells.length > 0 && cells.filter(isColumnLabel).length * 2 >= cells.length;
}

/** What a heading says its column is about (vocabulary.js), and so whether its cells may ever be shown. */
const columnCategory = (heading) => (heading ? categoryOf(fold(headingWords(withoutSchoolYear(flat(heading)))), /\?\s*$/.test(flat(heading))) : null);

/** Everything known about a sheet but its columns, and a function that makes each column, or null for an empty one. */
function sheetParts(rows, headerRow) {
  const headings = headingsOf(rows, headerRow);
  const sure = headingsAreSure(rows, headerRow);
  const body = dataRows(rows, headerRow);
  const width = body.reduce((most, row) => Math.max(most, row.length), headings.length);
  const columnAt = (index) => {
    const heading = headings[index] || null;
    const profile = profileColumn(body.map((row) => row[index] ?? ''), sure ? columnCategory(heading) : null);
    return heading || profile.filled ? { index, heading, ...profile } : null;
  };
  const facts = {
    headerRow, headingsAreSure: sure, rowCount: body.length,
    // Every filled row above the headings: none of them is brought in.
    skippedAbove: headerRow ? rows.slice(0, headerRow - 1).filter((row) => row.some(Boolean)).length : 0,
  };
  return { facts, width, columnAt };
}

/**
 * Rows of text -> what is known about them before anyone maps them:
 * { headerRow, headingsAreSure, columns: [{ index, heading, type, filled, distinct, holds?, values?, shapes? }], rowCount, skippedAbove }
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
  headingWords, readsLikeHeading, findHeadingRow, otherHeadingRows, headingsOf, headingsAreSure, columnCategory, dataRows, describeSheet, describeGently,
};
