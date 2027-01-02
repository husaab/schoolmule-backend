// templates/tuitionStatementTemplate.js
//
// The tuition statement a family gets for a period: Letter, portrait, black
// on white so it prints and photocopies cleanly. The one renderer: the
// preview, the download, the test email, every send and the history all
// print this from the same snapshot (services/finance/statements/build.js).
//
// Never prints QuickBooks ids, private notes, warnings, grant or
// school-subsidy invoices, or anything about another family: the snapshot
// holds none of them.

const { mulishFontFaces, escapeHtml } = require('./printKit');
const { formatMoney, formatDay, asOfText } = require('../services/finance/statements/message');

const CHARGE_COLUMNS = [
  ['tuition', 'Tuition'],
  ['registration', 'Registration'],
  ['discounts', 'Discounts'],
  ['subsidyDeduction', 'Subsidy'],
  ['other', 'Other'],
];

const money = (v) => escapeHtml(formatMoney(v));

/** The charge columns worth a column: only when the period has more than tuition. */
function chargeColumns(months) {
  const used = CHARGE_COLUMNS.filter(([key]) => months.some((m) => Math.abs(m.charges[key] || 0) > 0.004));
  if (used.length <= 1 && (used.length === 0 || used[0][0] === 'tuition')) return [];
  return used;
}

function summaryBox(snapshot, when) {
  const creditLine = snapshot.credit > 0.004
    ? `<div class="sub">${snapshot.status === 'owing'
      ? `A credit of ${money(snapshot.credit)} is also on your account.`
      : `Credit of ${money(snapshot.credit)} on your account, which will go toward upcoming months.`}</div>`
    : '';
  // Unpaid earlier months left out: the box speaks of this period only.
  const earlierLine = snapshot.earlierUnpaid ? '<div class="sub">Earlier months are not included on this statement.</div>' : '';
  if (snapshot.status === 'owing') {
    return `
    <div class="summary">
      <div class="what">${snapshot.earlierUnpaid ? 'Amount owing for this period' : 'Amount owing'}</div>
      <div class="big">${money(snapshot.totals.owing)}</div>
      <div class="sub">As of ${escapeHtml(when)}</div>
      ${earlierLine}
      ${creditLine}
    </div>`;
  }
  if (snapshot.earlierUnpaid) {
    return `
    <div class="summary">
      <div class="what">Nothing owing for this period</div>
      <div class="big">${money(0)} owing</div>
      <div class="sub">As of ${escapeHtml(when)}</div>
      ${earlierLine}
      ${creditLine}
    </div>`;
  }
  return `
    <div class="summary">
      <div class="what">Paid in full</div>
      <div class="big">${money(0)} owing</div>
      <div class="sub">Thank you!</div>
      ${creditLine}
    </div>`;
}

function monthTable(snapshot) {
  const charges = chargeColumns(snapshot.months);
  const span = 2 + charges.length + 3;
  const head = `
    <tr>
      <th>Month</th>
      <th>Invoice</th>
      ${charges.map(([, label]) => `<th class="num">${label}</th>`).join('')}
      <th class="num">Billed</th>
      <th class="num">Paid</th>
      <th class="num">Balance</th>
    </tr>`;
  const body = snapshot.months.map((m) => {
    if (!m.hasInvoice) {
      return `
    <tr>
      <td>${escapeHtml(m.label)}</td>
      <td class="none">No charges</td>
      ${charges.map(() => '<td class="num none">—</td>').join('')}
      <td class="num none">—</td><td class="num none">—</td><td class="num none">—</td>
    </tr>`;
    }
    const invoices = m.invoices.length ? m.invoices.map((d) => `#${escapeHtml(d)}`).join(', ') : '—';
    return `
    <tr>
      <td>${escapeHtml(m.label)}</td>
      <td>${invoices}</td>
      ${charges.map(([key]) => `<td class="num">${money(m.charges[key] || 0)}</td>`).join('')}
      <td class="num">${money(m.billed)}</td>
      <td class="num">${money(m.paid)}</td>
      <td class="num">${money(m.balance)}</td>
    </tr>`;
  }).join('');

  const sumOf = (key) => snapshot.months.reduce((s, m) => s + (m.charges[key] || 0), 0);
  const totals = `
    <tr class="total">
      <td colspan="2">Total for ${escapeHtml(snapshot.period.label)}</td>
      ${charges.map(([key]) => `<td class="num">${money(sumOf(key))}</td>`).join('')}
      <td class="num">${money(snapshot.totals.billed)}</td>
      <td class="num">${money(snapshot.totals.paid)}</td>
      <td class="num">${money(snapshot.totals.periodBalance)}</td>
    </tr>`;
  const earlier = snapshot.earlier
    ? `
    <tr class="earlier">
      <td colspan="${span - 1}">Balance from earlier months (before ${escapeHtml(snapshot.earlier.before)})</td>
      <td class="num">${money(snapshot.earlier.balance)}</td>
    </tr>
    <tr class="grand">
      <td colspan="${span - 1}">Amount owing</td>
      <td class="num">${money(snapshot.totals.owing)}</td>
    </tr>`
    : '';
  return `<table class="months"><thead>${head}</thead><tbody>${body}${totals}${earlier}</tbody></table>`;
}

/**
 * @param {object} p
 * @param {object} p.snapshot      buildSnapshot()
 * @param {{ name: string, address?: string, phone?: string }} p.school
 * @param {string|null} [p.logo]   data URI
 * @param {string|null} p.contactEmail
 * @param {string|null} [p.note]   the school's optional footer note
 * @param {string} [p.timeZone]
 * @param {'pdf'|'png'} [p.mode]   'png' pads the page itself (a screenshot has no @page margins)
 */
function tuitionStatementHtml({ snapshot, school, logo = null, contactEmail, note = null, timeZone, mode = 'pdf' }) {
  const when = asOfText(snapshot, timeZone);
  const students = snapshot.students.length
    ? snapshot.students.map((s) => `<li>${escapeHtml(s.name)}${s.grade ? ` <span class="grade">(${escapeHtml(s.grade)})</span>` : ''}</li>`).join('')
    : '';
  const schoolLines = [school.address, school.phone].filter((v) => v && String(v).trim()).map((v) => `<div>${escapeHtml(v)}</div>`).join('');
  const contact = contactEmail
    ? `For questions about this statement, please contact <strong>${escapeHtml(contactEmail)}</strong>.`
    : 'For questions about this statement, please contact the school office.';

  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<title>Tuition statement - ${escapeHtml(snapshot.familyName)} - ${escapeHtml(snapshot.period.short)}</title>
<style>
${mulishFontFaces([400, 600, 700, 800])}
@page { size: Letter; }
* { box-sizing: border-box; }
html, body { margin: 0; padding: 0; background: #fff; }
body { font-family: 'Mulish', Arial, sans-serif; color: #111; font-size: 10.5pt; line-height: 1.4; }
.sheet { width: 100%; }
.sheet.png { width: 8.5in; min-height: 11in; padding: 0.55in 0.6in 0.6in; }
.head { display: flex; justify-content: space-between; align-items: flex-start; gap: 24px; padding-bottom: 14px; border-bottom: 2px solid #111; }
.school { display: flex; gap: 14px; align-items: center; min-width: 0; }
.school img { max-height: 62px; max-width: 160px; display: block; }
.school-name { font-size: 15pt; font-weight: 800; line-height: 1.2; }
.school-lines { font-size: 8.5pt; color: #444; margin-top: 2px; }
.title { text-align: right; flex-shrink: 0; }
.title h1 { font-size: 19pt; font-weight: 800; margin: 0; line-height: 1.1; }
.title .period { font-size: 11pt; font-weight: 700; margin-top: 4px; }
.dates { margin-top: 8px; font-size: 8.5pt; color: #333; border-collapse: collapse; margin-left: auto; }
.dates td { padding: 1px 0 1px 10px; text-align: right; }
.dates td:first-child { color: #555; }
.parties { display: flex; gap: 24px; margin-top: 18px; align-items: flex-start; }
.family { flex: 1; min-width: 0; }
.label { font-size: 8.5pt; font-weight: 700; color: #555; margin-bottom: 2px; }
.family-name { font-size: 13pt; font-weight: 800; line-height: 1.25; }
.students { margin: 10px 0 0; padding: 0; list-style: none; }
.students li { padding: 1px 0; }
.grade { color: #444; }
.summary { width: 3.15in; flex-shrink: 0; border: 2px solid #111; border-radius: 8px; padding: 12px 16px; }
.summary .what { font-size: 10pt; font-weight: 800; }
.summary .big { font-size: 22pt; font-weight: 800; line-height: 1.2; margin: 2px 0; font-variant-numeric: tabular-nums; }
.summary .sub { font-size: 9pt; color: #222; margin-top: 2px; }
table.months { width: 100%; border-collapse: collapse; margin-top: 22px; font-size: 9pt; }
.months th { text-align: left; font-weight: 800; font-size: 8.5pt; color: #222; border-bottom: 1.5px solid #111; padding: 6px 5px; white-space: nowrap; }
.months td { border-bottom: 1px solid #c8c8c8; padding: 6px 5px; vertical-align: top; }
.months th:first-child, .months td:first-child { padding-left: 0; }
.months th:last-child, .months td:last-child { padding-right: 0; }
.num, .months th.num { text-align: right; white-space: nowrap; font-variant-numeric: tabular-nums; }
.none { color: #777; }
.months tr.total td { border-top: 1.5px solid #111; border-bottom: 1px solid #c8c8c8; font-weight: 800; }
.months tr.earlier td { font-weight: 600; }
.months tr.grand td { border-top: 1.5px solid #111; border-bottom: none; font-weight: 800; font-size: 10pt; }
.months tr { page-break-inside: avoid; }
.footer { margin-top: 26px; padding-top: 12px; border-top: 1px solid #888; font-size: 9.5pt; page-break-inside: avoid; }
.note { margin-top: 6px; white-space: pre-line; }
</style>
</head>
<body>
<div class="sheet${mode === 'png' ? ' png' : ''}">
  <div class="head">
    <div class="school">
      ${logo ? `<img src="${escapeHtml(logo)}" alt="">` : ''}
      <div>
        <div class="school-name">${escapeHtml(school.name)}</div>
        ${schoolLines ? `<div class="school-lines">${schoolLines}</div>` : ''}
      </div>
    </div>
    <div class="title">
      <h1>Tuition Statement</h1>
      <div class="period">${escapeHtml(snapshot.period.label)}</div>
      <table class="dates">
        <tr><td>Statement date</td><td>${escapeHtml(formatDay(snapshot.statementDate))}</td></tr>
        <tr><td>As of</td><td>${escapeHtml(when)}</td></tr>
      </table>
    </div>
  </div>

  <div class="parties">
    <div class="family">
      <div class="label">Family</div>
      <div class="family-name">${escapeHtml(snapshot.familyName)}</div>
      ${students ? `<div class="label" style="margin-top:10px">Students</div><ul class="students" style="margin-top:0">${students}</ul>` : ''}
    </div>
    ${summaryBox(snapshot, when)}
  </div>

  ${monthTable(snapshot)}

  <div class="footer">
    <div>${contact}</div>
    ${note && String(note).trim() ? `<div class="note">${escapeHtml(String(note).trim())}</div>` : ''}
  </div>
</div>
</body>
</html>`;
}

/** "Tuition statement - Saleh family - Sep-Dec 2026.pdf", safe as a file name. */
function statementFileName(snapshot) {
  const clean = (v) => String(v || '').replace(/[\\/:*?"<>|\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return `Tuition statement - ${clean(snapshot.familyName) || 'Family'} - ${clean(snapshot.period.short)}.pdf`;
}

module.exports = { tuitionStatementHtml, statementFileName, chargeColumns };
