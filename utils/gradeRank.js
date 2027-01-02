// The grades SchoolMule knows, lowest first. Every other list of grades is
// made from these. Grades 9 to 12 are only for a school that has switched
// high school on (services/secondary/settings.js says which a school has).
//
// gradeRank puts JK and SK below Grade 1, so a setting like "student logins
// from Grade 1" can be compared numerically.
const ELEMENTARY_GRADES = Object.freeze(['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8']);
const SECONDARY_GRADES = Object.freeze(['9', '10', '11', '12']);
const GRADE_CODES = Object.freeze([...ELEMENTARY_GRADES, ...SECONDARY_GRADES]);

const isSecondary = (g) => SECONDARY_GRADES.includes(String(g));
const gradeRank = (g) => (g === 'JK' ? -1 : g === 'SK' ? 0 : /^(?:[1-9]|1[0-2])$/.test(String(g)) ? Number(g) : null);
/** The grade after this one, or null after `top` (the school's highest). */
const nextGrade = (g, top = '8') => {
  const at = GRADE_CODES.indexOf(String(g));
  return at === -1 || gradeRank(g) >= gradeRank(top) ? null : GRADE_CODES[at + 1];
};
// SQL twin. Always pass a TEXT expression, e.g. GRADE_RANK('s.grade::text').
const GRADE_RANK = (expr) => `(CASE (${expr}) WHEN 'JK' THEN -1 WHEN 'SK' THEN 0 ELSE NULLIF(${expr}, '')::int END)`;

module.exports = { ELEMENTARY_GRADES, SECONDARY_GRADES, GRADE_CODES, isSecondary, gradeRank, nextGrade, GRADE_RANK };
