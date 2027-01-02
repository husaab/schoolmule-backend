// services/classroom/resolveTerm.js
//
// The term a grades read uses. Moved verbatim from
// controllers/parentPortal.controller.js so the parent portal, the student
// portal and the parent's Classes lens resolve the term the same way.

const db = require('../../config/database');
const engine = require('../analyticsEngine');
const termQueries = require('../../queries/term.queries');
const { pickDefaultTerm } = require('../../utils/defaultTerm');
const { splitTerms, termsForGrade } = require('../../utils/terms');

/**
 * Resolve the term to use: explicit ?termId= (accepts the 'all' sentinel),
 * otherwise a sensible default WITHIN the selected school year
 * (req.schoolYear, from the X-School-Year header): the active term if it
 * belongs to that year, else the term containing today, else the most
 * recently ended, else the first. Explicit termIds are checked against the
 * parent's school and the selected year so a probed or stale UUID resolves
 * to null instead of leaking another scope's data.
 * Returns { termId, row } where row is the full term row when available.
 *
 * `studentId`: whose term it is. Grades 9 to 12 may have terms of their own.
 */
async function resolveTerm(req, studentId = null) {
  const requested = req.query.termId;
  const yearId = req.schoolYear?.schoolYearId ?? null;

  if (requested === engine.ALL_TERMS) return { termId: engine.ALL_TERMS, row: null };
  if (requested) {
    const { rows } = await db.query(termQueries.selectTermById, [requested]);
    const row = rows[0];
    const wrongSchool = !row || row.school !== req.user.school;
    const wrongYear = row && yearId && row.school_year_id && row.school_year_id !== yearId;
    if (wrongSchool || wrongYear) return { termId: null, row: null };
    return { termId: row.term_id, row };
  }

  const { rows } = await db.query(termQueries.selectTermsBySchool, [req.user.school, yearId]);
  if (rows.length === 0) return { termId: null, row: null };

  let own = rows;
  if (studentId && splitTerms(rows)) {
    const { rows: [student] } = await db.query('SELECT grade::text AS grade FROM students WHERE student_id = $1', [studentId]);
    own = termsForGrade(rows, student?.grade);
  }
  const row = pickDefaultTerm(own);
  return { termId: row.term_id, row };
}

/**
 * A family's children by the term each is in: [{ termId, children }]. One
 * group, unless the high school has terms of its own. `grade` as
 * selectStudentsByParentId names it (student_grade).
 */
async function resolveTermGroups(req, children) {
  const { termId } = await resolveTerm(req);
  if (!termId) return [];
  if (req.query.termId) return [{ termId, children }];
  const { rows } = await db.query(termQueries.selectTermsBySchool, [req.user.school, req.schoolYear?.schoolYearId ?? null]);
  if (!splitTerms(rows)) return [{ termId, children }];
  const groups = new Map();
  for (const child of children) {
    const own = pickDefaultTerm(termsForGrade(rows, child.student_grade)).term_id;
    groups.set(own, [...(groups.get(own) ?? []), child]);
  }
  return [...groups].map(([id, members]) => ({ termId: id, children: members }));
}

module.exports = { resolveTerm, resolveTermGroups };
