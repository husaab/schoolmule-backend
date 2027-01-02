// services/listImport/cells.js
//
// The rows of a mapped sheet and what one cell of them says: what every kind of
// list is planned from (plan.js, planParents.js). Pure.

const { fieldOf } = require('./fields');
const { flat, clip } = require('./profile');
const { valueOf } = require('./mapper');
const { readGrade } = require('./values');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/; // as the invite and student forms check it
const MAX_NAME = 200;
const MAX_SHORT = 300; // of a cell that holds one thing; addresses and notes are longer
const MAX_EMAIL = 254;
const NOTHING_SAID = /^(?:n\/?a|none|nil|null|-+|\.+|x|tbd|tba|unknown|no|no (?:email|phone|number))$/i;
const isEmail = (text) => text.length <= MAX_EMAIL && EMAIL_RE.test(text);

const READ_WHOLE = new Set(['grade', 'gender', 'role']); // by what the sheet says each text means
/** A sheet's rows as { row, get(field) }: `row` as the spreadsheet numbers it. Rows with nothing in a mapped column aren't there (unreadRows counts them). */
function readRows(sheet) {
  const columns = Object.entries(sheet.mapping).map(([index, field]) => [Number(index), field]).sort((a, b) => a[0] - b[0]);
  const between = new Map(columns.map(([, field]) => [field, fieldOf(sheet.kind, field)?.joins ?? ', ']));
  const long = new Set(columns.map(([, field]) => field).filter((field) => READ_WHOLE.has(field) || fieldOf(sheet.kind, field)?.joins));
  const out = [];
  for (let i = sheet.headerRow; i < sheet.rows.length; i += 1) {
    const cells = {};
    for (const [index, field] of columns) {
      const text = sheet.rows[i][index];
      // A name of two thousand characters is nobody's, and takes long to read.
      if (text) cells[field] = cells[field] ? `${cells[field]}${between.get(field)}${text}` : long.has(field) ? text : clip(text, MAX_SHORT); // only a field that joins has several
    }
    if (Object.keys(cells).length) out.push({ row: i + 1, get: (field) => cells[field] || '' });
  }
  return out;
}

const unreadRows = (sheet) => sheet.rows.slice(sheet.headerRow).filter((cells) => cells.some(Boolean)).length - readRows(sheet).length;

const said = (text) => (NOTHING_SAID.test(text) ? '' : text);
const emailOf = (text) => flat(text).replace(/^mailto:/i, '').toLowerCase();

/** { grade, section } or { code }: how a grade cell reads, the admin's own word first. The section is the cell's, whatever grade they chose. `grades`: the school's own, when only those will do. */
function gradeOf(raw, sheet, grades = null) {
  if (!raw) return { code: 'MISSING_GRADE' };
  const { section, outside } = readGrade(raw);
  const grade = valueOf('grade', raw, sheet.valueMaps);
  if (grade && grades && !grades.includes(grade)) return { code: 'GRADE_NOT_OFFERED' };
  if (grade) return { grade, section };
  return { code: outside ? 'GRADE_OUTSIDE_RANGE' : 'GRADE_NOT_READ' };
}

/** Every address in these fields of these sheets that could be one, for check.js to ask who holds it. */
const addressesIn = (sheets, kind, fields) => [...new Set(sheets.filter((s) => s.kind === kind)
  .flatMap((s) => readRows(s).flatMap((r) => fields.map((field) => emailOf(r.get(field))))).filter(isEmail))];

module.exports = { MAX_NAME, isEmail, readRows, unreadRows, said, emailOf, gradeOf, addressesIn };
