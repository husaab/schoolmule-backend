// services/students/exportStudents.js
//
// Students → Export: the students in the list, with the columns the office
// picked, as an Excel workbook or a CSV.
//
// COLUMNS is the one list: GET /students/export/columns sends it (with the
// school's own fields after it) and the file is made from it, so a client can
// offer only what the server can write. A column is offered by the same rule
// that shows it on the student's file.

const ExcelJS = require('exceljs');
const db = require('../../config/database');
const q = require('../../queries/studentExport.queries');
const { loadLiveFields } = require('../customFields/fields');
const { readCustomFields } = require('../customFields/values');
const { gradeRank } = require('../../utils/gradeRank');
const { csvCell } = require('../staffCheckIn/exportFile');

const MAX_STUDENTS = 5000;
const FORMATS = ['xlsx', 'csv'];
const CUSTOM = 'custom:';

const clean = (value) => {
  const s = value === null || value === undefined ? '' : String(value).trim();
  return s === '' || s.toLowerCase() === 'n/a' ? null : s;
};
const same = (a, b) => Boolean(clean(a) && clean(b)) && clean(a).toLowerCase() === clean(b).toLowerCase();
const GENDER = { male: 'Male', female: 'Female' };

/** Guardians the office added who aren't the mother or father on the file: "Name (Aunt), email, phone; …". */
function otherGuardians(row) {
  return (row.guardians ?? [])
    .filter((g) => !['mother', 'father'].some((p) => same(g.email, row[`${p}_email`]) || same(g.name, row[`${p}_name`])))
    .map((g) => [[clean(g.name), clean(g.relation) && `(${clean(g.relation)})`].filter(Boolean).join(' '), clean(g.email), clean(g.number)].filter(Boolean).join(', '))
    .filter(Boolean)
    .join('; ') || null;
}

// group: student | family | private. usual: ticked the first time somebody
// exports. needs: the permission that shows it, beyond `students`.
const COLUMNS = [
  { key: 'name', label: 'Name', group: 'student', usual: true, width: 26, read: (r) => clean(r.name) },
  { key: 'grade', label: 'Grade', group: 'student', usual: true, width: 8, read: (r) => (/^\d+$/.test(r.grade ?? '') ? Number(r.grade) : clean(r.grade)) },
  { key: 'homeroom', label: 'Homeroom teacher', group: 'student', usual: true, width: 24, read: (r) => clean(r.homeroom_teacher_name) },
  { key: 'dateOfBirth', label: 'Date of birth', group: 'student', type: 'date', width: 13, read: (r) => r.date_of_birth },
  { key: 'gender', label: 'Gender', group: 'student', width: 9, read: (r) => GENDER[r.gender] ?? clean(r.gender) },
  { key: 'oen', label: 'OEN', group: 'student', width: 13, read: (r) => clean(r.oen) },
  { key: 'address', label: 'Address', group: 'student', width: 34, read: (r) => clean(r.address) },
  { key: 'studentEmail', label: 'Student’s email', group: 'student', needs: 'users', width: 28, read: (r) => clean(r.student_email) },
  ...['mother', 'father'].flatMap((p) => {
    const who = p === 'mother' ? 'Mother' : 'Father';
    return [
      { key: `${p}Name`, label: `${who}’s name`, group: 'family', usual: true, width: 24, read: (r) => clean(r[`${p}_name`]) },
      { key: `${p}Email`, label: `${who}’s email`, group: 'family', usual: true, width: 28, read: (r) => clean(r[`${p}_email`]) },
      { key: `${p}Number`, label: `${who}’s phone`, group: 'family', usual: true, width: 16, read: (r) => clean(r[`${p}_number`]) },
    ];
  }),
  { key: 'otherGuardians', label: 'Other guardians', group: 'family', width: 40, read: otherGuardians },
  { key: 'emergencyContact', label: 'Emergency contact', group: 'family', width: 30, read: (r) => clean(r.emergency_contact) },
  { key: 'medicalNotes', label: 'Medical notes', group: 'private', width: 40, read: (r) => clean(r.medical_notes) },
  { key: 'healthCard', label: 'Health card number', group: 'private', width: 20, read: (r) => clean(r.health_card_number) },
];

const customColumn = (field) => ({
  key: `${CUSTOM}${field.fieldId}`,
  label: field.label,
  group: 'school',
  type: field.type === 'date' ? 'date' : undefined,
  width: field.type === 'textarea' ? 40 : 20,
  read: (r) => {
    const value = readCustomFields(r.custom_fields).values[field.fieldId];
    if (typeof value === 'boolean') return value ? 'Yes' : 'No';
    return typeof value === 'number' ? value : clean(value);
  },
});

/** Every column this person may export, in the order of the file. */
async function columnsFor(school, can) {
  const fields = await loadLiveFields(db, school);
  return [...COLUMNS.filter((c) => !c.needs || can(c.needs)), ...fields.map(customColumn)];
}

const toCsv = (columns, rows) =>
  `\uFEFF${[columns.map((c) => c.label), ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

async function toWorkbook(columns, rows) {
  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('Students', { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map((c) => ({ header: c.label, width: c.width, ...(c.type === 'date' && { style: { numFmt: 'yyyy-mm-dd' } }) }));
  // Text is written as text, never as a formula.
  for (const row of rows) sheet.addRow(row.map((value, i) => (value && columns[i].type === 'date' ? new Date(`${value}T00:00:00Z`) : value)));
  sheet.getRow(1).font = { bold: true };
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return Buffer.from(await workbook.xlsx.writeBuffer());
}

/**
 * The file, grade by grade and by name in each. null when a student is no
 * longer there: a list that quietly misses somebody is worse than none.
 * @param {{ studentIds: string[], columns: object[], format: 'xlsx'|'csv' }} what
 */
async function buildExport(school, schoolYearId, { studentIds, columns, format }) {
  const { rows: students } = await db.query(q.selectStudentsForExport, [school, schoolYearId, studentIds]);
  if (students.length !== studentIds.length) return null;
  const rank = (s) => gradeRank(s.grade) ?? 99;
  students.sort((a, b) => rank(a) - rank(b) || String(a.name).localeCompare(String(b.name)));
  const rows = students.map((s) => columns.map((c) => c.read(s) ?? null));
  return format === 'csv'
    ? { contentType: 'text/csv; charset=utf-8', body: toCsv(columns, rows) }
    : { contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body: await toWorkbook(columns, rows) };
}

module.exports = { MAX_STUDENTS, FORMATS, COLUMNS, columnsFor, buildExport, otherGuardians };
