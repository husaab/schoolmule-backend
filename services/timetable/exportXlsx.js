// A free timetable as an Excel file (ExcelJS):
//
//   timetableXlsx({ title, schoolName, setup, sessions, view }) -> Buffer
//
// "All" lists every lesson (day, start, end, lesson, classes, teacher, room,
// in the template's words), then one sheet per class, teacher or room
// (view class|teacher|room) draws that one's week: times down, days across,
// the same pages as the PDF (services/scheduleExport.js scheduleDoc).
//
// Names are typed by whoever made the timetable, so:
//   - safeText puts an apostrophe before any cell whose text starts with
//     = + - @, a tab or a carriage return, so a spreadsheet (or a CSV saved
//     from it) never reads it as a formula; cells are only ever plain text.
//   - sheetNames keeps each sheet's name to what Excel accepts: at most 31
//     characters, none of [ ] : * ? / \, not "History", no apostrophe at
//     either end, and unique whatever the case (" (2)", " (3)" on a clash).

const ExcelJS = require('exceljs');
const { scheduleDoc } = require('../scheduleExport');
const { toHHMM } = require('../../templates/scheduleTemplate');
const { TEMPLATES } = require('./templates');
const { exportArgs, setupNames, setupDays, cleanSessions } = require('./share');

const ALL = 'All';
const MAX_SHEET_NAME = 31;
const RESERVED_SHEET_NAMES = ['history'];
const BAD_SHEET_CHARS = /[[\]:*?/\\\u0000-\u001f\u007f]/g;
const FORMULA_START = /^[=+\-@\t\r]/;

const HEADER_FILL = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFF0FDFA' } };
const VIEW_LIST = { class: 'groups', teacher: 'people', room: 'places' };

/** Text that a spreadsheet keeps as text. */
function safeText(value) {
  const text = value === null || value === undefined ? '' : String(value);
  return FORMULA_START.test(text) ? `'${text}` : text;
}

const capital = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);
const listText = (items) => (items.length <= 1 ? items[0] || '' : `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`);

function cleanSheetName(raw) {
  const tidy = (s) => s.replace(/\s+/g, ' ').trim().replace(/^'+|'+$/g, '').trim();
  const name = tidy(String(raw ?? '').replace(BAD_SHEET_CHARS, ''));
  return tidy(name.slice(0, MAX_SHEET_NAME)) || 'Sheet';
}

/** A name Excel accepts for each sheet, unique among them and the "All" sheet. */
function sheetNames(names, taken = [ALL]) {
  const used = new Set([...taken, ...RESERVED_SHEET_NAMES].map((n) => n.toLowerCase()));
  return names.map((raw) => {
    const base = cleanSheetName(raw);
    let name = base;
    for (let n = 2; used.has(name.toLowerCase()); n++) {
      const suffix = ` (${n})`;
      name = `${base.slice(0, MAX_SHEET_NAME - suffix.length).trimEnd()}${suffix}`;
    }
    used.add(name.toLowerCase());
    return name;
  });
}

/** One row of cells, text only; an empty value leaves its cell empty. */
function writeRow(sheet, rowNumber, values, { header = false } = {}) {
  const row = sheet.getRow(rowNumber);
  values.forEach((value, i) => {
    const text = safeText(value);
    if (!text) return;
    const cell = row.getCell(i + 1);
    cell.value = text;
    if (header) {
      cell.font = { bold: true };
      cell.fill = HEADER_FILL;
    }
  });
  return row;
}

function heading(sheet, title, second) {
  const top = sheet.getCell('A1');
  const titleText = safeText(title);
  if (titleText) top.value = titleText;
  top.font = { bold: true, size: 14 };
  const sub = safeText(second);
  if (sub) sheet.getCell('A2').value = sub;
}

function setUp(sheet, widths) {
  sheet.columns = widths.map((width) => ({ width }));
  sheet.views = [{ state: 'frozen', ySplit: 4 }];
  sheet.pageSetup = { orientation: 'landscape', fitToPage: true, fitToWidth: 1, fitToHeight: 0 };
}

/** Every lesson, by day and time, in the template's words. */
function allSheet(book, { title, schoolName, setup, sessions, view, words }) {
  const sheet = book.addWorksheet(ALL);
  setUp(sheet, [14, 12, 12, 24, 22, 22, 18]);
  heading(sheet, title, schoolName);
  writeRow(sheet, 4, [
    capital(words.one.days), 'Start', 'End',
    capital(words.one.activities), capital(words.one.groups), capital(words.one.people), capital(words.one.places),
  ], { header: true });

  const names = setupNames(setup);
  const byId = (items) => new Map(items.map((x) => [x.id, x.name]));
  const groups = byId(names.groups);
  const people = byId(names.people);
  const places = byId(names.places);
  const activities = new Map(names.activities.map((a) => [a.id, a]));
  const days = new Map(setupDays(setup).map((d) => [d.iso, d.label]));
  const dayOrder = [...days.keys()];
  const groupsOf = (s) => {
    if (s.classGroupIds && s.classGroupIds.length) return s.classGroupIds;
    const a = activities.get(s.courseId);
    return a && a.groupIds.includes(s.classGroupId) ? a.groupIds : [s.classGroupId];
  };
  const rows = sessions.map((s) => {
    const a = activities.get(s.courseId);
    return {
      day: s.day,
      startMin: s.startMin,
      values: [
        days.get(s.day) || `Day ${s.day}`,
        toHHMM(s.startMin),
        toHHMM(s.endMin),
        (a && a.name) || s.courseName || '',
        listText(groupsOf(s).map((g) => groups.get(g)).filter(Boolean)),
        people.get(s.teacherId) || '',
        (s.roomId && places.get(s.roomId)) || '',
      ],
    };
  });
  // By day, then time, then the view's own column (class, teacher or room).
  const key = { class: 4, teacher: 5, room: 6 }[view] ?? 4;
  const dayRank = (d) => (dayOrder.includes(d) ? dayOrder.indexOf(d) : dayOrder.length + d);
  rows.sort((a, b) => dayRank(a.day) - dayRank(b.day) || a.startMin - b.startMin
    || a.values[key].localeCompare(b.values[key]) || a.values[3].localeCompare(b.values[3]));
  rows.forEach((r, i) => writeRow(sheet, 5 + i, r.values));
}

/** Every distinct start and end on a page, in time order (staggered bells get rows of their own). */
function timeSlots(columns) {
  const seen = new Map();
  for (const col of columns) {
    for (const s of col.sessions) seen.set(`${s.startMin}-${s.endMin}`, { startMin: s.startMin, endMin: s.endMin });
  }
  return [...seen.values()].sort((a, b) => a.startMin - b.startMin || a.endMin - b.endMin);
}

const lessonText = (s) => [s.primaryLabel, s.secondaryLabel, s.roomName].filter(Boolean).join('\n');

/** One class's, teacher's or room's week. */
function pageSheet(book, name, page, { title, label }) {
  const sheet = book.addWorksheet(name);
  setUp(sheet, [20, ...page.columns.map(() => 24)]);
  heading(sheet, title, `${label}: ${page.title}`);
  writeRow(sheet, 4, ['Time', ...page.columns.map((c) => c.label)], { header: true });
  timeSlots(page.columns).forEach((slot, i) => {
    const row = writeRow(sheet, 5 + i, [
      `${toHHMM(slot.startMin)}–${toHHMM(slot.endMin)}`,
      ...page.columns.map((col) => col.sessions
        .filter((s) => s.startMin === slot.startMin && s.endMin === slot.endMin)
        .map(lessonText)
        .join('\n\n')),
    ]);
    row.alignment = { wrapText: true, vertical: 'top' };
  });
}

async function timetableXlsx({ title, schoolName, setup, sessions, view }) {
  const template = setup && Object.prototype.hasOwnProperty.call(TEMPLATES, setup.template) ? setup.template : 'school';
  const words = TEMPLATES[template];
  const args = exportArgs({ title, schoolName, setup, sessions, view });
  const doc = scheduleDoc({ ...args, emptyTitle: null });

  const book = new ExcelJS.Workbook();
  book.creator = 'SchoolMule';
  allSheet(book, { title: args.title, schoolName: args.schoolName, setup, sessions: cleanSessions(sessions), view, words });
  const label = capital(words.one[VIEW_LIST[view] || 'groups']);
  const names = sheetNames(doc.pages.map((p) => p.title));
  doc.pages.forEach((page, i) => pageSheet(book, names[i], page, { title: args.title, label }));
  return Buffer.from(await book.xlsx.writeBuffer());
}

module.exports = { timetableXlsx, sheetNames, safeText };
