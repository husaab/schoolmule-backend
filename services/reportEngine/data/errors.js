// services/reportEngine/data/errors.js
//
// A report that can't be made from the data as it stands (no such student,
// no such term, no classes in the term). Same name, message and status as
// the legacy ReportSkip in controllers/progressReports.controller.js:317,
// which isn't exported; when the controllers move onto this assembler they
// should import this one instead of declaring their own.

class ReportSkip extends Error {
  constructor(message, status = 422) {
    super(message);
    this.name = 'ReportSkip';
    this.status = status;
  }
}

/** Grades 9 to 12: what a request for the wrong document answers, wherever it is caught. */
const NO_PROGRESS_REPORT = 'Grades 9 to 12 get report cards, not progress reports.';

module.exports = { ReportSkip, NO_PROGRESS_REPORT };
