// The DreamClass reasons import, on made-up rows: what it fills, what it
// leaves alone and reports, and that a second run changes nothing.
const { getTestPool } = require('../setup/setupTestDB');
const { importReasons } = require('../../../scripts/importAbsenceReasons');

const SCHOOL = 'ALHAADIACADEMY';
const HEAD = ';"";"";"Student";"Student"\n"Attendance Date";"Attendance Status";"Attendance Comment";"First Name";"Last Name"\n';
const row = (...cells) => cells.map((c) => `"${c.replace(/"/g, '""')}"`).join(';');

it('fills reasons and notes on matching marks only, never the mark, and once', async () => {
  const pool = getTestPool();
  const ids = {};
  for (const name of ['Zoé Test', 'Bob  Test', 'Twin Test', 'Twin Test']) {
    ids[name] = (await pool.query(`INSERT INTO students (name, school, grade, school_year_id) SELECT $1, $2, '5', school_year_id FROM school_years WHERE school = $2 AND is_active RETURNING student_id`, [name, SCHOOL])).rows[0].student_id;
  }
  const { rows: [{ reason_id: travel }] } = await pool.query(`SELECT reason_id FROM attendance_reasons WHERE school = $1 AND label = 'Travel'`, [SCHOOL]);
  const mark = (name, day, status, reason = null) => pool.query(`INSERT INTO general_attendance (student_id, attendance_date, status, school, reason_id) VALUES ($1, $2, $3, $4, $5)`, [ids[name], day, status, SCHOOL, reason]);
  await mark('Zoé Test', '2025-10-01', 'ABSENT');
  await mark('Zoé Test', '2025-10-02', 'PRESENT');
  await mark('Zoé Test', '2025-10-03', 'LATE');
  await mark('Bob  Test', '2025-10-01', 'ABSENT', travel); // staff already gave one

  const text = HEAD + [
    row('2025-10-01', 'Illness', 'Fever; "38"\nresting', 'Zoe', 'Test'),
    row('2025-10-02', 'Illness', '', 'Zoe', 'Test'),
    row('2025-10-03', 'Late- Excused', '', 'Zoe', 'Test'),
    row('2025-10-04', 'Unexcused ', '', 'Zoe', 'Test'),
    row('2025-10-01', 'Illness', 'Called in', 'Bob', 'Test'),
    row('2025-10-01', 'Illness', '', 'Twin', 'Test'),
    row('2025-10-01', 'Illness', '', 'Nobody', 'Here'),
    row('2025-10-02', 'Present', 'Forgot lunch', 'Bob', 'Test'),
  ].join('\n');
  const stored = async () => (await pool.query(
    `SELECT s.name, to_char(g.attendance_date, 'DD') AS day, g.status, r.label, r.excused, g.note FROM general_attendance g JOIN students s USING (student_id)
       LEFT JOIN attendance_reasons r USING (reason_id) ORDER BY s.name DESC, 2`)).rows.map((r) => Object.values(r));

  const first = await importReasons(pool, { school: SCHOOL, text });
  expect(first).toMatchObject({ matched: 3, notes: 2, daily: 3 });
  expect([...first.skipped].map(([, lines]) => lines.length)).toEqual([1, 1, 1, 1, 1]);
  const after = [
    ['Zoé Test', '01', 'ABSENT', 'Sick', true, 'Fever; "38"\nresting'],
    ['Zoé Test', '02', 'PRESENT', null, null, null],
    ['Zoé Test', '03', 'LATE', 'Excused', true, null],
    ['Bob  Test', '01', 'ABSENT', 'Travel', false, 'Called in'],
  ];
  expect(await stored()).toEqual(after);
  expect((await importReasons(pool, { school: SCHOOL, text })).daily).toBe(0);
  expect(await stored()).toEqual(after);
  // Made for the old days only: not offered on a roll.
  expect((await pool.query(`SELECT retired_at IS NOT NULL AS retired FROM attendance_reasons WHERE label = 'Excused'`)).rows).toEqual([{ retired: true }]);
});
