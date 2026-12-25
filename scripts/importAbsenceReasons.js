#!/usr/bin/env node
// scripts/importAbsenceReasons.js
//
// Brings the reasons and comments of a DreamClass attendance export onto marks
// already in SchoolMule. It fills a reason or a note only where there is none,
// on the daily mark and its copies in classes, and never writes the mark: a
// day whose mark is not the same here is reported and left alone. Running it
// again finds nothing left to fill.
//
//   node --env-file=<backend .env> scripts/importAbsenceReasons.js
//     --school GREENHILLISLAMICSCHOOL  the school (required)
//     --file <export.csv>              DreamClass: Reports → Student attendance → Export (required)
//     [--details]                      name the lines of the file that were left out
//     [--apply]                        write; without it everything is rolled back
//
// The export holds children's records: keep it out of git. Nothing printed
// here names a student; --details gives line numbers of the file.

const fs = require('fs');
const db = require('../config/database');

// DreamClass's status -> the mark it is here, and the reason. The two plain
// ones say only excused or not, so they get reasons that say no more than
// that. Those are made already retired: shown on the old days, not offered on a roll.
const STATUSES = {
  Illness: { mark: 'ABSENT', reason: 'Sick' },
  Appointment: { mark: 'ABSENT', reason: 'Medical appointment' },
  Vacation: { mark: 'ABSENT', reason: 'Travel' },
  'Excused (Parent Approved)': { mark: 'ABSENT', reason: 'Excused' },
  Unexcused: { mark: 'ABSENT', reason: 'Unexcused' },
  'Late- Excused': { mark: 'LATE', reason: 'Excused' },
  'Late- Unexcused': { mark: 'LATE', reason: 'Unexcused' },
  Present: { mark: 'PRESENT', reason: null },
  'School Activity': { mark: 'PRESENT', reason: null },
  'ATTENDANCE.UNKNOWN': { mark: null, reason: null },
};
const MADE_RETIRED = { Excused: true, Unexcused: false };
const COLUMNS = { date: 'Attendance Date', status: 'Attendance Status', comment: 'Attendance Comment', first: 'First Name', last: 'Last Name' };
const MAX_NOTE = 500;

/** Semicolon-separated, fields may be quoted (with "" for a quote, and line breaks inside). -> [{ line, cells }] */
function parseCsv(text) {
  const rows = [];
  let cells = [], cell = '', quoted = false, line = 1, start = 1;
  const endRow = () => { cells.push(cell); if (cells.some(Boolean)) rows.push({ line: start, cells }); cells = []; cell = ''; };
  const src = text.replace(/^\uFEFF/, '');
  for (let i = 0; i < src.length; i++) {
    const c = src[i];
    if (c === '\n') line += 1;
    if (quoted) {
      if (c !== '"') cell += c;
      else if (src[i + 1] === '"') { cell += '"'; i += 1; } else quoted = false;
    } else if (c === '"') quoted = true;
    else if (c === ';') { cells.push(cell); cell = ''; } else if (c === '\n') { endRow(); start = line; } else if (c !== '\r') cell += c;
  }
  endRow();
  return rows;
}

const nameKey = (...parts) => parts.join(' ').normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();

/** The export's days that carry a reason or a comment. -> { days, skipped: Map(why -> [line]) } */
function readExport(text) {
  const rows = parseCsv(text);
  const head = rows.findIndex((r) => r.cells.includes(COLUMNS.date) && r.cells.includes(COLUMNS.status));
  if (head < 0) throw new Error(`This isn't the attendance export: no "${COLUMNS.date}" and "${COLUMNS.status}" columns`);
  const at = Object.fromEntries(Object.entries(COLUMNS).map(([k, title]) => [k, rows[head].cells.indexOf(title)]));
  const missing = Object.keys(at).filter((k) => at[k] < 0);
  if (missing.length) throw new Error(`The export has no ${missing.map((k) => `"${COLUMNS[k]}"`).join(', ')} column`);

  const days = new Map();
  const skipped = new Map();
  const skip = (why, line) => skipped.set(why, [...(skipped.get(why) || []), line]);
  for (const { line, cells } of rows.slice(head + 1)) {
    const get = (k) => (cells[at[k]] || '').trim();
    const status = STATUSES[get('status')];
    const comment = get('comment') || null;
    if (!status) { skip(`unknown status "${get('status')}"`, line); continue; }
    if (!/^\d{4}-\d{2}-\d{2}$/.test(get('date'))) { skip('no date', line); continue; }
    if (!status.reason) { if (comment) skip('a comment on a day marked present or unknown (a note needs Absent or Late)', line); continue; }
    if (comment && comment.length > MAX_NOTE) { skip(`a comment over ${MAX_NOTE} characters`, line); continue; }
    const day = { line, date: get('date'), name: nameKey(get('first'), get('last')), mark: status.mark, reason: status.reason, note: comment };
    const key = `${day.name}|${day.date}`;
    const other = days.get(key);
    if (other && (other.mark !== day.mark || other.reason !== day.reason || other.note !== day.note)) skip('a second, different row for the same student and day (the first is used)', line);
    else if (!other) days.set(key, day);
  }
  return { days: [...days.values()], skipped, skip };
}

async function importReasons(client, { school, text }) {
  const { days, skipped, skip } = readExport(text);

  const { rows: students } = await client.query(
    `SELECT s.student_id, s.name FROM students s JOIN school_years y ON y.school_year_id = s.school_year_id AND y.is_active WHERE s.school::text = $1`, [school]);
  if (students.length === 0) throw new Error(`${school} has no students this year`);
  const byName = new Map();
  for (const s of students) byName.set(nameKey(s.name), [...(byName.get(nameKey(s.name)) || []), s.student_id]);

  const { rows: marks } = await client.query(
    `SELECT student_id, to_char(attendance_date, 'YYYY-MM-DD') AS date, status::text FROM general_attendance WHERE school::text = $1`, [school]);
  const markOf = new Map(marks.map((m) => [`${m.student_id}|${m.date}`, m.status]));

  const matched = [];
  for (const day of days) {
    const ids = byName.get(day.name) || [];
    if (ids.length === 0) { skip('no student with that name this year', day.line); continue; }
    if (ids.length > 1) { skip('two students with that name', day.line); continue; }
    const mark = markOf.get(`${ids[0]}|${day.date}`);
    if (!mark) skip('no mark here for that student and day', day.line);
    else if (mark !== day.mark) skip(`marked ${mark} here and ${day.mark} in the export`, day.line);
    else matched.push({ ...day, studentId: ids[0] });
  }

  const wanted = [...new Set(matched.map((d) => d.reason))];
  for (const label of wanted.filter((l) => l in MADE_RETIRED)) {
    await client.query(
      `INSERT INTO attendance_reasons (school, label, excused, sort_order, retired_at) VALUES ($1::school, $2, $3, 1000, NOW()) ON CONFLICT DO NOTHING`,
      [school, label, MADE_RETIRED[label]]);
  }
  const { rows: reasons } = await client.query(`SELECT reason_id, lower(btrim(label)) AS label FROM attendance_reasons WHERE school::text = $1`, [school]);
  const reasonOf = new Map(reasons.map((r) => [r.label, r.reason_id]));
  const gone = wanted.filter((l) => !reasonOf.has(l.toLowerCase()));
  if (gone.length) throw new Error(`The school's list has no reason called ${gone.join(', ')}. Add it, or change STATUSES in this script.`);

  const params = [matched.map((d) => d.studentId), matched.map((d) => d.date), matched.map((d) => d.mark), matched.map((d) => reasonOf.get(d.reason.toLowerCase())), matched.map((d) => d.note)];
  const fill = async (table, extra = '') => (await client.query(
    `UPDATE ${table} t SET reason_id = COALESCE(t.reason_id, i.reason_id), note = COALESCE(t.note, i.note)
       FROM unnest($1::uuid[], $2::date[], $3::attendance_status[], $4::uuid[], $5::text[]) AS i(student_id, day, status, reason_id, note)
      WHERE t.student_id = i.student_id AND t.attendance_date = i.day AND t.status = i.status ${extra}
        AND (t.reason_id IS NULL OR (t.note IS NULL AND i.note IS NOT NULL))`, params)).rowCount;
  const daily = await fill('general_attendance');
  const inClasses = await fill('class_attendance', 'AND t.from_general');

  const byReason = {};
  for (const d of matched) byReason[`${d.reason} (${d.mark === 'LATE' ? 'late' : 'absent'})`] = (byReason[`${d.reason} (${d.mark === 'LATE' ? 'late' : 'absent'})`] || 0) + 1;
  return { days: days.length, matched: matched.length, notes: matched.filter((d) => d.note).length, daily, inClasses, byReason, skipped };
}

async function main() {
  const argv = process.argv.slice(2);
  const valueOf = (name) => (argv.includes(name) ? argv[argv.indexOf(name) + 1] : undefined);
  const [school, file, apply] = [valueOf('--school'), valueOf('--file'), argv.includes('--apply')];
  if (!school || !file) throw new Error('Usage: importAbsenceReasons.js --school <SCHOOL> --file <export.csv> [--details] [--apply]');

  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const r = await importReasons(client, { school, text: fs.readFileSync(file, 'utf8') });
    await client.query(apply ? 'COMMIT' : 'ROLLBACK');
    console.log(`${school}${apply ? '' : ' (dry run: nothing written)'}`);
    console.log(`  ${r.days} absences and lates in the export; ${r.matched} match a mark here, ${r.notes} of them with a comment`);
    for (const [label, n] of Object.entries(r.byReason).sort((a, b) => b[1] - a[1])) console.log(`    ${n}  ${label}`);
    console.log(`  ${r.daily} daily marks and ${r.inClasses} of their copies in classes ${apply ? 'filled in' : 'would be filled in'}`);
    if (r.skipped.size) console.log('  Left out:');
    for (const [why, lines] of r.skipped) console.log(`    ${lines.length}  ${why}${argv.includes('--details') ? `: lines ${lines.join(', ')}` : ''}`);
    if (!apply && r.daily) console.log('Run again with --apply to write them.');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

if (require.main === module) {
  main()
    .catch((err) => { console.error(err.message || err); process.exitCode = 1; })
    .finally(() => db.end());
}

module.exports = { importReasons, parseCsv };
