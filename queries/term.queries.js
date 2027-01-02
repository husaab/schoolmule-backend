// src/queries/term.queries.js

const termQueries = {
  /**
   * Get all terms for a school (by enum)
   * Params: school (public.school enum)
   */
  selectTermsBySchool: `
    SELECT
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.school_year_id,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.school = $1 AND ($2::uuid IS NULL OR t.school_year_id = $2)
    ORDER BY t.start_date ASC
  `,

  /**
   * Get a single term by name and school. Every school year has its own
   * "Term 1", so the name alone matches one term per year: the one in
   * school year $3 wins, else the newest.
   * Params: termName, school, school_year_id (nullable)
   */
  selectTermByNameAndSchool: `
    SELECT
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.name = $1 AND t.school = $2
    ORDER BY (t.school_year_id = $3::uuid) DESC NULLS LAST, t.start_date DESC NULLS LAST
    LIMIT 1
  `,

  /**
   * The term a student's report means by `termName`: the one in the student
   * record's own school year (each year has its own "Term 1", and each
   * student one record per year), else the newest of that name.
   * Params: termName, school, student_id
   */
  selectTermByNameForStudent: `
    SELECT t.term_id, t.name, t.academic_year, t.start_date, t.school_year_id
    FROM terms t
    WHERE t.name = $1 AND t.school = $2
    ORDER BY (t.school_year_id = (SELECT st.school_year_id FROM students st WHERE st.student_id = $3)) DESC NULLS LAST,
             t.start_date DESC NULLS LAST
    LIMIT 1
  `,

  /**
   * Get all terms for a school (by school_id)
   * Params: school_id (UUID)
   */
  selectTermsBySchoolId: `
    SELECT 
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.school_id = $1 AND t.school = $2
    ORDER BY t.start_date ASC
  `,

  /**
   * Get active term for a school; its high school's own, where it has one,
   * comes after.
   * Params: school (public.school enum)
   */
  selectActiveTermBySchool: `
    SELECT 
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.school = $1 
      AND t.is_active = TRUE
    ORDER BY t.high_school, t.start_date DESC
  `,

  /**
   * Get current term by date for a school
   * Params: school (public.school enum), date
   */
  selectCurrentTermBySchool: `
    SELECT 
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.school = $1 
      AND $2::date BETWEEN t.start_date AND t.end_date
    ORDER BY t.high_school, t.start_date DESC
  `,

  /**
   * Get term by ID
   * Params: term_id (UUID)
   */
  selectTermById: `
    SELECT
      t.term_id,
      t.school,
      t.school_id,
      t.school_year_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.term_id = $1
  `,

  /**
   * Create new term
   * Params: school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id, high_school
   */
  insertTerm: `
    INSERT INTO terms (
      school,
      school_id,
      name,
      start_date,
      end_date,
      academic_year,
      is_active,
      school_year_id,
      high_school,
      updated_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, NOW())
    RETURNING *
  `,

  /**
   * Update term
   * Params: name, start_date, end_date, academic_year, is_active, term_id, school, high_school (null: as it was)
   */
  updateTerm: `
    UPDATE terms 
    SET 
      name = $1,
      start_date = $2,
      end_date = $3,
      academic_year = $4,
      is_active = $5,
      high_school = COALESCE($8, high_school),
      updated_at = NOW()
    WHERE term_id = $6 AND school = $7
    RETURNING *
  `,

  /**
   * Delete term
   * Params: term_id (UUID)
   */
  deleteTerm: `
    DELETE FROM terms 
    WHERE term_id = $1 AND school = $2
    RETURNING *
  `,

  /**
   * Deactivate all terms for a school (before setting new active term)
   * Params: school (public.school enum)
   */
  deactivateAllTermsForSchool: `
    UPDATE terms 
    SET 
      is_active = FALSE,
      updated_at = NOW()
    WHERE school = $1
    RETURNING *
  `,

  /**
   * One term is on, so the others go off. The high school's own terms and the
   * rest each have one; a term of another year never stays on.
   * Params: school, term_id of the one that is on
   */
  deactivateTermsBeside: `
    UPDATE terms t
    SET
      is_active = FALSE,
      updated_at = NOW()
    FROM terms kept
    WHERE kept.term_id = $2 AND t.school = $1 AND t.is_active AND t.term_id <> kept.term_id
      AND (t.high_school = kept.high_school OR t.school_year_id IS DISTINCT FROM kept.school_year_id)
    RETURNING t.term_id
  `,

  /**
   * Set term as active (will deactivate others first)
   * Params: term_id (UUID)
   */
  setTermActive: `
    UPDATE terms 
    SET 
      is_active = TRUE,
      updated_at = NOW()
    WHERE term_id = $1 AND school = $2
    RETURNING *
  `,

  /**
   * Set term as inactive
   * Params: term_id (UUID)
   */
  setTermInactive: `
    UPDATE terms 
    SET 
      is_active = FALSE,
      updated_at = NOW()
    WHERE term_id = $1 AND school = $2
    RETURNING *
  `,

  /**
   * Activate the earliest term (by start_date) belonging to a school year,
   * and the earliest of its high school's own.
   * Used when activating a school year, so the year always comes up with
   * a current term instead of leaving every term inactive.
   * Params: school_year_id (UUID)
   */
  activateEarliestTermForYear: `
    UPDATE terms
    SET
      is_active = TRUE,
      updated_at = NOW()
    WHERE term_id IN (
      SELECT DISTINCT ON (high_school) term_id FROM terms WHERE school_year_id = $1 ORDER BY high_school, start_date ASC
    )
    RETURNING term_id, name, high_school
  `,

  /**
   * Get terms for academic year
   * Params: school (public.school enum), academic_year
   */
  selectTermsByAcademicYear: `
    SELECT 
      t.term_id,
      t.school,
      t.school_id,
      t.name,
      t.start_date,
      t.end_date,
      t.academic_year,
      t.is_active,
      t.high_school,
      t.created_at,
      t.updated_at,
      s.name as school_name
    FROM terms t
    LEFT JOIN schools s ON t.school_id = s.school_id
    WHERE t.school = $1 
      AND t.academic_year = $2
    ORDER BY t.start_date ASC
  `
};

module.exports = termQueries;