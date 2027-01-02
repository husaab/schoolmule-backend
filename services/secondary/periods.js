// services/secondary/periods.js
//
// When high school report cards go out. A period belongs to a term and says
// what it is for a semester course and for one that runs all year: nothing,
// an interim report, or the final one that gives the credit.

const db = require('../../config/database');
const { readCalendarDate } = require('../../utils/calendarDate');
const { inTransaction } = require('../../utils/transaction');
const { termsForGrade } = require('../../utils/terms');
const { SecondaryError } = require('./settings');

const ROLES = ['none', 'interim', 'final'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const toPeriod = (r) => ({
  periodId: r.period_id, termId: r.term_id, termName: r.term_name, name: r.name, startsOn: r.starts_on, endsOn: r.ends_on, issuedOn: r.issued_on,
  semesterRole: r.semester_role, fullYearRole: r.full_year_role, sheets: r.sheets ?? 0, locked: r.locked ?? 0,
});
const SELECT = `
  SELECT p.period_id, p.school_year_id, p.term_id, t.name AS term_name, p.name, p.starts_on::text, p.ends_on::text, p.issued_on::text, p.semester_role, p.full_year_role,
         (SELECT COUNT(*)::int FROM course_mark_sheets m WHERE m.period_id = p.period_id) AS sheets,
         (SELECT COUNT(*)::int FROM course_mark_sheets m WHERE m.period_id = p.period_id AND m.status = 'locked') AS locked
    FROM reporting_periods p JOIN terms t ON t.term_id = p.term_id`;

async function listPeriods(school, schoolYearId, client = db) {
  const { rows } = await client.query(`${SELECT} WHERE p.school = $1 AND p.school_year_id = $2 ORDER BY p.ends_on, p.starts_on`, [school, schoolYearId]);
  return rows.map(toPeriod);
}

async function getPeriod(school, periodId, client = db) {
  const { rows: [row] } = UUID_RE.test(String(periodId)) ? await client.query(`${SELECT} WHERE p.school = $1 AND p.period_id = $2`, [school, periodId]) : { rows: [] };
  if (!row) throw new SecondaryError(404, 'PERIOD_NOT_FOUND', "That reporting period isn't there any more.");
  return { ...toPeriod(row), schoolYearId: row.school_year_id };
}

// The high school's own terms, where the year has them.
const termsOf = async (client, school, schoolYearId) => termsForGrade((await client.query(
  'SELECT term_id, name, high_school, start_date::date::text AS starts_on, end_date::date::text AS ends_on FROM terms WHERE school = $1 AND school_year_id = $2 ORDER BY start_date', [school, schoolYearId])).rows, '9');

const day = (raw, what) => {
  const read = raw ? readCalendarDate(raw) : { ok: false };
  if (!read.ok) throw new SecondaryError(400, 'BAD_DATE', `Enter ${what}.`);
  return read.value;
};

async function readPeriod(client, school, schoolYearId, body) {
  const name = String(body.name ?? '').replace(/\s+/g, ' ').trim().slice(0, 60);
  if (!name) throw new SecondaryError(400, 'BAD_NAME', 'Give the reporting period a name.');
  const term = (await termsOf(client, school, schoolYearId)).find((t) => t.term_id === body.termId);
  if (!term) throw new SecondaryError(400, 'BAD_TERM', 'Choose a term of this school year.');
  const startsOn = day(body.startsOn, 'the first day it covers');
  const endsOn = day(body.endsOn, 'the last day it covers');
  const issuedOn = day(body.issuedOn, 'the day report cards go home');
  if (endsOn < startsOn) throw new SecondaryError(400, 'BAD_DATE', 'The last day is before the first.');
  const { semesterRole, fullYearRole } = body;
  if (!ROLES.includes(semesterRole) || !ROLES.includes(fullYearRole)) throw new SecondaryError(400, 'BAD_ROLE', 'Say what the period is for semester and full-year courses.');
  if (semesterRole === 'none' && fullYearRole === 'none') throw new SecondaryError(400, 'BAD_ROLE', 'It has to report on semester courses, full-year courses or both.');
  return [term.term_id, name, startsOn, endsOn, issuedOn, semesterRole, fullYearRole];
}

const worded = (err) => {
  if (err.code !== '23505') return err;
  return new SecondaryError(409, 'PERIOD_CLASH', {
    reporting_periods_name_key: 'This year already has a reporting period with that name.',
    uq_reporting_periods_semester_final: 'This term already has its final report for semester courses.',
    uq_reporting_periods_year_final: 'This year already has its final report for full-year courses.',
  }[err.constraint] ?? 'That reporting period is already there.');
};

const INSERT = `INSERT INTO reporting_periods (school, school_year_id, term_id, name, starts_on, ends_on, issued_on, semester_role, full_year_role)
                VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9) RETURNING period_id`;

async function createPeriod(school, schoolYearId, body) {
  try {
    const { rows: [row] } = await db.query(INSERT, [school, schoolYearId, ...(await readPeriod(db, school, schoolYearId, body))]);
    return await getPeriod(school, row.period_id);
  } catch (err) { throw worded(err); }
}

async function updatePeriod(school, periodId, body) {
  const before = await getPeriod(school, periodId);
  const next = await readPeriod(db, school, before.schoolYearId, { ...before, ...body });
  if (next[1] !== before.name && (await reportCardsIn(school, before)))
    throw new SecondaryError(409, 'REPORTS_PRINTED', 'Report cards are already made under this name, so it stays.');
  const moved = next[0] !== before.termId || next[5] !== before.semesterRole || next[6] !== before.fullYearRole || next[2] !== before.startsOn || next[3] !== before.endsOn;
  if (moved && before.locked) throw new SecondaryError(409, 'MARKS_LOCKED', 'Marks are locked in this period, so the days it covers and what it is for stay as they are.');
  if (moved) {
    const { rows: [{ n }] } = await db.query("SELECT COUNT(*)::int AS n FROM course_mark_sheets WHERE period_id = $1 AND status = 'submitted'", [periodId]);
    if (n) throw new SecondaryError(409, 'MARKS_SUBMITTED', `${n === 1 ? 'One class has' : `${n} classes have`} submitted marks for this period as it is. Return ${n === 1 ? 'it' : 'them'} to the teacher first, then change its days or what it is for.`);
  }
  try {
    await db.query(
      `UPDATE reporting_periods SET term_id = $2, name = $3, starts_on = $4, ends_on = $5, issued_on = $6, semester_role = $7, full_year_role = $8, updated_at = NOW()
        WHERE period_id = $1`, [periodId, ...next]);
  } catch (err) { throw worded(err); }
  return { before, period: await getPeriod(school, periodId) };
}

/** Report cards are kept under the period's name, as a younger grade's are under the term's. */
const reportCardsIn = async (school, period) => (await db.query(
  `SELECT 1 FROM report_cards r JOIN students_all s ON s.student_id = r.student_id
    WHERE s.school = $1 AND s.school_year_id = $2 AND s.grade::text IN ('9', '10', '11', '12') AND r.term = $3 LIMIT 1`, [school, period.schoolYearId, period.name])).rows.length > 0;

/** Gone only while no teacher has put anything in it. */
async function deletePeriod(school, periodId) {
  const period = await getPeriod(school, periodId);
  await inTransaction(async (client) => {
    const { rows: [used] } = await client.query('SELECT 1 FROM course_results r JOIN course_mark_sheets m ON m.sheet_id = r.sheet_id WHERE m.period_id = $1 LIMIT 1', [periodId]);
    if (used || period.locked) throw new SecondaryError(409, 'PERIOD_IN_USE', 'Teachers have entered marks for this period, so it stays.');
    await client.query('DELETE FROM course_mark_sheets WHERE period_id = $1', [periodId]);
    await client.query('DELETE FROM reporting_periods WHERE period_id = $1', [periodId]);
  });
  return period;
}

const addDays = (iso, n) => new Date(Date.parse(`${iso}T12:00:00Z`) + n * 86400000).toISOString().slice(0, 10);
const halfway = (from, to) => addDays(from, Math.floor((Date.parse(`${to}T12:00:00Z`) - Date.parse(`${from}T12:00:00Z`)) / 86400000 / 2));

/**
 * A midterm and a final for each term. A full-year course reports at the first
 * midterm and the end of each term, and its final is the last one.
 */
function suggest(terms) {
  return terms.flatMap((t, i) => {
    const last = i === terms.length - 1;
    const mid = halfway(t.starts_on, t.ends_on);
    return [
      { termId: t.term_id, name: `${t.name} Midterm`, startsOn: t.starts_on, endsOn: mid, issuedOn: addDays(mid, 7), semesterRole: 'interim', fullYearRole: i === 0 ? 'interim' : 'none' },
      { termId: t.term_id, name: `${t.name} Final`, startsOn: t.starts_on, endsOn: t.ends_on, issuedOn: addDays(t.ends_on, 7), semesterRole: 'final', fullYearRole: last ? 'final' : 'interim' },
    ];
  });
}

/** Makes a year's periods from its terms, when it has none yet. */
async function makePeriods(school, schoolYearId) {
  try {
    await inTransaction(async (client) => {
      if ((await listPeriods(school, schoolYearId, client)).length) throw new SecondaryError(409, 'HAS_PERIODS', 'This year already has reporting periods.');
      const terms = await termsOf(client, school, schoolYearId);
      if (!terms.length) throw new SecondaryError(409, 'NO_TERMS', "Add this year's terms first, in School Settings.");
      for (const p of suggest(terms)) await client.query(INSERT, [school, schoolYearId, p.termId, p.name, p.startsOn, p.endsOn, p.issuedOn, p.semesterRole, p.fullYearRole]);
    });
  } catch (err) { throw worded(err); }
  return listPeriods(school, schoolYearId);
}

/** What a period is for one class: 'none', 'interim' or 'final'. */
const roleFor = (period, cls) => {
  if (!cls.course_id) return 'none';
  if (cls.course_span === 'full_year') return period.fullYearRole;
  return cls.term_id === period.termId ? period.semesterRole : 'none';
};

/** The same as SQL: period `p` gives class `c` its final mark. */
const ENDS_COURSE = (p, c) => `CASE WHEN ${c}.course_span = 'full_year' THEN ${p}.full_year_role = 'final' ELSE ${p}.term_id = ${c}.term_id AND ${p}.semester_role = 'final' END`;

module.exports = { ENDS_COURSE, listPeriods, getPeriod, createPeriod, updatePeriod, deletePeriod, makePeriods, suggest, roleFor };
