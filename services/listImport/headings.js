// services/listImport/headings.js
//
// Which row of a sheet holds the headings, and the columns under it. Pure.
//
// This is a privacy matter as well: headings are sent to the model as typed, so
// taking the first student for the headings would send that student. A row is
// the headings only when at least two of its cells read like headings; a list
// that starts straight away with people has none (0), and its columns go out
// without a heading.

const { plain } = require('./values');
const { isPrivate, withoutSchoolYear, flat, profileColumn } = require('./profile');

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
  const keys = all.filter((w) => KEYS.has(w)).length;
  return keys > 0 && all.filter((w) => !KEYS.has(w) && !FILLERS.has(w)).length <= 2;
}

/** A row that nobody's details are in, as far as its patterns tell. */
const holdsNoDetails = (row) => row.every((cell) => !isPrivate(withoutSchoolYear(cell)) || readsLikeHeading(cell));

/** How many cells of rows[at] read like headings. A cell said again further down its own column is what the column holds. */
function headingCells(rows, at) {
  return rows[at].filter((cell, c) => readsLikeHeading(cell) && !rows.some((row, r) => r > at && flat(row[c]) === flat(cell))).length;
}

/** The 1-based row of the headings, or 0 when the list has none. */
function findHeadingRow(rows) {
  let best = { at: -1, score: 0 };
  let looked = 0;
  for (let at = 0; at < rows.length && looked < LOOK_AT; at += 1) {
    const filled = rows[at].filter(Boolean).length;
    if (!filled) continue;
    looked += 1;
    if (!holdsNoDetails(rows[at])) continue;
    const score = headingCells(rows, at);
    // A sheet of one column has one heading.
    const enough = score >= 2 || (score === 1 && rows.every((row) => row.length <= 1));
    if (enough && score > best.score) best = { at, score };
  }
  return best.at + 1;
}

/** Could a row somebody else picked (the model) be the headings? */
const couldBeHeadingRow = (rows, headerRow) => headerRow >= 1 && headerRow <= Math.min(rows.length, LOOK_AT * 2)
  && holdsNoDetails(rows[headerRow - 1]) && headingCells(rows, headerRow - 1) >= 2;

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

/** The columns that hold anything: [{ index, heading, type, filled, distinct, values?, shapes? }] (profile.js). */
function columnsOf(rows, headerRow) {
  const headings = headingsOf(rows, headerRow);
  const body = dataRows(rows, headerRow);
  const width = Math.max(headings.length, ...body.map((row) => row.length), 0);
  const columns = [];
  for (let index = 0; index < width; index += 1) {
    const heading = headings[index] || null;
    const profile = profileColumn(heading, body.map((row) => row[index] ?? ''));
    if (heading || profile.filled) columns.push({ index, heading, ...profile });
  }
  return columns;
}

/** Rows of text -> what is known about them before anyone maps them. `headerRow` when it has been chosen. */
function describeSheet(rows, headerRow = findHeadingRow(rows)) {
  return { headerRow, columns: columnsOf(rows, headerRow), rowCount: dataRows(rows, headerRow).length };
}

module.exports = { headingWords, readsLikeHeading, findHeadingRow, couldBeHeadingRow, headingsOf, dataRows, describeSheet };
