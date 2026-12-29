// Anyone can name a school since self-serve sign-up, and these PDFs are HTML
// rendered by a browser: the name and the lines beside it must print as typed.

const { getReportCardHTML } = require('../../../templates/reportCardTemplate');
const { getAlHaadiT2ReportCardHTML } = require('../../../templates/alHaadiT2ReportCardTemplate');
const { getStudentSummaryHTML } = require('../../../templates/studentSummaryTemplate');
const { getStudentSummaryHTMLHorizontal } = require('../../../templates/studentSummaryTemplateHorizontal');

const card = { schoolAssets: {}, student: { name: 'Adam Test', grade: '5', oen: '', homeroomTeacher: 'Ms. Rivera', daysOfAbsence: 0, school: 'PLAYGROUND' }, term: 'Term 1', generatedDate: 'Nov 6, 2026' };
const summary = {
  student: { name: 'Adam Test', grade: '5' }, classInfo: { subject: 'Math', teacher_name: 'Ms. Rivera' }, term: { name: 'Term 1' },
  assessments: [], studentAssessments: [], calculatedGrade: 72,
};

describe.each([
  ['report card', (schoolInfo) => getReportCardHTML({ ...card, schoolInfo, feedbacks: [], subjects: [] })],
  ['First / Second / Final report card', (schoolInfo) => getAlHaadiT2ReportCardHTML({ ...card, schoolInfo, feedbacksT1: [], feedbacksT2: [], subjects: [] })],
  ['portrait summary', (schoolInfo) => getStudentSummaryHTML({ ...summary, schoolInfo })],
  ['landscape summary', (schoolInfo) => getStudentSummaryHTMLHorizontal({ ...summary, schoolInfo })],
])("the %s's header", (_name, render) => {
  it('prints the name, address, phone and email as typed', () => {
    const html = render({
      name: 'Maple & Grove <Academy>', address: '1 <b>Test</b> Street', phone: '<i>555</i>', email: '"office"@maple.example.test',
    });
    expect(html).toContain('<div class="school-name">Maple &amp; Grove &lt;Academy&gt;</div>');
    expect(html).toContain('1 &lt;b&gt;Test&lt;/b&gt; Street');
    expect(html).toContain('&lt;i&gt;555&lt;/i&gt;');
    expect(html).toContain('&quot;office&quot;@maple.example.test');
    for (const raw of ['<Academy>', '<b>Test', '<i>555']) expect(html).not.toContain(raw);
  });

  it('leaves an ordinary header as it was', () => {
    const html = render({ name: 'Test School', address: '1 Test Street, Toronto', phone: '555-0100', email: 'office@school.example.test' });
    expect(html).toContain('<div class="school-name">Test School</div>');
    expect(html).toContain('1 Test Street, Toronto');
    expect(html).toContain('555-0100 | office@school.example.test');
  });
});
