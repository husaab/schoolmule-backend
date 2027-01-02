// queries/termScope.js
//
// Current-term scoping shared by messaging and announcements. A class belongs
// to the current term when its term FK matches, or (legacy rows with no FK)
// its term_name does. When no term is current ($id NULL) nothing is filtered
// out: pickers then offer every class of the selected school year rather than
// an empty list. Year scoping stays with the caller's query, so a "Term 1" of
// another year can never match by name.
//
// A high school on terms of its own has its own current term, beside the one
// the caller names, so its classes are current too (terms.high_school).
const inCurrentTerm = (alias, idParam, nameParam) =>
  `(${idParam}::uuid IS NULL OR ${alias}.term_id = ${idParam} OR (${alias}.term_id IS NULL AND ${alias}.term_name = ${nameParam})
    OR ${alias}.term_id IN (SELECT hst.term_id FROM terms hst WHERE hst.school = ${alias}.school AND hst.school_year_id = ${alias}.school_year_id AND hst.is_active AND hst.high_school))`;

// The school's active term within the selected year, its high school's own only
// when it is the one there is. $1 school, $2 school_year_id|null
const selectCurrentTerm = `
    SELECT term_id, name FROM terms WHERE school = $1 AND is_active = TRUE
      AND ($2::uuid IS NULL OR school_year_id = $2)
    ORDER BY high_school, start_date DESC LIMIT 1
  `;

module.exports = { inCurrentTerm, selectCurrentTerm };
