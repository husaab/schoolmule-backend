const { reportStoragePath, studentReportPath } = require('../../../services/reportStorage');
const studentQueries = require('../../../queries/student.queries');

const SID = '11111111-1111-4111-8111-111111111111';
const OTHER = '22222222-2222-4222-8222-222222222222';

describe('reportStoragePath', () => {
  const base = { school: 'Play Ground', studentName: 'Sam  Example', term: 'Term 1', studentId: SID };

  it.each([
    ['report_card', '4', 'Sam  Example_Term 1_report_card.pdf'],
    ['report_card', 'JK', 'Sam_Example_Term_1_jk_report_card.pdf'],
    ['report_card', 'SK', 'Sam_Example_Term_1_sk_report_card.pdf'],
    ['progress_report', '4', 'Sam_Example_Term_1_progress_report.pdf'],
    ['progress_report', 'JK', 'Sam_Example_Term_1_jk_progress_report.pdf'],
    ['progress_report', 'sk', 'Sam_Example_Term_1_sk_progress_report.pdf'],
  ])('%s grade %s goes in the year and student folder', (docType, grade, file) => {
    expect(reportStoragePath({ ...base, docType, grade, yearLabel: '2026-2027' }))
      .toBe(`PLAYGROUND/2026-2027/${SID}/${file}`);
  });

  it('next year\'s Term 1 has its own file; reprinting this year\'s replaces itself', () => {
    const p = (yearLabel) => reportStoragePath({ ...base, docType: 'report_card', grade: '4', yearLabel });
    expect(p('2025-2026')).not.toBe(p('2026-2027'));
    expect(p('2026-2027')).toBe(p('2026-2027'));
  });

  it('two students with the same name never share a file', () => {
    const p = (studentId) => reportStoragePath({ ...base, docType: 'progress_report', grade: '4', yearLabel: '2026-2027', studentId });
    expect(p(SID)).not.toBe(p(OTHER));
  });

  it('a student record with no school year still gets its own folder', () => {
    expect(reportStoragePath({ ...base, docType: 'progress_report', grade: '4', yearLabel: null }))
      .toBe(`PLAYGROUND/${SID}/Sam_Example_Term_1_progress_report.pdf`);
  });

  it('a year label can\'t add folders or climb out of the school\'s', () => {
    const p = (yearLabel) => reportStoragePath({ ...base, docType: 'progress_report', grade: '4', yearLabel });
    expect(p('2026/2027')).toBe(`PLAYGROUND/2026-2027/${SID}/Sam_Example_Term_1_progress_report.pdf`);
    expect(p('../2026')).toBe(`PLAYGROUND/2026/${SID}/Sam_Example_Term_1_progress_report.pdf`);
    expect(p('..')).toBe(`PLAYGROUND/${SID}/Sam_Example_Term_1_progress_report.pdf`);
  });

  it('refuses to build a path without the student id', () => {
    expect(() => reportStoragePath({ ...base, docType: 'report_card', grade: '4', yearLabel: '2026-2027', studentId: undefined }))
      .toThrow('studentId');
  });
});

describe('studentReportPath', () => {
  const student = { name: 'Sam Example', school: 'PLAYGROUND', grade: '4' };

  it('uses the label of the student record\'s own school year', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [{ label: '2025-2026' }] }) };
    await expect(studentReportPath(client, { docType: 'progress_report', studentId: SID, student, term: 'Term 1' }))
      .resolves.toBe(`PLAYGROUND/2025-2026/${SID}/Sam_Example_Term_1_progress_report.pdf`);
    expect(client.query).toHaveBeenCalledWith(studentQueries.selectStudentYearLabel, [SID]);
  });

  it('works when the record has no school year', async () => {
    const client = { query: jest.fn().mockResolvedValue({ rows: [] }) };
    await expect(studentReportPath(client, { docType: 'report_card', studentId: SID, student, term: 'Term 1' }))
      .resolves.toBe(`PLAYGROUND/${SID}/Sam Example_Term 1_report_card.pdf`);
  });
});
