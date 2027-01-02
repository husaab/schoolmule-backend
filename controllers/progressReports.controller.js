const db = require("../config/database");
const progressReportsQueries = require("../queries/progressReports.queries");
const schoolAssetsQueries = require("../queries/schoolAssets.queries");
const studentQueries = require("../queries/student.queries");
const classQueries = require("../queries/class.queries");
const termQueries = require("../queries/term.queries");
const { parseReportDate } = require('../services/kindergartenProgressReport');
const logger = require("../logger");
const { createPDFBuffer, launchPDFBrowser } = require('../utils/pdfGenerator');
const supabase = require('../config/supabaseClient');
const { getProgressReportHTML } = require('../templates/progressReportTemplate');
// Report engine (REPORT_ENGINE): see services/reportEngine/generate.js.
const { withReportEngine, reportEngineSession, progressReportResult } = require('../services/reportEngine/generate');
const { applySubjectLayout, loadSubjectLayout } = require('../services/reportEngine/subjectLayout');
const { visibleReports } = require('../middleware/requireReportAccess');
const { studentReportPath } = require('../services/reportStorage');
const { wordingOf } = require('../services/schools/reportWording');

/**
 * Resolve a class's own term name (canonical, via the terms FK). Progress-report
 * feedback is anchored to the class's term, never a teacher-selected term, so it
 * can't be mis-tagged into the wrong term.
 * @returns {Promise<string|null>}
 */
async function resolveClassTerm(classId) {
  const { rows } = await db.query(classQueries.selectClassTerm, [classId]);
  return rows[0]?.term || null;
}

const toCamel = row => ({
  id: row.id,
  studentId: row.student_id,
  classId: row.class_id,
  term: row.term,
  coreStandards: row.core_standards,
  workHabit: row.work_habit,
  behavior: row.behavior,
  comment: row.comment,
  createdAt: row.created_at,
  // Additional fields for joined queries
  subject: row.subject,
  classGrade: row.class_grade,
  teacherName: row.teacher_name,
  studentName: row.student_name,
  studentGrade: row.student_grade
});

// Get progress report feedback for a student in a specific class and term
const getProgressReportFeedback = async (req, res) => {
  try {
    const { studentId, classId } = req.params;

    if (!studentId || !classId) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID and Class ID are required'
      });
    }

    // Read under the class's own term, matching how feedback is written.
    const term = await resolveClassTerm(classId);
    if (!term) {
      return res.status(404).json({ status: 'error', message: 'Class not found or has no assigned term' });
    }

    const result = await db.query(progressReportsQueries.getProgressReportFeedback, [studentId, classId, term]);
    
    res.json({
      status: 'success',
      data: result.rows[0] ? toCamel(result.rows[0]) : null
    });
  } catch (error) {
    logger.error('Error fetching progress report feedback:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch progress report feedback',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Create or update progress report feedback for a student in a class
const upsertProgressReportFeedback = async (req, res) => {
  try {
    const { studentId, classId } = req.params;
    // term is ignored if sent — it's derived from the class below.
    const { coreStandards, workHabit, behavior, comment } = req.body;

    if (!studentId || !classId) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID and Class ID are required'
      });
    }

    const term = await resolveClassTerm(classId);
    if (!term) {
      return res.status(400).json({ status: 'error', message: 'Class not found or has no assigned term' });
    }

    const result = await db.query(progressReportsQueries.upsertProgressReportFeedback, [
      studentId,
      classId,
      term,
      coreStandards || null,
      workHabit || null,
      behavior || null,
      comment || null
    ]);

    res.json({
      status: 'success',
      message: 'Progress report feedback saved successfully',
      data: toCamel(result.rows[0])
    });
  } catch (error) {
    logger.error('Error saving progress report feedback:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to save progress report feedback',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get all progress report feedback for a student across all classes
const getStudentProgressReportFeedback = async (req, res) => {
  try {
    const { studentId } = req.params;

    if (!studentId) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID is required'
      });
    }

    const result = await db.query(progressReportsQueries.getStudentProgressReportFeedback, [studentId]);
    
    res.json({
      status: 'success',
      data: result.rows.map(toCamel)
    });
  } catch (error) {
    logger.error('Error fetching student progress report feedback:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch student progress report feedback',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get all progress report feedback for a class and term
const getClassProgressReportFeedback = async (req, res) => {
  try {
    const { classId } = req.params;

    if (!classId) {
      return res.status(400).json({
        status: 'error',
        message: 'Class ID is required'
      });
    }

    // The class has exactly one term — read feedback under it, ignoring any term param.
    const term = await resolveClassTerm(classId);
    if (!term) {
      return res.status(400).json({ status: 'error', message: 'Class not found or has no assigned term' });
    }

    const result = await db.query(progressReportsQueries.getClassProgressReportFeedback, [classId, term]);
    
    res.json({
      status: 'success',
      data: result.rows.map(toCamel)
    });
  } catch (error) {
    logger.error('Error fetching class progress report feedback:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch class progress report feedback',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Delete progress report feedback
const deleteProgressReportFeedback = async (req, res) => {
  try {
    const { studentId, classId } = req.params;
    const { term = 'General' } = req.query;

    if (!studentId || !classId) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID and Class ID are required'
      });
    }

    const result = await db.query(progressReportsQueries.deleteProgressReportFeedback, [studentId, classId, term]);
    
    if (result.rowCount === 0) {
      return res.status(404).json({
        status: 'error',
        message: 'Progress report feedback not found'
      });
    }

    res.json({
      status: 'success',
      message: 'Progress report feedback deleted successfully'
    });
  } catch (error) {
    logger.error('Error deleting progress report feedback:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to delete progress report feedback',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Create progress report record (for tracking generated reports)
const createProgressReport = async (req, res) => {
  try {
    // The school is always the caller's (a body `school` is ignored); the
    // route keeps filePath inside the school's own folder.
    const { studentId, term, studentName, grade, filePath } = req.body;
    const { school } = req.user;

    if (!studentId || !term) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID and term are required'
      });
    }

    const result = await db.query(progressReportsQueries.createProgressReport, [
      studentId,
      term,
      studentName || null,
      grade || null,
      filePath || null,
      school || null
    ]);

    res.json({
      status: 'success',
      message: 'Progress report created successfully',
      data: result.rows[0]
    });
  } catch (error) {
    logger.error('Error creating progress report:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to create progress report',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get progress reports for a student
const getStudentProgressReports = async (req, res) => {
  try {
    const { studentId } = req.params;

    if (!studentId) {
      return res.status(400).json({
        status: 'error',
        message: 'Student ID is required'
      });
    }

    const result = await db.query(progressReportsQueries.getStudentProgressReports, [studentId]);

    // A parent sees a progress report only once it has been emailed to the family.
    res.json({
      status: 'success',
      data: visibleReports(req, result.rows)
    });
  } catch (error) {
    logger.error('Error fetching student progress reports:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch student progress reports',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Get progress reports by term and school
const getProgressReportsByTermAndSchool = async (req, res) => {
  try {
    const { term } = req.params;
    const school = req.user.school;

    if (!term) {
      return res.status(400).json({
        status: 'error',
        message: 'Term is required'
      });
    }

    const result = await db.query(progressReportsQueries.getProgressReportsByTermAndSchool,
      [term, school, req.schoolYear?.schoolYearId || null]);
    
    res.json({
      status: 'success',
      data: result.rows
    });
  } catch (error) {
    logger.error('Error fetching progress reports by term and school:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to fetch progress reports',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// A report that can't be made from the data as it stands (no classes in the
// term, no such term): the caller is told why. Logged as a warning, not an
// error, so a bulk run over a class doesn't look like an outage to Observe.
// One class shared with the report engine (same name, message and status as
// the one declared here before), so the engine's skips answer the same way.
const { ReportSkip } = require('../services/reportEngine/data/errors');

// Generate single progress report
const generateProgressReport = async (req, res) => {
  try {
    const { studentId, term } = req.body;

    if (!studentId || !term) {
      return res.status(400).json({ 
        status: 'error', 
        message: 'Missing studentId or term' 
      });
    }

    // Printed on JK/SK progress reports; other grades don't print a date.
    const { reportDate, error: dateError } = parseReportDate(req.body);
    if (dateError) return res.status(400).json({ status: 'error', message: dateError });

    const result = await generateSingleProgressReport(studentId, term, { reportDate });
    
    res.json({
      status: 'success',
      message: 'Progress report generated and uploaded successfully',
      data: result
    });
  } catch (error) {
    if (error instanceof ReportSkip) {
      logger.warn({ reason: error.message }, 'Progress report not generated');
      return res.status(error.status).json({ status: 'error', message: error.message });
    }
    logger.error('Error generating progress report:', error);
    res.status(500).json({
      status: 'error',
      message: 'Failed to generate progress report',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Generate multiple progress reports in bulk
const generateProgressReportsBulk = async (req, res) => {
  try {
    const { studentIds, term } = req.body;

    if (!Array.isArray(studentIds) || !term) {
      return res.status(400).json({
        status: 'error',
        message: 'Missing or invalid studentIds or term'
      });
    }

    // Printed on JK/SK progress reports; other grades don't print a date.
    const { reportDate, error: dateError } = parseReportDate(req.body);
    if (dateError) return res.status(400).json({ status: 'error', message: dateError });

    const successes = [];
    const failures = [];

    // One Chromium launch for the whole batch instead of one per student —
    // launching Puppeteer per report is the dominant cost in bulk generation.
    let browser = null;
    // Report engine: its own browser for the batch, launched only if it prints.
    const engine = reportEngineSession();
    try {
      browser = await launchPDFBrowser();

      for (const studentId of studentIds) {
        try {
          const result = await generateSingleProgressReport(studentId, term, { browser, reportDate, engine });
          successes.push({ studentId, message: 'Progress report generated successfully', data: result });
        } catch (error) {
          if (error instanceof ReportSkip) logger.warn({ studentId, term, reason: error.message }, 'Skipped a progress report');
          else logger.error({ err: error, studentId, term }, 'Failed to generate progress report');
          failures.push({ studentId, error: error.message || 'Unknown error' });
        }
      }
    } finally {
      if (browser) await browser.close();
      await engine.close();
    }

    res.json({
      status: 'completed',
      term,
      generated: successes,
      failed: failures
    });
  } catch (error) {
    logger.error({ err: error }, 'Error in bulk progress report generation');
    res.status(500).json({
      status: 'error',
      message: 'Failed to generate progress reports',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// Report engine: REPORT_ENGINE=new prints with the template that resolves for
// the student's grade and term (none, or an engine error: the legacy path
// below); =shadow prints legacy and also lays it out with the engine, no
// upload; unset = legacy only. JK/SK students route on to the JK/SK
// generators, which don't run the engine a second time.
const generateSingleProgressReport = (studentId, term, opts = {}) => withReportEngine(
  { docType: 'progress_report', studentId, term, opts, shape: progressReportResult },
  (legacyOpts) => legacyGenerateSingleProgressReport(studentId, term, legacyOpts),
);

// Helper function to generate a single progress report.
// opts.browser — a shared Puppeteer browser to reuse (bulk flows pass one so
// the whole batch pays a single Chromium launch); omit it for a one-off report.
// opts.reportDate — YYYY-MM-DD printed on JK/SK progress reports (null: today).
const legacyGenerateSingleProgressReport = async (studentId, term, opts = {}) => {
  // 1. Get student information
  const { rows: studentRows } = await db.query(studentQueries.selectStudentById, [studentId]);
  if (studentRows.length === 0) {
    throw new ReportSkip('Student not found', 404);
  }
  const student = studentRows[0];

  // Route JK/SK students to their dedicated progress report generators
  if (student.grade === 'JK') {
    const { generateSingleJKProgressReport } = require('./jk.controller');
    return generateSingleJKProgressReport(studentId, term, opts);
  }
  if (student.grade === 'SK') {
    const { generateSingleSKProgressReport } = require('./sk.controller');
    return generateSingleSKProgressReport(studentId, term, opts);
  }

  // 2. Get homeroom teacher name
  const { rows: teacherRows } = await db.query(`
    SELECT username
    FROM users
    WHERE user_id = $1
  `, [student.homeroom_teacher_id]);
  const homeroomTeacher = teacherRows.length > 0 ? teacherRows[0].username : 'N/A';

  // 3. Resolve the selected term to its term_id so classes can be scoped to it.
  // A progress report must contain only the classes (and their feedback/work
  // habits) that belong to the term being generated — never a mix of terms.
  const { rows: termRows } = await db.query(termQueries.selectTermByNameForStudent, [term, student.school, studentId]);
  if (termRows.length === 0) {
    throw new ReportSkip(`Term "${term}" not found for school`);
  }
  const termId = termRows[0].term_id;

  // 4. Get the classes the student is enrolled in for this term only
  const { rows: classRows } = await db.query(`
    SELECT c.class_id, c.subject,
           COALESCE(NULLIF(btrim(c.report_teacher_name), ''), c.teacher_name) AS teacher_name,
           c.grade as class_grade,
           c.progress_comments_only, c.progress_goals
    FROM class_students cs
    JOIN classes c ON cs.class_id = c.class_id
    WHERE cs.student_id = $1
      AND c.term_id = $2
    ORDER BY c.subject
  `, [studentId, termId]);

  if (classRows.length === 0) {
    throw new ReportSkip(`Student not enrolled in any classes for ${term}`);
  }

  // 5. Get progress report feedback for each class
  let progressData = [];
  for (const classInfo of classRows) {
    const { rows: feedbackRows } = await db.query(
      progressReportsQueries.getProgressReportFeedback,
      [studentId, classInfo.class_id, term]
    );

    const feedback = feedbackRows.length > 0 ? feedbackRows[0] : null;
    // A goals-and-comment class (Salaat) prints its goals and the comment only.
    const commentsOnly = classInfo.progress_comments_only === true;

    progressData.push({
      subject: classInfo.subject,
      teacherName: classInfo.teacher_name,
      classGrade: classInfo.class_grade,
      coreStandards: feedback && !commentsOnly ? feedback.core_standards : null,
      workHabit: feedback && !commentsOnly ? feedback.work_habit : null,
      behavior: feedback && !commentsOnly ? feedback.behavior : null,
      comment: feedback ? feedback.comment : null,
      commentsOnly,
      goals: commentsOnly ? classInfo.progress_goals : null,
    });
  }
  // The school's subject headings, when it has them (else A to Z, no headings).
  progressData = applySubjectLayout(progressData, await loadSubjectLayout(db, student.school), 'subject');

  // 6. Get school information (if available)
  const { rows: schoolRows } = await db.query(`
    SELECT school_id, name, address, phone, email, report_wording
    FROM schools
    WHERE school_code = $1
  `, [student.school]);
  
  const schoolInfo = schoolRows.length > 0 ? schoolRows[0] : {
    name: student.school || 'School Name',
    address: '',
    phone: '',
    email: ''
  };

  // 7. Get school assets if school exists
  let schoolAssets = null;
  if (schoolRows.length > 0) {
    const { rows: assetRows } = await db.query(schoolAssetsQueries.getSchoolAssetsBySchoolId, [schoolRows[0].school_id]);
    
    if (assetRows.length > 0) {
      const assets = assetRows[0];
      schoolAssets = {};
      
      // Generate signed URLs for assets
      if (assets.logo_path) {
        const { data: logoData } = await supabase.storage
          .from('school-assets')
          .createSignedUrl(assets.logo_path, 3600); // 1 hour
        schoolAssets.logoUrl = logoData?.signedUrl;
      }
      
      if (assets.principal_signature_path) {
        const { data: signatureData } = await supabase.storage
          .from('school-assets')
          .createSignedUrl(assets.principal_signature_path, 3600);
        schoolAssets.principalSignatureUrl = signatureData?.signedUrl;
      }
      
      if (assets.school_stamp_path) {
        const { data: stampData } = await supabase.storage
          .from('school-assets')
          .createSignedUrl(assets.school_stamp_path, 3600);
        schoolAssets.schoolStampUrl = stampData?.signedUrl;
      }
    }
  }

  // 8. Generate HTML template
  const htmlContent = getProgressReportHTML({
    schoolInfo,
    student: {
      name: student.name,
      grade: student.grade,
      oen: student.oen,
      homeroomTeacher
    },
    term,
    progressData,
    generatedDate: new Date().toLocaleDateString(),
    schoolAssets,
    wording: wordingOf(schoolRows[0])
  });

  // 9. Generate PDF buffer (reuse the batch's browser when provided)
  const pdfBuffer = await createPDFBuffer(htmlContent, { browser: opts.browser });

  // 10. Upload to Supabase storage
  const fileName = await studentReportPath(db, { docType: 'progress_report', studentId, student, term });

  const { error } = await supabase
    .storage
    .from('progress-reports')
    .upload(fileName, pdfBuffer, {
      contentType: 'application/pdf',
      upsert: true
    });

  if (error) {
    logger.error('Supabase upload error:', error);
    throw new Error('Upload to storage failed');
  }

  // 11. Save record to database
  const { rows: recordRows } = await db.query(progressReportsQueries.createProgressReport, [
    studentId,
    term,
    student.name,
    student.grade,
    fileName,
    student.school
  ]);

  return {
    studentId,
    studentName: student.name,
    term,
    filePath: fileName,
    recordId: recordRows[0]
  };
};

// Delete progress report
const deleteProgressReport = async (req, res) => {
  try {
    const { filePath } = req.query;

    if (!filePath) {
      return res.status(400).json({ 
        status: 'error', 
        message: 'filePath is required' 
      });
    }

    // Delete from Supabase Storage
    const { error } = await supabase.storage
      .from('progress-reports')
      .remove([filePath]);

    if (error) {
      logger.error('Supabase delete error:', error);
      return res.status(500).json({ 
        status: 'error', 
        message: 'Failed to delete file from storage' 
      });
    }

    // Remove from database table
    await db.query('DELETE FROM progress_reports WHERE file_path = $1', [filePath]);

    res.json({ 
      status: 'success', 
      message: 'Progress report deleted successfully' 
    });
  } catch (error) {
    logger.error('Delete progress report error:', error);
    res.status(500).json({ 
      status: 'error', 
      message: 'Failed to delete progress report' 
    });
  }
};

// Bulk delete progress reports (storage files + database records)
const deleteProgressReportsBulk = async (req, res) => {
  const { filePaths } = req.body;

  if (!Array.isArray(filePaths) || filePaths.length === 0 ||
      !filePaths.every((p) => typeof p === 'string' && p.length > 0)) {
    return res.status(400).json({ status: 'failed', message: 'filePaths must be a non-empty array of strings' });
  }

  try {
    // Delete from Supabase Storage (remove accepts an array of paths)
    const { data: removed, error } = await supabase.storage
      .from('progress-reports')
      .remove(filePaths);

    if (error) {
      logger.error({ err: error }, 'Supabase bulk delete error');
      return res.status(500).json({ status: 'failed', message: 'Failed to delete files from storage' });
    }

    // remove() silently skips paths it couldn't delete; still clear the DB rows
    // so the UI isn't left pointing at unreachable files, but record the mismatch
    if (!removed || removed.length !== filePaths.length) {
      logger.warn(
        { expected: filePaths.length, actual: removed ? removed.length : 0 },
        'Supabase bulk remove count mismatch'
      );
    }

    await db.query('DELETE FROM progress_reports WHERE file_path = ANY($1::text[])', [filePaths]);

    return res.status(200).json({ status: 'success', deleted: filePaths, message: 'Progress reports deleted' });
  } catch (err) {
    logger.error({ err }, 'Bulk delete progress reports error');
    return res.status(500).json({ status: 'failed', message: 'Server error' });
  }
};

// Bulk upsert progress report feedback for multiple students
const upsertBulkProgressReportFeedback = async (req, res) => {
  const { feedbackEntries } = req.body;

  if (!Array.isArray(feedbackEntries) || feedbackEntries.length === 0) {
    return res.status(400).json({
      status: 'failed',
      message: 'Missing or empty feedbackEntries array'
    });
  }

  // Validate all entries first. term is ignored if sent — derived from the class.
  const validationErrors = [];
  for (let i = 0; i < feedbackEntries.length; i++) {
    const entry = feedbackEntries[i];
    if (!entry.studentId || !entry.classId) {
      validationErrors.push({ index: i, studentId: entry.studentId, error: 'Missing required fields' });
    }
  }

  if (validationErrors.length > 0) {
    return res.status(400).json({
      status: 'failed',
      message: 'Validation failed for some entries',
      data: { updated: 0, failed: validationErrors.length, errors: validationErrors }
    });
  }

  // Resolve each distinct class's term once; a class with no term fails the batch.
  const classTermById = new Map();
  for (const classId of new Set(feedbackEntries.map(e => e.classId))) {
    const term = await resolveClassTerm(classId);
    if (!term) {
      return res.status(400).json({
        status: 'failed',
        message: `Class ${classId} not found or has no assigned term`,
        data: { updated: 0, failed: feedbackEntries.length }
      });
    }
    classTermById.set(classId, term);
  }

  try {
    await db.query('BEGIN');
    let successCount = 0;

    for (const entry of feedbackEntries) {
      const { studentId, classId, coreStandards, workHabit, behavior, comment } = entry;
      const term = classTermById.get(classId); // class-derived, never client-sent

      const coreStandardsValue = coreStandards === '' ? null : (coreStandards || null);
      const workHabitValue = workHabit === '' ? null : (workHabit || null);
      const behaviorValue = behavior === '' ? null : (behavior || null);
      const commentValue = comment === '' ? null : (comment || null);

      await db.query(progressReportsQueries.upsertProgressReportFeedback, [
        studentId, classId, term,
        coreStandardsValue, workHabitValue, behaviorValue, commentValue
      ]);
      successCount++;
    }

    await db.query('COMMIT');

    return res.status(200).json({
      status: 'success',
      message: `Saved ${successCount} progress report entries`,
      data: { updated: successCount, failed: 0 }
    });
  } catch (err) {
    await db.query('ROLLBACK');
    logger.error('Bulk progress report transaction failed:', err);
    return res.status(500).json({
      status: 'failed',
      message: 'Error saving bulk progress report feedback — all changes rolled back',
      data: { updated: 0, failed: feedbackEntries.length, errors: [{ error: err.message }] }
    });
  }
};

module.exports = {
  getProgressReportFeedback,
  upsertProgressReportFeedback,
  upsertBulkProgressReportFeedback,
  getStudentProgressReportFeedback,
  getClassProgressReportFeedback,
  deleteProgressReportFeedback,
  createProgressReport,
  getStudentProgressReports,
  getProgressReportsByTermAndSchool,
  generateProgressReport,
  generateProgressReportsBulk,
  deleteProgressReport,
  deleteProgressReportsBulk,
  // The report generation worker prints with it (services/reportGeneration/worker.js).
  generateSingleProgressReport,
};