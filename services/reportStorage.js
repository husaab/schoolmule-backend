// Where a report PDF is kept in Storage. Every generator, legacy and engine,
// gets its path here:
//
//   <SCHOOL>/<school year>/<student_id>/<file name>
//
// The upload replaces whatever is already at the path, so the path must name
// one report: without the year, this year's Term 1 replaced last year's; without
// the student, two children with the same name shared a file. The file name is
// what a download is saved as, so it stays readable.
//
// Reports made before this keep the path stored on their row (file_path):
// opening, emailing and deleting all read that column, never this helper.

const studentQueries = require('../queries/student.queries');
const { gradeText } = require('./reportEngine/data/format');

const underscored = (s) => String(s).replace(/\s+/g, '_');

/** A school-year label as one folder name: no slashes, no dots to climb with. */
const yearFolder = (label) => String(label ?? '').trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');

/**
 * The file name each legacy generator has always used: the grades 1-8 report
 * card keeps the name and term as typed, the others use underscores.
 */
function reportFileName({ docType, studentName, grade, term }) {
  const g = gradeText(grade);
  const kindergarten = g === 'JK' || g === 'SK' ? `_${g.toLowerCase()}` : '';
  if (docType === 'report_card' && !kindergarten) return `${studentName}_${term}_report_card.pdf`;
  return `${underscored(studentName)}_${underscored(term)}${kindergarten}_${docType}.pdf`;
}

/**
 * @param {{ docType: 'report_card'|'progress_report', school: string, studentId: string,
 *           studentName: string, grade: string, term: string, yearLabel: string|null }} report
 */
function reportStoragePath({ docType, school, studentId, studentName, grade, term, yearLabel }) {
  if (!studentId) throw new Error('reportStoragePath: studentId is required');
  const folder = String(school).replace(/\s+/g, '').toUpperCase();
  return [folder, yearFolder(yearLabel), studentId, reportFileName({ docType, studentName, grade, term })]
    .filter(Boolean)
    .join('/');
}

/** The path for a student's report, in the folder of the student record's own school year. */
async function studentReportPath(client, { docType, studentId, student, grade = student.grade, term }) {
  const { rows } = await client.query(studentQueries.selectStudentYearLabel, [studentId]);
  return reportStoragePath({
    docType,
    school: student.school,
    studentId,
    studentName: student.name,
    grade,
    term,
    yearLabel: rows[0]?.label ?? null,
  });
}

module.exports = { reportStoragePath, studentReportPath };
