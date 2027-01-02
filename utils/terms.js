// utils/terms.js
//
// Which terms are a grade's. A school may give its high school terms of its
// own (terms.high_school); Grades 9 to 12 go by those, the other grades by the
// rest. In a year without any, every term is for every grade.

const { isSecondary } = require('./gradeRank');

/** True when this year's high school runs on terms of its own. Rows need `high_school`. */
const splitTerms = (terms) => terms.some((t) => t.high_school);

/** The terms a grade goes by, in the order given. */
function termsForGrade(terms, grade) {
  if (!splitTerms(terms)) return terms;
  const own = terms.filter((t) => Boolean(t.high_school) === isSecondary(grade));
  return own.length ? own : terms;
}

/** A student's terms: their grade's, and any other they have a class in (`classTermIds`). */
function termsForStudent(terms, grade, classTermIds = []) {
  const own = new Set(termsForGrade(terms, grade));
  return terms.filter((t) => own.has(t) || classTermIds.includes(t.term_id));
}

module.exports = { splitTerms, termsForGrade, termsForStudent };
