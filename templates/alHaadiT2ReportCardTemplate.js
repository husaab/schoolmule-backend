/**
 * Al Haadi Academy — Term 2 Report Card HTML Template (grades 1-8)
 *
 * Variant of the standard report card (reportCardTemplate.js) selected when
 * school = ALHAADIACADEMY and the generation term is Term 2. Each subject
 * card shows three grade rows instead of one:
 *
 *   First Term  — the student's Term 1 grade in the subject
 *   Second Term — the student's Term 2 grade
 *   Final Term  — (T1 + T2) / 2, only when both terms have a grade
 *
 * Missing values (T1-only courses, mid-year joiners, ungraded terms) render
 * as an em-dash. Work Habits / Behaviour carry forward per term — the First
 * Term row shows the Term 1 feedback, the Second Term row shows Term 2's;
 * teacher comments come from Term 2 feedback only. Display follows the
 * standard convention: grades 1-3 show letter grades, grades 4-8 show
 * percentages (1 decimal).
 *
 * Self-contained per-variant template (same pattern as
 * alHaadiReportCardJKTemplate.js) — layout CSS is copied, not imported, so
 * changes to the standard template can never shift this card.
 */

const { formatCommentHTML } = require('../utils/commentFormatter')
const { formatReportMark } = require('./reportCardTemplate')
const { escapeHtml } = require('./emailLayout')
const { modifiedNote } = require('../utils/modifiedMark')

function getAlHaadiT2ReportCardHTML({
  schoolInfo,
  schoolAssets,
  student,
  term,
  subjects, // Array<{ subject, t1: number|null, t2: number|null, final: number|null, t1Modified?, t2Modified?, finalModified?, modifiedLabels? }>
  feedbacksT1, // Term 1 feedback rows: [{ subject, work_habits, behavior, comment, ... }]
  feedbacksT2, // Term 2 feedback rows (same shape; also the source of comments)
  generatedDate
}) {
  const { name, grade, oen, homeroomTeacher, daysOfAbsence, school } = student;
  const { logoUrl, principalSignatureUrl, schoolStampUrl } = schoolAssets || {};
  const {
    name: schoolName = school,
    address: schoolAddress = '',
    phone: schoolPhone = '',
    email: schoolEmail = ''
  } = schoolInfo || {};

  // Grades 1-3 show letters, 4-8 show percentages — same rule as the
  // standard template's grade cell.
  // null = structural dash (subject not in that term); 'I' = enrolled but no
  // evidence; below 50 = 'R'; otherwise letter / percent.
  const formatGrade = (value) => {
    if (value == null) return '—';
    return formatReportMark(value, grade);
  };

  // Generate subject cards grouped into pages (2 per page max, vertically centered)
  const generateSubjectCard = (sub) => {
    const fbT1 = (feedbacksT1 || []).find(fb => fb.subject === sub.subject);
    const fbT2 = (feedbacksT2 || []).find(fb => fb.subject === sub.subject);
    // Comments come from Term 2 feedback only.
    const comment = fbT2?.comment ? formatCommentHTML(fbT2.comment) : '';

    return `
      <div class="subject-card">
        <div class="subject-header">${escapeHtml(sub.subject)}</div>
        <table class="grades-table">
          <thead>
            <tr>
              <th class="term-col">Term</th>
              <th>Grade</th>
              <th>Work Habits</th>
              <th>Behaviour</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="term-cell">First Term</td>
              <td class="grade-cell">${formatGrade(sub.t1)}${sub.t1Modified ? '*' : ''}</td>
              <td class="habit-cell">${escapeHtml(fbT1?.work_habits || '-')}</td>
              <td class="habit-cell">${escapeHtml(fbT1?.behavior || '-')}</td>
            </tr>
            <tr>
              <td class="term-cell">Second Term</td>
              <td class="grade-cell">${formatGrade(sub.t2)}${sub.t2Modified ? '*' : ''}</td>
              <td class="habit-cell">${escapeHtml(fbT2?.work_habits || '-')}</td>
              <td class="habit-cell">${escapeHtml(fbT2?.behavior || '-')}</td>
            </tr>
            <tr class="final-term-row">
              <td class="term-cell">Final Term</td>
              <td class="grade-cell">${formatGrade(sub.final)}${sub.finalModified ? '*' : ''}</td>
              <td class="habit-cell"></td>
              <td class="habit-cell"></td>
            </tr>
          </tbody>
        </table>
        ${sub.t1Modified || sub.t2Modified || sub.finalModified ? `<div class="modified-note">${escapeHtml(modifiedNote(sub.modifiedLabels))}</div>` : ''}
        <div class="comment-header">Teacher Comments</div>
        <div class="comment-box">${comment || '<span class="no-comment">No comments provided</span>'}</div>
      </div>
    `;
  };

  // Group subjects into pairs and wrap each pair in a page container
  const subjectPages = [];
  for (let i = 0; i < subjects.length; i += 2) {
    const card1 = generateSubjectCard(subjects[i]);
    const card2 = subjects[i + 1] ? generateSubjectCard(subjects[i + 1]) : '';
    const isLastPage = i + 2 >= subjects.length;

    subjectPages.push(`
      <div class="subject-page">
        ${card1}
        ${card2}
      </div>
      ${!isLastPage ? '<div class="page-break"></div>' : ''}
    `);
  }
  const subjectCards = subjectPages.join('');

  const academicYear = getAcademicYear();

  // Build school contact line
  const contactParts = [];
  if (schoolAddress) contactParts.push(schoolAddress);
  if (schoolPhone) contactParts.push(schoolPhone);
  if (schoolEmail) contactParts.push(schoolEmail);
  const contactLine = contactParts.join(' | ');

  return `
    <!DOCTYPE html>
    <html lang="en">
    <head>
      <meta charset="UTF-8" />
      <meta name="viewport" content="width=device-width, initial-scale=1.0" />
      <title>Report Card - ${escapeHtml(name)}</title>
      <style>
        :root {
          --primary-blue: #2c5aa0;
          --light-blue: #d6e4f0;
          --lighter-blue: #e8f0f8;
          --text-primary: #333333;
          --text-secondary: #666666;
          --border-color: #cccccc;
          --white: #ffffff;
          --light-gray: #f8f9fa;
        }

        * {
          margin: 0;
          padding: 0;
          box-sizing: border-box;
        }

        body {
          font-family: 'Georgia', 'Cambria', serif;
          font-size: 11pt;
          color: var(--text-primary);
          background: var(--white);
          line-height: 1.4;
          padding: 5px;
          position: relative;
        }

        .container {
          max-width: 210mm;
          margin: 0 auto;
          position: relative;
          background: var(--white);
        }

        /* Corner Logo - positioned at top right of page */
        .corner-logo {
          position: absolute;
          top: 0;
          right: 0;
          width: 100px;
          height: auto;
          object-fit: contain;
          z-index: 1000;
        }

        /* Header Section */
        .header {
          text-align: center;
          margin-bottom: 25px;
          padding-bottom: 15px;
          border-bottom: 3px solid var(--primary-blue);
        }

        .school-name {
          font-size: 28px;
          font-weight: bold;
          color: var(--text-primary);
          margin-bottom: 5px;
          text-transform: uppercase;
          letter-spacing: 1px;
        }

        .school-contact {
          font-size: 11px;
          color: var(--text-secondary);
          margin-bottom: 15px;
        }

        .report-title {
          display: inline-block;
          font-size: 18px;
          font-weight: bold;
          color: var(--text-primary);
          margin-top: 10px;
          padding: 10px 30px;
          background: var(--light-blue);
          border: 1px solid var(--border-color);
        }

        /* Student Info Grid */
        .student-info {
          margin-bottom: 20px;
          padding: 15px 20px;
          border: 1px solid var(--border-color);
          border-radius: 5px;
        }

        .student-info-grid {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 10px 40px;
        }

        .info-item {
          display: flex;
          gap: 8px;
        }

        .info-label {
          font-weight: bold;
          color: var(--text-primary);
          min-width: 150px;
          font-size: 11pt;
        }

        .info-value {
          color: var(--text-primary);
          font-size: 11pt;
        }

        /* Work Habits Legend - Horizontal Row Layout */
        .work-habits-legend {
          margin-bottom: 20px;
          text-align: center;
        }

        .legend-title-box {
          display: inline-block;
          background: var(--light-blue);
          border: 1px solid var(--border-color);
          padding: 8px 20px;
          font-weight: bold;
          font-size: 12pt;
          color: var(--text-primary);
          margin-bottom: 10px;
        }

        .work-habits-table {
          width: 100%;
          border-collapse: collapse;
          margin-top: 5px;
          text-align: left;
        }

        .work-habits-table th,
        .work-habits-table td {
          border: 1px solid var(--border-color);
          padding: 10px 15px;
          text-align: center;
          font-size: 11pt;
        }

        .work-habits-table th {
          background: var(--white);
          font-weight: normal;
        }

        .work-habits-table td {
          background: var(--white);
          font-weight: bold;
          font-size: 14pt;
        }

        /* Achievement Legend */
        .achievement-legend {
          margin-bottom: 25px;
          text-align: center;
        }

        .achievement-table {
          text-align: left;
          width: 100%;
          border-collapse: collapse;
          margin-top: 5px;
        }

        .achievement-table th {
          background: var(--light-gray);
          border: 1px solid var(--border-color);
          padding: 8px 12px;
          font-weight: bold;
          font-size: 10pt;
          text-align: center;
        }

        .achievement-table td {
          border: 1px solid var(--border-color);
          padding: 6px 10px;
          font-size: 10pt;
          text-align: center;
        }

        .achievement-table .level-cell {
          font-weight: bold;
          background: var(--lighter-blue);
        }

        .achievement-table .description-cell {
          text-align: left;
          font-size: 9pt;
          line-height: 1.3;
        }

        /* Subject Cards */
        .subjects-section {
          margin-bottom: 20px;
        }

        .section-title {
          font-size: 14pt;
          font-weight: bold;
          color: var(--primary-blue);
          margin-bottom: 15px;
          padding-bottom: 5px;
          border-bottom: 2px solid var(--primary-blue);
        }

        /* Container for 2 subject cards per page */
        .subject-page {
          display: flex;
          flex-direction: column;
          justify-content: center;
          gap: 40px;
          min-height: 500px;
          padding: 20px 0;
        }

        .subject-card {
          border: 1px solid var(--border-color);
          border-radius: 5px;
          overflow: hidden;
          page-break-inside: avoid;
        }

        /* Force page break after every 2 subject cards */
        .page-break {
          page-break-after: always;
          break-after: page;
          height: 0;
          margin: 0;
          padding: 0;
        }

        .subject-header {
          background: var(--primary-blue);
          padding: 10px 15px;
          font-weight: bold;
          font-size: 12pt;
          color: var(--white);
        }

        .grades-table {
          width: 100%;
          border-collapse: collapse;
        }

        .grades-table th {
          background: var(--light-gray);
          padding: 8px 15px;
          font-weight: bold;
          font-size: 10pt;
          border: 1px solid var(--border-color);
          text-align: center;
        }

        .grades-table td {
          padding: 8px 15px;
          border: 1px solid var(--border-color);
          text-align: center;
          background: var(--white);
        }

        .term-col {
          width: 130px;
        }

        .term-cell {
          font-weight: bold;
          font-size: 10pt;
          text-align: left;
          background: var(--light-gray);
        }

        .grade-cell {
          font-weight: bold;
          font-size: 13pt;
          color: var(--primary-blue);
        }

        .final-term-row .term-cell,
        .final-term-row .grade-cell {
          background: var(--lighter-blue);
        }

        .habit-cell {
          font-weight: bold;
          font-size: 12pt;
        }

        .modified-note {
          padding: 6px 15px;
          font-size: 9.5pt;
          font-style: italic;
          color: #515b69;
          border-top: 1px solid var(--border-color);
        }

        .comment-header {
          background: var(--light-gray);
          padding: 8px 15px;
          font-weight: bold;
          font-size: 10pt;
          color: var(--text-primary);
          border-top: 1px solid var(--border-color);
        }

        .comment-box {
          padding: 12px 15px;
          min-height: 50px;
          background: var(--white);
          font-size: 10pt;
          line-height: 1.5;
          color: var(--text-primary);
          border-left: 4px solid var(--primary-blue);
        }

        .no-comment {
          color: #999;
          font-style: italic;
        }

        /* Footer Section - keep all together, no breaks inside */
        .footer {
          margin-top: 20px;
          padding-top: 15px;
          border-top: 1px solid var(--border-color);
          page-break-inside: avoid;
          break-inside: avoid;
        }

        .footer-signatures {
          display: flex;
          justify-content: space-around;
          align-items: flex-end;
          margin-bottom: 15px;
          min-height: 70px;
        }

        .signature-block {
          text-align: center;
          min-width: 150px;
        }

        .signature-image {
          max-height: 50px;
          max-width: 120px;
          object-fit: contain;
          margin-bottom: 5px;
        }

        .stamp-image {
          max-height: 60px;
          max-width: 60px;
          object-fit: contain;
        }

        .signature-line {
          border-top: 1px solid var(--text-primary);
          padding-top: 5px;
          font-size: 9pt;
          color: var(--text-secondary);
          margin-top: 8px;
        }

        .footer-info {
          text-align: center;
          font-size: 9pt;
          color: var(--text-secondary);
          margin-top: 15px;
        }

        .generation-date {
          margin-top: 10px;
          font-size: 9pt;
          color: #888;
        }

        /* Print Styles */
        @page {
          size: A4;
          margin: 18mm;
        }

        @media print {
          body {
            margin: 0;
            padding: 0;
            -webkit-print-color-adjust: exact !important;
            print-color-adjust: exact !important;
            position: relative;
          }

          .corner-logo {
            position: absolute !important;
            top: 0 !important;
            right: 0 !important;
            width: 100px !important;
            height: auto !important;
          }

          .container {
            padding: 0;
            max-width: none;
          }

          .subject-card {
            page-break-inside: avoid;
          }

          .subject-page {
            min-height: auto;
            gap: 50px;
            padding: 30px 0;
          }

          .footer {
            page-break-inside: avoid;
            break-inside: avoid;
          }
        }
      </style>
    </head>
    <body>
      ${logoUrl ? `<img src="${logoUrl}" alt="School Logo" class="corner-logo" />` : ''}

      <div class="container">
        <!-- Header -->
        <div class="header">
          <div class="school-name">${escapeHtml(schoolName)}</div>
          ${contactLine ? `<div class="school-contact">${escapeHtml(contactLine)}</div>` : ''}
          <div class="report-title">FINAL TERM REPORT CARD ${academicYear}</div>
        </div>

        <!-- Student Information Grid -->
        <div class="student-info">
          <div class="student-info-grid">
            <div class="info-item">
              <span class="info-label">Name of Student:</span>
              <span class="info-value">${escapeHtml(name)}</span>
            </div>
            <div class="info-item">
              <span class="info-label">OEN:</span>
              <span class="info-value">${escapeHtml(oen || 'N/A')}</span>
            </div>
            <div class="info-item">
              <span class="info-label">Days of Absence:</span>
              <span class="info-value">${daysOfAbsence ?? 0}</span>
            </div>
            <div class="info-item">
              <span class="info-label">Grade:</span>
              <span class="info-value">${escapeHtml(grade)}</span>
            </div>
            <div class="info-item">
              <span class="info-label">Homeroom Teacher:</span>
              <span class="info-value">${escapeHtml(homeroomTeacher)}</span>
            </div>
          </div>
        </div>

        <!-- Work Habits & Behaviour Legend - Horizontal Row -->
        <div class="work-habits-legend">
          <div class="legend-title-box">WORK HABITS & BEHAVIOUR</div>
          <table class="work-habits-table">
            <thead>
              <tr>
                <th>Needs Improvement</th>
                <th>Satisfactory</th>
                <th>Good</th>
                <th>Excellent</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>N</td>
                <td>S</td>
                <td>G</td>
                <td>E</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Achievement of Curriculum Expectations Legend -->
        <div class="achievement-legend">
          <div class="legend-title-box">ACHIEVEMENT OF THE CURRICULUM EXPECTATIONS</div>
          <table class="achievement-table">
            <thead>
              <tr>
                <th style="width: 60px;">Letter</th>
                <th style="width: 70px;">Percent</th>
                <th style="width: 70px;">Level</th>
                <th>Description</th>
              </tr>
            </thead>
            <tbody>
              <tr>
                <td>A+</td>
                <td>90-100</td>
                <td rowspan="3" class="level-cell">Level 4</td>
                <td rowspan="3" class="description-cell">The student demonstrates capabilities beyond expectations for their level. Achievement surpasses the provincial standard.</td>
              </tr>
              <tr>
                <td>A</td>
                <td>85-89</td>
              </tr>
              <tr>
                <td>A-</td>
                <td>80-84</td>
              </tr>
              <tr>
                <td>B+</td>
                <td>77-79</td>
                <td rowspan="3" class="level-cell">Level 3</td>
                <td rowspan="3" class="description-cell">The student has demonstrated the required knowledge and skills with a high degree of effectiveness. Achievement surpasses the provincial standard.</td>
              </tr>
              <tr>
                <td>B</td>
                <td>73-76</td>
              </tr>
              <tr>
                <td>B-</td>
                <td>70-72</td>
              </tr>
              <tr>
                <td>C+</td>
                <td>67-69</td>
                <td rowspan="3" class="level-cell">Level 2</td>
                <td rowspan="3" class="description-cell">The student has demonstrated the required knowledge and skills with considerable effectiveness. Achievement meets the provincial standard.</td>
              </tr>
              <tr>
                <td>C</td>
                <td>63-66</td>
              </tr>
              <tr>
                <td>C-</td>
                <td>60-62</td>
              </tr>
              <tr>
                <td>D+</td>
                <td>57-59</td>
                <td rowspan="3" class="level-cell">Level 1</td>
                <td rowspan="3" class="description-cell">The student has demonstrated the required knowledge and skills with some effectiveness. Achievement approaches the provincial standard.</td>
              </tr>
              <tr>
                <td>D</td>
                <td>53-56</td>
              </tr>
              <tr>
                <td>D-</td>
                <td>50-52</td>
              </tr>
            </tbody>
          </table>
        </div>

        <!-- Subject Cards -->
        <div class="subjects-section">
          <div class="section-title">Academic Achievement</div>
          ${subjectCards}
        </div>

        <!-- Footer -->
        <div class="footer">
          ${principalSignatureUrl || schoolStampUrl ? `
          <div class="footer-signatures">
            <div class="signature-block">
              ${principalSignatureUrl ? `<img src="${principalSignatureUrl}" alt="Principal Signature" class="signature-image" />` : ''}
              <div class="signature-line">Principal's Signature</div>
            </div>
            <div class="signature-block">
              ${schoolStampUrl ? `<img src="${schoolStampUrl}" alt="School Stamp" class="stamp-image" />` : ''}
              <div class="signature-line">School Stamp</div>
            </div>
          </div>
          ` : ''}

          <div class="footer-info">
            <div class="generation-date">Created on ${generatedDate || new Date().toLocaleDateString('en-CA')}</div>
          </div>
        </div>
      </div>
    </body>
    </html>
  `;
}

/**
 * Get academic year string (e.g., "2025-2026")
 */
function getAcademicYear() {
  const now = new Date();
  const year = now.getFullYear();
  const month = now.getMonth(); // 0-indexed

  // Academic year typically starts in September
  if (month >= 8) { // September or later
    return `${year}-${year + 1}`;
  } else {
    return `${year - 1}-${year}`;
  }
}

module.exports = { getAlHaadiT2ReportCardHTML };
