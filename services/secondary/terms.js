// services/secondary/terms.js
//
// A high school on terms of its own (terms.high_school). A school that ran on
// one set of terms and now splits them still has its Grade 9 to 12 classes and
// reporting periods in the old ones: this says which, and moves them over.

const db = require('../../config/database');
const { SECONDARY_GRADES } = require('../../utils/gradeRank');
const { inTransaction } = require('../../utils/transaction');
const { SecondaryError } = require('./settings');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** The year's other terms that still hold high school classes or reporting periods: [{ termId, name, classes, periods }]. */
async function leftBehind(school, schoolYearId) {
  const { rows } = await db.query(
    `SELECT t.term_id AS "termId", t.name,
            (SELECT COUNT(*)::int FROM classes c WHERE c.term_id = t.term_id AND c.grade::text = ANY($3)) AS classes,
            (SELECT COUNT(*)::int FROM reporting_periods p WHERE p.term_id = t.term_id) AS periods
       FROM terms t
      WHERE t.school = $1 AND t.school_year_id = $2 AND NOT t.high_school
        AND EXISTS (SELECT 1 FROM terms h WHERE h.school = $1 AND h.school_year_id = $2 AND h.high_school)
      ORDER BY t.start_date`, [school, schoolYearId, SECONDARY_GRADES]);
  return rows.filter((t) => t.classes || t.periods);
}

/** Moves a term's high school classes, with their marks, and its reporting periods to one of the high school's own terms. */
async function moveOver(school, schoolYearId, { fromTermId, toTermId }) {
  if (![fromTermId, toTermId].every((id) => UUID_RE.test(String(id)))) throw new SecondaryError(400, 'BAD_TERM', 'Choose the term to move them to.');
  try {
    return await inTransaction(async (client) => {
      const { rows } = await client.query(
        'SELECT term_id, name, high_school FROM terms WHERE school = $1 AND school_year_id = $2 AND term_id = ANY($3) FOR UPDATE', [school, schoolYearId, [fromTermId, toTermId]]);
      const from = rows.find((t) => t.term_id === fromTermId && !t.high_school);
      const to = rows.find((t) => t.term_id === toTermId && t.high_school);
      if (!from || !to) throw new SecondaryError(400, 'BAD_TERM', 'Choose one of the high school’s own terms of this school year.');
      const classes = await client.query('UPDATE classes SET term_id = $2, term_name = $3 WHERE term_id = $1 AND grade::text = ANY($4)', [fromTermId, toTermId, to.name, SECONDARY_GRADES]);
      const periods = await client.query('UPDATE reporting_periods SET term_id = $2 WHERE term_id = $1', [fromTermId, toTermId]);
      return { classes: classes.rowCount, periods: periods.rowCount, from: from.name, to: to.name };
    });
  } catch (err) {
    if (err.code !== '23505') throw err;
    throw new SecondaryError(409, 'PERIOD_CLASH', 'Both terms have a final report for semester courses. Remove one under Course marks, then move them.');
  }
}

module.exports = { leftBehind, moveOver };
