// services/staffCheckIn/exportFile.js
//
// Check-in times for analysis: an Excel workbook with two sheets, or one of
// them as a CSV.
//   Days       one row a person a day: expected, in, out, time at school,
//              minutes late, seen at school, the pay record
//   Every tap  every tap, refused try and office fix, with what became of it
// A row a person a day for every day they were scheduled, plus any other day
// they tapped. Days are read through summarizeDay, like every other screen.
// Times are 24-hour Toronto times; durations are hours as a number.

const ExcelJS = require('exceljs');
const db = require('../../config/database');
const q = require('../../queries/staffCheckIn.queries');
const payPeriods = require('../payPeriods');
const { loadSchoolDays, loadWorkDays, loadPaySchedule, expectedDaysFor, DEFAULT_PROFILE } = require('../staffAttendance/assembly');
const { torontoNow, minuteOf, hhmm, isDate, addDays, isoDayOf } = require('./clock');
const { describeExpected } = require('./expected');
const { summarizeDay } = require('./day');
const { bad, mapEvent, byPersonDay, loadContext, expectedFor, personName, wifiFreeOn } = require('./context');

const MAX_DAYS = 400;
const WEEKDAYS = ['', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

const STATUS = { none: 'No check-in', in: 'Checked in', out: 'Checked out', absent: 'Absent' };
const PAY = { PRESENT: 'Present', ABSENT: 'Absent' };
const ACTION = { in: 'Check in', out: 'Check out', absent: 'Absent' };
const STATE = { counted: 'Counted', refused: 'Refused', replaced: 'Changed by the office', removed: 'Removed by the office' };
const NETWORK = { school: 'School Wi-Fi', waived: 'Wi-Fi not needed that day', refused: 'Not on the school Wi-Fi', not_checked: 'Not checked' };
const SOURCE = { app: 'App', web: 'Website', office: 'Office' };

const time = (iso) => (iso ? hhmm(minuteOf(iso)) : null);
const hours = (minutes) => (minutes === null || minutes === undefined ? null : Math.round((minutes / 60) * 100) / 100);

// type: date | time | number | text
const DAY_COLUMNS = [
  { header: 'Date', type: 'date', width: 12 },
  { header: 'Day', type: 'text', width: 6 },
  { header: 'Staff member', type: 'text', width: 24 },
  { header: 'Scheduled', type: 'text', width: 10 },
  { header: 'Expected in', type: 'time', width: 11 },
  { header: 'Expected from', type: 'text', width: 20 },
  { header: 'Checked in', type: 'time', width: 11 },
  { header: 'Checked out', type: 'time', width: 11 },
  { header: 'Hours at school', type: 'number', width: 14 },
  { header: 'Minutes late', type: 'number', width: 12 },
  { header: 'Status', type: 'text', width: 13 },
  { header: 'No check-out', type: 'text', width: 12 },
  { header: 'First seen at school', type: 'time', width: 18 },
  { header: 'Last seen at school', type: 'time', width: 18 },
  { header: 'Refused tries', type: 'number', width: 12 },
  { header: 'Changed by the office', type: 'text', width: 20 },
  { header: 'Wi-Fi not needed', type: 'text', width: 16 },
  { header: 'Pay record', type: 'text', width: 11 },
  { header: 'Note', type: 'text', width: 30 },
];

const TAP_COLUMNS = [
  { header: 'Date', type: 'date', width: 12 },
  { header: 'Time', type: 'time', width: 9 },
  { header: 'Staff member', type: 'text', width: 24 },
  { header: 'Tap', type: 'text', width: 10 },
  { header: 'Result', type: 'text', width: 22 },
  { header: 'Network', type: 'text', width: 24 },
  { header: 'From', type: 'text', width: 9 },
  { header: 'Office member', type: 'text', width: 20 },
  { header: 'Reason or note', type: 'text', width: 36 },
];

/** The range asked for, or the current pay period (else this month so far). */
async function rangeFor(school, from, to, today) {
  if (from || to) {
    if (!isDate(from) || !isDate(to)) throw bad('from and to must be YYYY-MM-DD.');
    if (to < from) throw bad('The end is before the start.');
    const end = to > today ? today : to;
    if (end < from) throw bad("That range hasn't happened yet.");
    if (addDays(from, MAX_DAYS) < end) throw bad(`Pick at most ${MAX_DAYS} days at a time.`);
    return { from, to: end };
  }
  const schedule = await loadPaySchedule(school);
  if (schedule) {
    const period = payPeriods.periodContaining(schedule, today);
    return { from: period.startDate, to: period.endDate > today ? today : period.endDate };
  }
  return { from: `${today.slice(0, 7)}-01`, to: today };
}

/** Both sheets' rows for a school over [from, to]. */
async function buildRows(school, from, to, now) {
  const [ctx, staff, events, seenRows, pay, { openDays }, profiles] = await Promise.all([
    loadContext(school, from, to),
    db.query(q.selectStaff, [school, null, true]),
    db.query(q.selectEvents, [school, from, to, null]),
    db.query(q.selectSeen, [school, from, to, null]),
    db.query(q.selectPayRecords, [school, from, to, null]),
    loadSchoolDays(from, to, school),
    loadWorkDays(from, to, school),
  ]);
  const today = torontoNow(now).date;
  const eventsBy = byPersonDay(events.rows);
  const seenBy = byPersonDay(seenRows.rows);
  const payBy = byPersonDay(pay.rows);
  const people = staff.rows.map((p) => ({
    id: p.user_id,
    name: personName(p),
    sortName: `${p.last_name ?? ''} ${p.first_name ?? ''}`.toLowerCase(),
    workDays: new Set(expectedDaysFor(openDays, profiles.get(p.user_id) ?? DEFAULT_PROFILE).map((d) => d.day)),
  }));

  const days = [];
  const taps = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const free = wifiFreeOn(ctx.wifiFree, date);
    for (const person of people) {
      const key = `${person.id}|${date}`;
      const dayEvents = (eventsBy.get(key) ?? []).map(mapEvent);
      const seen = seenBy.get(key)?.[0] ?? null;
      const scheduled = person.workDays.has(date);
      if (!scheduled && dayEvents.length === 0 && !seen) continue;

      const expected = expectedFor(ctx, person.id, date);
      const s = summarizeDay(dayEvents, { expectedMinute: expected.minute, now, isToday: date === today });
      const payRow = payBy.get(key)?.[0] ?? null;
      const e = describeExpected(expected);
      days.push([
        date, WEEKDAYS[isoDayOf(date)], person.name, scheduled ? 'Yes' : 'No',
        e.time, expected.minute === null ? null : e.ruleLabel,
        time(s.checkedInAt), time(s.checkedOutAt), hours(s.minutesAtSchool), s.minutesLate,
        STATUS[s.status], s.missingCheckOut ? 'Yes' : null,
        time(seen?.first_seen ? new Date(seen.first_seen).toISOString() : null),
        time(seen?.last_seen ? new Date(seen.last_seen).toISOString() : null),
        s.refusedCount || null, s.corrected ? 'Yes' : null, free ? 'Yes' : null,
        payRow ? PAY[payRow.status] ?? payRow.status : null,
        s.absentNote ?? payRow?.notes ?? null,
      ]);
      for (const t of s.taps) {
        taps.push([
          date, time(t.at), person.name, ACTION[t.action],
          STATE[t.state], NETWORK[t.network] ?? t.network, SOURCE[t.source] ?? t.source,
          t.office?.by ?? t.fixedBy?.by ?? null,
          [t.office?.reason ?? t.note, t.fixedBy ? `${t.fixedBy.removed ? 'Removed' : 'Changed'}: ${t.fixedBy.reason}` : null]
            .filter(Boolean).join(' · ') || null,
        ]);
      }
    }
  }
  const byName = new Map(people.map((p) => [p.name, p.sortName]));
  const order = (a, b) => (a[0] === b[0] ? (byName.get(a[2]) ?? '').localeCompare(byName.get(b[2]) ?? '') : a[0] < b[0] ? -1 : 1);
  days.sort(order);
  taps.sort((a, b) => order(a, b) || String(a[1]).localeCompare(String(b[1])));
  return { days, taps };
}

/** A cell as text a spreadsheet won't run as a formula, quoted when it needs to be. */
function csvCell(value) {
  let s = value == null ? '' : String(value);
  if (/^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const toCsv = (columns, rows) =>
  `﻿${[columns.map((c) => c.header), ...rows].map((r) => r.map(csvCell).join(',')).join('\r\n')}\r\n`;

/** A worksheet with real dates and times, so sorting and sums work. */
function addSheet(workbook, name, columns, rows) {
  const sheet = workbook.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
  sheet.columns = columns.map((c) => ({ header: c.header, width: c.width }));
  for (const row of rows) {
    sheet.addRow(
      row.map((value, i) => {
        if (value === null || value === undefined) return null;
        const type = columns[i].type;
        if (type === 'date') return new Date(`${value}T00:00:00Z`);
        if (type === 'time') {
          const [h, m] = String(value).split(':').map(Number);
          return (h * 60 + m) / (24 * 60);
        }
        // A text cell is never a formula.
        if (type === 'text' && /^[=+\-@]/.test(String(value))) return `'${value}`;
        return value;
      }),
    );
  }
  columns.forEach((c, i) => {
    const col = sheet.getColumn(i + 1);
    if (c.type === 'date') col.numFmt = 'yyyy-mm-dd';
    if (c.type === 'time') col.numFmt = 'hh:mm';
  });
  sheet.getRow(1).font = { bold: true };
  sheet.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: columns.length } };
  return sheet;
}

/**
 * The file. format: 'xlsx' (both sheets) or 'csv' (sheet: 'days' or 'taps').
 * @returns { filename, contentType, body (Buffer|string), from, to }
 */
async function buildExport(school, { from, to, format = 'xlsx', sheet = 'days' } = {}, now = new Date()) {
  if (!['xlsx', 'csv'].includes(format)) throw bad('format must be xlsx or csv.');
  if (!['days', 'taps'].includes(sheet)) throw bad('sheet must be days or taps.');
  const range = await rangeFor(school, from, to, torontoNow(now).date);
  const { days, taps } = await buildRows(school, range.from, range.to, now);
  const base = `staff-check-in-${range.from}-to-${range.to}`;
  if (format === 'csv') {
    const [columns, rows] = sheet === 'taps' ? [TAP_COLUMNS, taps] : [DAY_COLUMNS, days];
    return { ...range, filename: `${base}-${sheet === 'taps' ? 'every-tap' : 'days'}.csv`, contentType: 'text/csv; charset=utf-8', body: toCsv(columns, rows) };
  }
  const workbook = new ExcelJS.Workbook();
  workbook.created = now;
  addSheet(workbook, 'Days', DAY_COLUMNS, days);
  addSheet(workbook, 'Every tap', TAP_COLUMNS, taps);
  const body = Buffer.from(await workbook.xlsx.writeBuffer());
  return { ...range, filename: `${base}.xlsx`, contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet', body };
}

module.exports = { buildExport, buildRows, rangeFor, csvCell, DAY_COLUMNS, TAP_COLUMNS };
