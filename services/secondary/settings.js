// services/secondary/settings.js
//
// Whether a school has high school grades, and how far up it goes. A school
// switches this on itself (School Settings, or by picking Grade 9 or above
// when it signs up). No row, or no table yet, reads as "off": such a school
// keeps JK to Grade 8 exactly as before.
//
// This is not the right to grant Ontario credits. That is creditAuthority.js.

const db = require('../../config/database');
const { ELEMENTARY_GRADES, SECONDARY_GRADES, GRADE_CODES, isSecondary, gradeRank } = require('../../utils/gradeRank');

const UNDEFINED_TABLE = '42P01';
const OFF = Object.freeze({
  enabled: false, topGrade: null, ministrySchoolNumber: null, boardName: null, boardNumber: null, familiesSee: 'emailed',
});

class SecondaryError extends Error {
  constructor(status, code, message) {
    super(message);
    this.name = 'SecondaryError';
    this.status = status;
    this.code = code;
  }
}

const toSettings = (r) => ({
  enabled: r.enabled,
  topGrade: r.enabled ? r.top_grade : null,
  ministrySchoolNumber: r.ministry_school_number,
  boardName: r.board_name,
  boardNumber: r.board_number,
  familiesSee: r.families_see,
});

async function settingsOf(school, client = db) {
  try {
    const { rows } = await client.query(
      `SELECT enabled, top_grade, ministry_school_number, board_name, board_number, families_see
         FROM school_secondary_settings WHERE school = $1`, [school]);
    return rows[0] ? toSettings(rows[0]) : OFF;
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) return OFF;
    throw err;
  }
}

/** The highest grade a student can be in at a school with these settings. */
const topGradeOf = (settings) => (settings.enabled ? settings.topGrade : ELEMENTARY_GRADES.at(-1));
/** Every grade such a school can use. */
const gradesOf = (settings) => GRADE_CODES.filter((g) => gradeRank(g) <= gradeRank(topGradeOf(settings)));

/** Why a school with these settings can't use this grade, or null when it can. */
function gradeProblem(settings, grade) {
  if (!isSecondary(grade) || gradesOf(settings).includes(String(grade))) return null;
  return settings.enabled
    ? `Your school goes up to Grade ${settings.topGrade} on SchoolMule. An admin can change that in School Settings.`
    : 'High school grades are off for your school. An admin can turn them on in School Settings.';
}

/**
 * Throws unless the school may save this grade. Asks the database only for
 * Grade 9 and up, so a JK to Grade 8 school never waits for it.
 */
async function assertGrade(school, grade, client = db) {
  if (grade == null || !isSecondary(grade)) return;
  const problem = gradeProblem(await settingsOf(school, client), grade);
  if (problem) throw new SecondaryError(400, 'GRADE_NOT_OFFERED', problem);
}

const text = (value, max) => {
  if (value == null) return null;
  const clean = String(value).replace(/\s+/g, ' ').trim();
  return clean ? clean.slice(0, max) : null;
};

/** When a family sees a final mark and its credit (family.js). */
const FAMILIES_SEE = ['emailed', 'locked', 'never'];

/** What the admin sent, checked. `familiesSee` left out (an older app) keeps what it was: undefined. */
function readSettings(body = {}) {
  const enabled = body.enabled === true;
  const topGrade = String(body.topGrade ?? '12');
  if (!SECONDARY_GRADES.includes(topGrade)) throw new SecondaryError(400, 'BAD_TOP_GRADE', 'Choose the highest grade your school teaches, 9 to 12.');
  const number = text(body.ministrySchoolNumber, 20);
  if (number && !/^\d{6}$/.test(number)) throw new SecondaryError(400, 'BAD_SCHOOL_NUMBER', 'A Ministry school number (BSID) has 6 digits.');
  const boardNumber = text(body.boardNumber, 20);
  if (boardNumber && !/^B?\d{5,6}$/i.test(boardNumber)) throw new SecondaryError(400, 'BAD_BOARD_NUMBER', 'A school board number has 5 or 6 digits, sometimes starting with B.');
  const { familiesSee } = body;
  if (familiesSee !== undefined && !FAMILIES_SEE.includes(familiesSee)) throw new SecondaryError(400, 'BAD_FAMILIES_SEE', 'Choose when families see credits and final marks.');
  return { enabled, topGrade, ministrySchoolNumber: number, boardName: text(body.boardName, 120), boardNumber: boardNumber?.toUpperCase() ?? null, familiesSee };
}

/** This year's students and classes above `topGrade` (null: any high school grade). */
async function aboveGrade(client, school, topGrade) {
  const grades = SECONDARY_GRADES.filter((g) => !topGrade || gradeRank(g) > gradeRank(topGrade));
  const { rows: [n] } = await client.query(
    `SELECT (SELECT COUNT(*)::int FROM students s JOIN school_years y ON y.school_year_id = s.school_year_id
              WHERE s.school = $1 AND y.is_active AND COALESCE(s.is_archived, false) = false AND s.grade::text = ANY($2::text[])) AS students,
            (SELECT COUNT(*)::int FROM classes c JOIN school_years y ON y.school_year_id = c.school_year_id
              WHERE c.school = $1 AND y.is_active AND c.grade::text = ANY($2::text[])) AS classes`, [school, grades]);
  return n;
}

const some = (n, one) => `${n} ${n === 1 ? one : `${one}${one.endsWith('s') ? 'es' : 's'}`}`;

/**
 * Save the school's switch and details. Turning it off, or lowering the top
 * grade, is refused while this year has students or classes up there: they
 * would be left in a grade the school can no longer pick.
 */
async function saveSettings(school, body, userId) {
  const next = readSettings(body);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`secondary-settings:${school}`]);
    const before = await settingsOf(school, client);
    const lowered = before.enabled && (!next.enabled || gradeRank(next.topGrade) < gradeRank(before.topGrade));
    if (lowered) {
      const { students, classes } = await aboveGrade(client, school, next.enabled ? next.topGrade : null);
      if (students || classes) {
        const what = [students && some(students, 'student'), classes && some(classes, 'class')].filter(Boolean).join(' and ');
        const where = next.enabled ? `above Grade ${next.topGrade}` : 'in high school grades';
        throw new SecondaryError(409, 'GRADES_IN_USE', `You have ${what} ${where} this year. Move or remove them first.`);
      }
    }
    const { rows: [row] } = await client.query(
      `INSERT INTO school_secondary_settings
              (school, enabled, top_grade, ministry_school_number, board_name, board_number, families_see, enabled_at, enabled_by, updated_by)
       VALUES ($1, $2, $3, $4, $5, $6, $8, CASE WHEN $2 THEN NOW() END, CASE WHEN $2 THEN $7::uuid END, $7)
       ON CONFLICT (school) DO UPDATE
          SET enabled = EXCLUDED.enabled, top_grade = EXCLUDED.top_grade,
              ministry_school_number = EXCLUDED.ministry_school_number,
              board_name = EXCLUDED.board_name, board_number = EXCLUDED.board_number, families_see = EXCLUDED.families_see,
              enabled_at = COALESCE(school_secondary_settings.enabled_at, EXCLUDED.enabled_at),
              enabled_by = COALESCE(school_secondary_settings.enabled_by, EXCLUDED.enabled_by),
              updated_at = NOW(), updated_by = EXCLUDED.updated_by
       RETURNING *`,
      [school, next.enabled, next.topGrade, next.ministrySchoolNumber, next.boardName, next.boardNumber, userId, next.familiesSee ?? before.familiesSee]);
    await client.query('COMMIT');
    return { before, after: toSettings(row) };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Inside a new school's transaction: high school on from the start when it picked Grade 9 or above. */
async function startWith(client, school, grades, userId) {
  const top = SECONDARY_GRADES.filter((g) => grades.includes(g)).at(-1);
  if (!top) return;
  await client.query(
    `INSERT INTO school_secondary_settings (school, enabled, top_grade, enabled_at, enabled_by, updated_by)
     VALUES ($1, true, $2, NOW(), $3, $3) ON CONFLICT (school) DO NOTHING`, [school, top, userId]);
}

module.exports = {
  OFF, SecondaryError, settingsOf, topGradeOf, gradesOf, gradeProblem, assertGrade, readSettings, saveSettings, startWith,
};
