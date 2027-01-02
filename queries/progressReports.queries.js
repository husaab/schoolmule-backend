// Get progress report feedback for a specific student, class, and term
const getProgressReportFeedback = `
  SELECT
    id,
    student_id,
    class_id,
    term,
    core_standards,
    work_habit,
    behavior,
    comment,
    created_at
  FROM progress_report_feedback
  WHERE student_id = $1 AND class_id = $2 AND term = $3
`;

// Upsert progress report feedback (ON CONFLICT replaces separate create/update)
const upsertProgressReportFeedback = `
  INSERT INTO progress_report_feedback (student_id, class_id, term, core_standards, work_habit, behavior, comment)
  VALUES ($1, $2, $3, $4, $5, $6, $7)
  ON CONFLICT (student_id, class_id, term) DO UPDATE
  SET
    core_standards = EXCLUDED.core_standards,
    work_habit = EXCLUDED.work_habit,
    behavior = EXCLUDED.behavior,
    comment = EXCLUDED.comment,
    created_at = NOW()
  RETURNING *
`;

// Get all progress report feedback for a student across all classes
const getStudentProgressReportFeedback = `
  SELECT
    prf.id,
    prf.student_id,
    prf.class_id,
    prf.term,
    prf.core_standards,
    prf.work_habit,
    prf.behavior,
    prf.comment,
    prf.created_at,
    c.subject,
    c.grade as class_grade,
    c.teacher_name,
    c.progress_comments_only,
    (SELECT sc.report_wording FROM schools sc WHERE sc.school_code = c.school) AS report_wording
  FROM progress_report_feedback prf
  JOIN classes c ON prf.class_id = c.class_id
  WHERE prf.student_id = $1
  ORDER BY c.subject ASC
`;

// Get all progress report feedback for a class and term
const getClassProgressReportFeedback = `
  SELECT
    prf.id,
    prf.student_id,
    prf.class_id,
    prf.term,
    prf.core_standards,
    prf.work_habit,
    prf.behavior,
    prf.comment,
    prf.created_at,
    s.name as student_name,
    s.grade as student_grade
  FROM progress_report_feedback prf
  JOIN students s ON prf.student_id = s.student_id
  WHERE prf.class_id = $1 AND prf.term = $2
  ORDER BY s.name ASC
`;

// Delete progress report feedback
const deleteProgressReportFeedback = `
  DELETE FROM progress_report_feedback
  WHERE student_id = $1 AND class_id = $2 AND term = $3
`;

// Create progress report record
const createProgressReport = `
  INSERT INTO progress_reports (
    student_id,
    term,
    student_name,
    grade,
    file_path,
    school
  )
  VALUES ($1, $2, $3, $4, $5, $6)
  ON CONFLICT (student_id, term)
  DO UPDATE SET
    student_name = EXCLUDED.student_name,
    grade = EXCLUDED.grade,
    file_path = EXCLUDED.file_path,
    school = EXCLUDED.school,
    generated_at = NOW()
  RETURNING *
`;

// Get all progress reports for a student
const getStudentProgressReports = `
  SELECT 
    student_id,
    term,
    student_name,
    grade,
    file_path,
    generated_at,
    school,
    email_sent,
    email_sent_at,
    email_sent_by
  FROM progress_reports
  WHERE student_id = $1
  ORDER BY generated_at DESC
`;

// Get progress reports by term and school
const getProgressReportsByTermAndSchool = `
  SELECT 
    pr.student_id,
    pr.term,
    pr.student_name,
    pr.grade,
    pr.file_path,
    pr.generated_at,
    pr.school,
    pr.email_sent,
    pr.email_sent_at,
    pr.email_sent_by
  FROM progress_reports pr
  JOIN students s ON s.student_id = pr.student_id
  WHERE pr.term = $1 AND pr.school = $2
    AND ($3::uuid IS NULL OR s.school_year_id = $3)
  ORDER BY pr.student_name ASC
`;

// Get progress report by student and term
const getProgressReportByStudentAndTerm = `
  SELECT 
    student_id,
    term,
    student_name,
    grade,
    file_path,
    generated_at,
    school,
    email_sent,
    email_sent_at,
    email_sent_by
  FROM progress_reports
  WHERE student_id = $1 AND term = $2 AND school = $3
`;

// Update email status for progress report
const updateProgressReportEmailStatus = `
  UPDATE progress_reports
  SET 
    email_sent = $3,
    email_sent_at = $4,
    email_sent_by = $5
  WHERE student_id = $1 AND term = $2
  RETURNING *
`;

module.exports = {
  getProgressReportFeedback,
  upsertProgressReportFeedback,
  getStudentProgressReportFeedback,
  getClassProgressReportFeedback,
  deleteProgressReportFeedback,
  createProgressReport,
  getStudentProgressReports,
  getProgressReportsByTermAndSchool,
  getProgressReportByStudentAndTerm,
  updateProgressReportEmailStatus
};