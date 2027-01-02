// templates/transcriptTemplate.js
//
// The Ontario Student Transcript on a landscape Letter page, laid out like the
// Ministry's form of June 2026. `official` is for the Ministry's blank form (the
// coloured paper schools order): everything is printed but the Ontario logo and
// the form number, which are the Ministry's. An unofficial copy says so across
// every page. No school can change this layout.

const { escapeHtml: h, mulishFontFaces } = require('./printKit');

const ROWS_PER_PAGE = 23;
const date = (iso) => (iso ? iso.split('-') : ['', '', '']);
const box = (label, value, width, cls = '') => `<div class="f ${cls}" style="width:${width}%"><b>${label}</b><span>${h(value)}</span></div>`;
const dateBox = (label, iso, width) => {
  const [y, m, d] = date(iso);
  return `<div class="f" style="width:${width}%"><b>${label}</b><span class="ymd"><i>Year</i><i>Month</i><i>Day</i><em>${y}</em><em>${m}</em><em>${d}</em></span></div>`;
};
const tick = (on, label) => `<div class="tick"><i>${on ? 'X' : ''}</i>${label}</div>`;
const requirement = (label, { met, na }, width) => `<div class="f req" style="width:${width}%"><b>${label}</b>${tick(met, 'Successfully Completed')}${tick(na, 'N/A')}</div>`;
// A long title is set smaller rather than cut.
const size = (title) => (title.length > 95 ? ' class="xs"' : title.length > 70 ? ' class="sm"' : '');
const row = (r) => `<tr><td>${r.year}</td><td>${r.month}</td><td>${h(r.level)}</td><td${size(r.title)}>${h(r.title)}</td><td>${h(r.code)}</td><td>${h(r.mark)}</td><td>${h(r.credit)}</td><td>${h(r.compulsory)}</td><td>${h(r.note)}</td></tr>`;
const EMPTY = `<tr>${'<td></td>'.repeat(9)}</tr>`;

function page(c, rows, n, of, official) {
  const last = n === of;
  const { student: s, school } = c;
  const [dipYear, dipMonth] = date(last ? c.diploma?.on : null);
  const na = { met: false, na: false };
  const boxes = last ? c.boxes : { hours: na, literacy: na, online: na, financial_literacy: na };
  return `<section class="${official ? '' : 'copy'}">
  ${official ? '' : '<div class="mark"><p>UNOFFICIAL COPY</p></div>'}
  <header>
    <span class="logo">${official ? '' : 'Unofficial copy. Not an Ontario Student Transcript.'}</span>
    <h1>${official ? 'ONTARIO STUDENT TRANSCRIPT' : 'STUDENT TRANSCRIPT, UNOFFICIAL COPY'}</h1>
    <span class="issue"><span><b>Date of Issue</b>${(c.issuedOn ?? '').replaceAll('-', '/')}</span><span><b>Page</b>${n} of ${of}</span></span>
  </header>
  <div class="frame">
    <div class="line">${box('Surname', s.lastName, 21)}${box('Given Names', s.givenNames, 25)}${box('OEN/MIN', s.oen, 16)}${box('Student Number', '', 17)}${dateBox('Date of Birth', s.birthDate, 21)}</div>
    <div class="line">${box('Name of District School Board / School Authority', school.boardName, 30)}${box('Number', school.boardNumber, 10)}${box('Name of School', school.name, 29)}${box('Number', school.number, 10)}${dateBox('Date of Entry', s.enteredOn, 21)}</div>
    <table>
      <colgroup><col style="width:4.2%"><col style="width:4.2%"><col style="width:6%"><col><col style="width:8%"><col style="width:7.5%"><col style="width:7%"><col style="width:8.5%"><col style="width:9%"></colgroup>
      <thead>
        <tr><th colspan="2">Date</th><th rowspan="2">Course Grade/Level</th><th rowspan="2">Course Title</th><th rowspan="2">Course Code</th><th rowspan="2">Percentage Grade</th><th rowspan="2">Credit</th><th rowspan="2">Compulsory</th><th rowspan="2">Note</th></tr>
        <tr><th>Year</th><th>Month</th></tr>
      </thead>
      <tbody>${rows.map(row).join('')}${EMPTY.repeat(ROWS_PER_PAGE - rows.length)}</tbody>
      <tfoot><tr><td colspan="6">SUMMARY OF CREDITS</td><td>${last ? c.totals.credits : ''}</td><td>${last ? c.totals.compulsory : ''}</td><td></td></tr></tfoot>
    </table>
    <div class="line">${requirement('Community Involvement', boxes.hours, 17)}${requirement('Secondary School Literacy Requirement', boxes.literacy, 20)}${requirement('Secondary School Online Learning Requirement', boxes.online, 21)}${requirement('Financial Literacy Graduation Requirement', boxes.financial_literacy, 20)}${box('Specialized Program', '', 22)}</div>
    <div class="line end">${box('Diploma or Certificate', last ? c.diploma?.name : '', 46)}<div class="f" style="width:14%"><b>Date of Issue</b><span class="ymd two"><i>Year</i><i>Month</i><em>${dipYear}</em><em>${dipMonth}</em></span></div>${official ? box('Authorization', school.principal, 40, 'sign') : box('Authorization', 'Unofficial copy: not authorized', 40, 'none')}</div>
  </div>
  <footer>
    <p>The collection and maintenance of this information are authorized under the Education Act, R.S.O., 1990, c. E.2, s. 266. Users of this information are supervisory officers and the principal and teachers of the school.
    ${official ? 'This is the official record of the student’s educational history. ' : ''}The contact person regarding the collection of this information is the principal of the school.</p>
    ${official ? '<p>Valid only on the Ministry of Education’s transcript form, signed by the principal.</p>' : ''}
  </footer>
</section>`;
}

const CSS = `
@page { size: 11in 8.5in; margin: 0; }
* { box-sizing: border-box; margin: 0; }
body { font-family: 'Mulish', Arial, sans-serif; color: #000; font-size: 8.6pt; }
section { position: relative; width: 11in; height: 8.5in; padding: .36in .45in .3in; overflow: hidden; break-after: page; }
section:last-child { break-after: auto; }
b { font-weight: 700; } i, em { font-style: normal; }
header { display: flex; align-items: flex-end; height: .44in; padding-bottom: .05in; }
header h1 { flex: 1; text-align: center; font-size: 13pt; letter-spacing: .02em; }
header .logo, header .issue { width: 2.35in; } header .logo { font-size: 7.5pt; font-weight: 700; }
header .issue { display: flex; justify-content: flex-end; gap: .3in; } header .issue b { display: block; font-size: 6.2pt; }
.frame { border: 1.4pt solid #000; border-radius: 7pt; overflow: hidden; }
.line { display: flex; border-bottom: .7pt solid #000; } .line.end { border-bottom: 0; }
.f { padding: 2pt 5pt 2pt; min-height: .36in; border-right: .7pt solid #000; overflow: hidden; } .f:last-child { border-right: 0; }
.f > b { display: block; font-size: 6.2pt; white-space: nowrap; } .f > span { display: block; padding-top: 2pt; font-size: 9pt; overflow-wrap: anywhere; }
.f .ymd { display: grid; grid-template-columns: 1.3fr 1fr 1fr; padding-top: 0; } .f .ymd.two { grid-template-columns: 1.3fr 1fr; } .ymd i { font-size: 5.8pt; } .ymd em { font-size: 9pt; }
.line.end .f { min-height: .46in; } .sign span { padding-top: 15pt !important; text-align: right; font-size: 8pt !important; } .none span { color: #444; }
.req { min-height: .46in; } .tick { display: flex; align-items: center; gap: 5pt; font-size: 7.4pt; margin-top: 2.2pt; } .tick i { width: 10pt; height: 10pt; border: .8pt solid #000; text-align: center; font-size: 7.6pt; line-height: 8.6pt; font-weight: 700; }
table { width: 100%; border-collapse: collapse; table-layout: fixed; border-top: .7pt solid #000; border-bottom: .7pt solid #000; }
th { font-size: 6.4pt; font-weight: 700; line-height: 1.15; padding: 1.5pt 2pt; border: .7pt solid #000; border-top: 0; }
td { height: .192in; padding: 0 4pt; border-left: .7pt solid #000; border-right: .7pt solid #000; text-align: center; white-space: nowrap; overflow: hidden; }
th:first-child, td:first-child { border-left: 0; } th:last-child, td:last-child { border-right: 0; } thead tr:nth-child(2) th:last-child { border-right: .7pt solid #000; }
tbody td:nth-child(4) { text-align: left; } td.sm { font-size: 7.4pt; } td.xs { font-size: 6.2pt; }
tfoot td { border-top: 1.2pt solid #000; font-weight: 700; } tfoot td:first-child { text-align: right; font-size: 7.6pt; }
footer { padding-top: 4pt; font-size: 6pt; line-height: 1.35; }
.mark { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; } .mark p { transform: rotate(-32deg); font-size: 66pt; font-weight: 700; letter-spacing: .04em; white-space: nowrap; color: rgba(0, 0, 0, .09); }`;

function renderTranscript(contents, { official }) {
  const pages = [];
  for (let i = 0; i === 0 || i < contents.rows.length; i += ROWS_PER_PAGE) pages.push(contents.rows.slice(i, i + ROWS_PER_PAGE));
  return `<!DOCTYPE html><html lang="en"><head><meta charset="utf-8"><title>${official ? 'Ontario Student Transcript' : 'Unofficial copy'}</title><style>${mulishFontFaces()}${CSS}</style></head><body>${
    pages.map((rows, i) => page(contents, rows, i + 1, pages.length, official)).join('')}</body></html>`;
}

module.exports = { renderTranscript, ROWS_PER_PAGE };
