const { tuitionStatementHtml, statementFileName, chargeColumns } = require('../../../templates/tuitionStatementTemplate');

const month = (m, label, over = {}) => ({
  month: m, label, invoices: ['9506'], hasInvoice: true,
  charges: { tuition: 650, registration: 0, discounts: 0, subsidyDeduction: 0, other: 0 },
  billed: 650, paid: 650, balance: 0, ...over,
});
const snapshot = (over = {}) => ({
  v: 1,
  familyId: 'fa',
  familyName: 'Saleh family',
  students: [{ name: 'Omar Saleh', grade: 'Grade 4' }, { name: 'Dana Saleh', grade: 'Grade 7' }],
  recipients: [{ email: 'karim@example.com', name: 'Karim Saleh' }],
  period: { from: '2026-09', to: '2026-12', label: 'September to December 2026', short: 'Sep-Dec 2026' },
  months: [
    month('2026-09', 'September 2026', { charges: { tuition: 650, registration: 200, discounts: 0, subsidyDeduction: 0, other: 0 }, billed: 850, paid: 850 }),
    month('2026-10', 'October 2026', { invoices: ['9620'] }),
    month('2026-11', 'November 2026', { invoices: [], hasInvoice: false, billed: 0, paid: 0, charges: { tuition: 0, registration: 0, discounts: 0, subsidyDeduction: 0, other: 0 } }),
    month('2026-12', 'December 2026', { invoices: ['9810'], paid: 0, balance: 650 }),
  ],
  earlier: null,
  totals: { billed: 2150, paid: 1500, periodBalance: 650, owing: 650 },
  credit: 0,
  status: 'owing',
  asOf: '2026-12-30T14:00:00Z',
  statementDate: '2026-12-30',
  ...over,
});
const SCHOOL = { name: 'Al Haadi Academy', address: '1 School Rd, Toronto', phone: '416-555-0100' };
const html = (s, extra = {}) => tuitionStatementHtml({ snapshot: s, school: SCHOOL, contactEmail: 'accounts@alhaadi.test', timeZone: 'America/Toronto', ...extra });
const text = (h) => h.replace(/<style[\s\S]*?<\/style>/g, '').replace(/<[^>]+>/g, ' ').replace(/&amp;/g, '&').replace(/\s+/g, ' ');

describe('tuition statement PDF', () => {
  test('owing: the amount, the period, the dates, the family, the contact line', () => {
    const t = text(html(snapshot()));
    expect(t).toContain('Tuition Statement');
    expect(t).toContain('September to December 2026');
    expect(t).toContain('Statement date December 30, 2026');
    expect(t).toContain('As of December 30, 2026');
    expect(t).toContain('Amount owing $650.00');
    expect(t).toContain('Saleh family');
    expect(t).toContain('Omar Saleh (Grade 4)');
    expect(t).toContain('Al Haadi Academy');
    expect(t).toContain('1 School Rd, Toronto');
    expect(t).toContain('For questions about this statement, please contact accounts@alhaadi.test .');
    expect(t).not.toContain('Paid in full');
  });

  test('paid in full: $0.00 owing and thanks', () => {
    const t = text(html(snapshot({ status: 'paid', totals: { billed: 2150, paid: 2150, periodBalance: 0, owing: 0 } })));
    expect(t).toContain('Paid in full $0.00 owing Thank you!');
    expect(t).not.toContain('Amount owing');
    expect(t).not.toContain('Credit of');
  });

  test('earlier months left out: the box speaks of this period, never "Paid in full"', () => {
    const paid = text(html(snapshot({ earlierUnpaid: true, status: 'paid', totals: { billed: 2150, paid: 2150, periodBalance: 0, owing: 0 } })));
    expect(paid).toContain('Nothing owing for this period $0.00 owing');
    expect(paid).toContain('Earlier months are not included on this statement.');
    expect(paid).not.toContain('Paid in full');
    expect(paid).not.toContain('Thank you!');
    const owing = text(html(snapshot({ earlierUnpaid: true })));
    expect(owing).toContain('Amount owing for this period $650.00');
    expect(owing).toContain('Earlier months are not included on this statement.');
  });

  test('paid with a credit: the credit line', () => {
    const t = text(html(snapshot({ status: 'credit', credit: 650, totals: { billed: 2150, paid: 2150, periodBalance: 0, owing: 0 } })));
    expect(t).toContain('Paid in full $0.00 owing');
    expect(t).toContain('Credit of $650.00 on your account, which will go toward upcoming months.');
  });

  test('owing with a credit says both', () => {
    const t = text(html(snapshot({ credit: 100 })));
    expect(t).toContain('Amount owing $650.00');
    expect(t).toContain('A credit of $100.00 is also on your account.');
  });

  test('the month table: invoices, an empty month, the totals', () => {
    const t = text(html(snapshot()));
    expect(t).toContain('September 2026 #9506 $650.00 $200.00 $850.00 $850.00 $0.00');
    expect(t).toContain('November 2026 No charges');
    expect(t).toContain('Total for September to December 2026 $1,950.00 $200.00 $2,150.00 $1,500.00 $650.00');
  });

  test('only tuition: no charge columns', () => {
    const s = snapshot();
    s.months = s.months.map((m) => ({ ...m, charges: { ...m.charges, registration: 0 } }));
    expect(chargeColumns(s.months)).toEqual([]);
    expect(text(html(s))).toContain('Month Invoice Billed Paid Balance');
  });

  test('the earlier balance line and the amount owing under it', () => {
    const t = text(html(snapshot({ earlier: { balance: 700, before: 'September 2026' }, totals: { billed: 2150, paid: 1500, periodBalance: 650, owing: 1350 } })));
    expect(t).toContain('Balance from earlier months (before September 2026) $700.00');
    expect(t).toContain('Amount owing $1,350.00');
  });

  test('the footer note when the school has one, escaped', () => {
    expect(text(html(snapshot(), { note: 'Pay by e-transfer to accounts@alhaadi.test' }))).toContain('Pay by e-transfer to accounts@alhaadi.test');
    expect(html(snapshot(), { note: 'Pay by e-transfer <b>now</b>' })).toContain('&lt;b&gt;now&lt;/b&gt;');
  });

  test('no contact email: the school office', () => {
    expect(text(html(snapshot(), { contactEmail: null }))).toContain('please contact the school office.');
  });

  test('names are escaped', () => {
    expect(html(snapshot({ familyName: '<img src=x onerror=1>' }))).not.toContain('<img src=x');
  });

  test('file name', () => {
    expect(statementFileName(snapshot())).toBe('Tuition statement - Saleh family - Sep-Dec 2026.pdf');
    expect(statementFileName(snapshot({ familyName: 'A/B: "C"' }))).toBe('Tuition statement - A B C - Sep-Dec 2026.pdf');
  });
});
