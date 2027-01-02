// src/controllers/term.controller.js

const db = require('../config/database');
const termQueries = require('../queries/term.queries');
const logger = require('../logger');
const { settingsOf } = require('../services/secondary/settings');

async function resolveSchoolId(school) {
  const { rows } = await db.query('SELECT school_id FROM schools WHERE school_code = $1', [school]);
  return rows[0]?.school_id || null;
}

/** After a term was turned on: the one that was on before goes off. */
const turnOffOthers = (school, termId) => db.query(termQueries.deactivateTermsBeside, [school, termId]);

/** The database's own rules about terms (high_school_05_terms.sql), in its words. */
const refused = (res, error) => (error.code === 'SM409' ? res.status(409).json({ status: 'failed', message: error.message }) : null);

/** A term only for Grades 9 to 12 needs a school that teaches them. -> true when answered */
async function noHighSchool(res, school, highSchool) {
  if (!highSchool || (await settingsOf(school)).enabled) return false;
  res.status(400).json({ status: 'failed', message: 'Turn on high school in School Settings first.' });
  return true;
}

/**
 * Helper function to convert term row to camelCase
 */
const mapTermToResponse = (term) => ({
  termId: term.term_id,
  school: term.school,
  schoolId: term.school_id,
  name: term.name,
  startDate: term.start_date,
  endDate: term.end_date,
  academicYear: term.academic_year,
  isActive: term.is_active,
  // Only for Grades 9 to 12; the other terms are then for the other grades.
  highSchool: Boolean(term.high_school),
  createdAt: term.created_at,
  updatedAt: term.updated_at,
  schoolName: term.school_name
});

/**
 * GET /api/terms?school=SCHOOL_ENUM
 * Get all terms for a school
 */
const getTermsBySchool = async (req, res) => {
  const school = req.user.school;
  const schoolYearId = req.schoolYear?.schoolYearId || null;

  try {
    const { rows } = await db.query(termQueries.selectTermsBySchool, [school, schoolYearId]);
    return res.status(200).json({
      status: 'success',
      data: rows.map(mapTermToResponse)
    });
  } catch (error) {
    logger.error('Error fetching terms by school:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching terms'
    });
  }
};

/**
 * GET /api/terms/school-id/:schoolId
 * Get all terms for a school by school_id
 */
const getTermsBySchoolId = async (req, res) => {
  const { schoolId } = req.params;
  
  if (!schoolId) {
    return res.status(400).json({
      status: 'failed',
      message: 'School ID is required'
    });
  }

  try {
    const { rows } = await db.query(termQueries.selectTermsBySchoolId, [schoolId, req.user.school]);
    return res.status(200).json({
      status: 'success',
      data: rows.map(mapTermToResponse)
    });
  } catch (error) {
    logger.error('Error fetching terms by school ID:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching terms'
    });
  }
};

/**
 * GET /api/terms/by-name?termName=TERM_NAME&school=SCHOOL_ENUM
 * Get a single term by name and school
 */
const getTermByNameAndSchool = async (req, res) => {
  const { termName } = req.query;
  const school = req.user.school;

  if (!termName) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term name is required'
    });
  }

  try {
    const { rows } = await db.query(termQueries.selectTermByNameAndSchool, [termName, school, req.schoolYear?.schoolYearId ?? null]);
    
    if (rows.length === 0) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }

    return res.status(200).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    logger.error('Error fetching term by name and school:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching term'
    });
  }
};

/**
 * GET /api/terms/active?school=SCHOOL_ENUM
 * Get active term for a school
 */
const getActiveTermBySchool = async (req, res) => {
  const school = req.user.school;

  try {
    const { rows } = await db.query(termQueries.selectActiveTermBySchool, [school]);
    
    if (rows.length === 0) {
      return res.status(404).json({
        status: 'failed',
        message: 'No active term found for this school'
      });
    }

    // Where the high school has terms of its own, the one that is on comes along.
    const highSchool = rows.slice(1).find((t) => t.high_school);
    return res.status(200).json({
      status: 'success',
      data: { ...mapTermToResponse(rows[0]), ...(highSchool && { highSchoolTerm: mapTermToResponse(highSchool) }) }
    });
  } catch (error) {
    logger.error('Error fetching active term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching active term'
    });
  }
};

/**
 * GET /api/terms/current?school=SCHOOL_ENUM&date=YYYY-MM-DD
 * Get current term by date for a school
 */
const getCurrentTermBySchool = async (req, res) => {
  const { date } = req.query;
  const school = req.user.school;

  const currentDate = date || new Date().toISOString().split('T')[0];

  try {
    const { rows } = await db.query(termQueries.selectCurrentTermBySchool, [school, currentDate]);
    
    if (rows.length === 0) {
      return res.status(404).json({
        status: 'failed',
        message: 'No current term found for this school and date'
      });
    }

    return res.status(200).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    logger.error('Error fetching current term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching current term'
    });
  }
};

/**
 * GET /api/terms/:id
 * Get term by ID
 */
const getTermById = async (req, res) => {
  const { id } = req.params;
  
  if (!id) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term ID is required'
    });
  }

  try {
    const { rows } = await db.query(termQueries.selectTermById, [id]);
    
    // Another school's term reads as missing.
    if (rows.length === 0 || String(rows[0].school) !== String(req.user.school)) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }

    return res.status(200).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    logger.error('Error fetching term by ID:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching term'
    });
  }
};

/**
 * POST /api/terms
 * Create new term
 */
const createTerm = async (req, res) => {
  const {
    schoolId,
    name,
    startDate,
    endDate,
    academicYear,
    isActive,
    highSchool
  } = req.body;
  const school = req.user.school;

  // Validation
  if (!name) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term name is required'
    });
  }

  if (!startDate || !endDate) {
    return res.status(400).json({
      status: 'failed',
      message: 'Start date and end date are required'
    });
  }

  if (!academicYear) {
    return res.status(400).json({
      status: 'failed',
      message: 'Academic year is required'
    });
  }

  if (!req.schoolYear) {
    return res.status(400).json({
      status: 'failed',
      message: 'No school year context for this request'
    });
  }

  try {
    if (await noHighSchool(res, school, highSchool)) return undefined;

    const resolvedSchoolId = schoolId || await resolveSchoolId(school);

    const { rows } = await db.query(termQueries.insertTerm, [
      school,
      resolvedSchoolId || null,
      name,
      startDate,
      endDate,
      academicYear,
      isActive || false,
      req.schoolYear.schoolYearId,
      Boolean(highSchool)
    ]);
    if (isActive) await turnOffOthers(school, rows[0].term_id);

    return res.status(201).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    if (error.constraint === 'valid_date_range') {
      return res.status(400).json({
        status: 'failed',
        message: 'Start date must be before end date'
      });
    }
    
    if (refused(res, error)) return undefined;
    logger.error('Error creating term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error creating term'
    });
  }
};

/**
 * PUT /api/terms/:id
 * Update term
 */
const updateTerm = async (req, res) => {
  const { id } = req.params;
  const {
    name,
    startDate,
    endDate,
    academicYear,
    isActive,
    highSchool
  } = req.body;

  if (!id) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term ID is required'
    });
  }

  if (!name) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term name is required'
    });
  }

  try {
    if (await noHighSchool(res, req.user.school, highSchool)) return undefined;

    const { rows } = await db.query(termQueries.updateTerm, [
      name,
      startDate,
      endDate,
      academicYear,
      isActive || false,
      id,
      req.user.school,
      typeof highSchool === 'boolean' ? highSchool : null
    ]);

    if (rows.length === 0) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }
    if (isActive) await turnOffOthers(req.user.school, id);

    return res.status(200).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    if (error.constraint === 'valid_date_range') {
      return res.status(400).json({
        status: 'failed',
        message: 'Start date must be before end date'
      });
    }
    
    if (refused(res, error)) return undefined;
    logger.error('Error updating term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error updating term'
    });
  }
};

/**
 * PUT /api/terms/:id/activate
 * Set term as active (the one of its kind that was active no longer is)
 */
const activateTerm = async (req, res) => {
  const { id } = req.params;
  
  if (!id) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term ID is required'
    });
  }

  try {
    // First get the term to find its school
    const { rows: termRows } = await db.query(termQueries.selectTermById, [id]);
    
    // Another school's term reads as missing.
    if (termRows.length === 0 || String(termRows[0].school) !== String(req.user.school)) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }

    const school = termRows[0].school;

    const { rows } = await db.query(termQueries.setTermActive, [id, school]);
    await turnOffOthers(school, id);

    return res.status(200).json({
      status: 'success',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    logger.error('Error activating term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error activating term'
    });
  }
};

/**
 * PUT /api/terms/:id/status
 * Update term status (active/inactive)
 */
const updateTermStatus = async (req, res) => {
  const { id } = req.params;
  const { isActive } = req.body;
  
  if (!id) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term ID is required'
    });
  }

  if (typeof isActive !== 'boolean') {
    return res.status(400).json({
      status: 'failed',
      message: 'isActive must be a boolean value'
    });
  }

  try {
    // First get the term to find its school
    const { rows: termRows } = await db.query(termQueries.selectTermById, [id]);
    
    // Another school's term reads as missing.
    if (termRows.length === 0 || String(termRows[0].school) !== String(req.user.school)) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }

    const school = termRows[0].school;

    if (isActive) {
      const { rows } = await db.query(termQueries.setTermActive, [id, school]);
      await turnOffOthers(school, id);
      return res.status(200).json({
        status: 'success',
        data: mapTermToResponse(rows[0])
      });
    } else {
      // If deactivating, just set this term to inactive
      const { rows } = await db.query(termQueries.setTermInactive, [id, school]);
      return res.status(200).json({
        status: 'success',
        data: mapTermToResponse(rows[0])
      });
    }
  } catch (error) {
    logger.error('Error updating term status:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error updating term status'
    });
  }
};

/**
 * DELETE /api/terms/:id
 * Delete term
 */
const deleteTerm = async (req, res) => {
  const { id } = req.params;
  
  if (!id) {
    return res.status(400).json({
      status: 'failed',
      message: 'Term ID is required'
    });
  }

  try {
    const { rows } = await db.query(termQueries.deleteTerm, [id, req.user.school]);
    
    if (rows.length === 0) {
      return res.status(404).json({
        status: 'failed',
        message: 'Term not found'
      });
    }

    return res.status(200).json({
      status: 'success',
      message: 'Term deleted successfully',
      data: mapTermToResponse(rows[0])
    });
  } catch (error) {
    logger.error('Error deleting term:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error deleting term'
    });
  }
};

/**
 * GET /api/terms/academic-year?school=SCHOOL_ENUM&year=2024-2025
 * Get terms for a specific academic year
 */
const getTermsByAcademicYear = async (req, res) => {
  const { year } = req.query;
  const school = req.user.school;

  if (!year) {
    return res.status(400).json({
      status: 'failed',
      message: 'Academic year parameter is required'
    });
  }

  try {
    const { rows } = await db.query(termQueries.selectTermsByAcademicYear, [school, year]);
    return res.status(200).json({
      status: 'success',
      data: rows.map(mapTermToResponse)
    });
  } catch (error) {
    logger.error('Error fetching terms by academic year:', error);
    return res.status(500).json({
      status: 'failed',
      message: 'Error fetching terms'
    });
  }
};

module.exports = {
  getTermsBySchool,
  getTermsBySchoolId,
  getTermByNameAndSchool,
  getActiveTermBySchool,
  getCurrentTermBySchool,
  getTermById,
  createTerm,
  updateTerm,
  activateTerm,
  updateTermStatus,
  deleteTerm,
  getTermsByAcademicYear
};