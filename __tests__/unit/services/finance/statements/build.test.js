const { assembleGrid } = require('../../../../../services/finance/gridAssembly');
const { buildStatementRows, statementHash, gradeLabel } = require('../../../../../services/finance/statements/build');
const { resolvePeriod } = require('../../../../../services/finance/statements/period');
const f = require('../../../../helpers/statementFixtures');

const AS_OF = '2026-12-30T13:00:00Z';

function build({ from = '2026-09', to = '2026-12', includeEarlier = false, rows = f.statementRows(), sentBefore } = {}) {
  const grid = assembleGrid(rows);
  const period = resolvePeriod({ from, to }, grid.months);
  const result = buildStatementRows(grid, { period, includeEarlier, asOf: AS_OF, today: f.TODAY, sentBefore });
  const byId = Object.fromEntries(result.rows.map((r) => [r.familyId, r]));
  return { grid, period, ...result, byId };
}

describe('tuition statements: numbers come from the grid', () => {
  test.each([
    ['2026-09', '2026-12'],
    ['2026-10', '2026-12'],
    ['2026-11', '2026-11'],
    ['2026-09', '2027-06'],
    ['2026-12', '2027-02'],
  ])("each family's owing for %s..%s is the sum of the grid's parent balances for those months", (from, to) => {
    const { grid, period, rows } = build({ from, to });
    for (const family of grid.families) {
      const row = rows.find((r) => r.familyId === family.familyId);
      const gridSum = period.months.reduce((s, m) => s + family.parent.cells[m].balance, 0);
      expect(row.snapshot.totals.periodBalance).toBeCloseTo(gridSum, 2);
      expect(row.owing).toBeCloseTo(Math.max(gridSum, 0), 2);
      expect(row.billed).toBeCloseTo(period.months.reduce((s, m) => s + family.parent.cells[m].invoiced, 0), 2);
      expect(row.paid).toBeCloseTo(period.months.reduce((s, m) => s + family.parent.cells[m].paid, 0), 2);
    }
  });

  test('the earlier balance is the grid balance of the year before the period, only when asked for', () => {
    const off = build({ from: '2026-10', to: '2026-12' });
    expect(off.byId.fd.snapshot.earlier).toBeNull();
    expect(off.byId.fd.earlierBalance).toBe(700);
    expect(off.byId.fd.flags).toContainEqual({ code: 'EARLIER_BALANCE', amount: 700, before: 'October 2026' });
    expect(off.byId.fd.snapshot.earlierUnpaid).toBe(true);

    const on = build({ from: '2026-10', to: '2026-12', includeEarlier: true });
    const fam = on.grid.families.find((x) => x.familyId === 'fd');
    expect(on.byId.fd.snapshot.earlier).toEqual({ balance: fam.parent.cells['2026-09'].balance, before: 'October 2026' });
    expect(on.byId.fd.owing).toBe(700);
    expect(on.byId.fd.flags.map((x) => x.code)).not.toContain('EARLIER_BALANCE');
    expect(on.byId.fd.snapshot.earlierUnpaid).toBe(false);
    // Nothing unpaid before the period: no period-only wording.
    expect(build({ from: '2026-09', to: '2026-12' }).byId.fd.snapshot.earlierUnpaid).toBe(false);
  });
});

describe('tuition statements: edge cases', () => {
  test('a subsidy family is charged its parent share only: grant invoices never count', () => {
    const { byId } = build();
    const s = byId.fa.snapshot;
    expect(s.status).toBe('owing');
    expect(s.totals).toEqual({ billed: 2400, paid: 1650, periodBalance: 750, owing: 750 });
    expect(s.months.map((m) => m.invoices)).toEqual([['9506'], ['9611'], ['9702'], ['9811']]);
    // The grant invoices (9507, 9812: $1,000 unpaid) are nowhere on it.
    expect(JSON.stringify(s)).not.toMatch(/9507|9812/);
    expect(s.months[0].charges).toEqual({ tuition: 1000, registration: 400, discounts: 0, subsidyDeduction: -500, other: 0 });
    expect(s.months[3].charges.subsidyDeduction).toBe(-500);
    expect(byId.fa.isSubsidy).toBe(true);
  });

  test('September registration fees are charges of September', () => {
    const { byId } = build();
    expect(byId.fb.snapshot.months[0].charges).toMatchObject({ tuition: 650, registration: 200 });
    expect(byId.fb.snapshot.months[1].charges).toMatchObject({ tuition: 650, registration: 0 });
  });

  test('a staff discount shows as a discount and lowers what is billed', () => {
    const { byId } = build();
    const sep = byId.fc.snapshot.months[0];
    expect(sep.charges).toEqual({ tuition: 650, registration: 200, discounts: -325, subsidyDeduction: 0, other: 0 });
    expect(sep.billed).toBe(525);
  });

  test('a voided invoice is never shown; its replacement is', () => {
    const { byId } = build();
    const oct = byId.fc.snapshot.months[1];
    expect(oct.invoices).toEqual(['9631']);
    expect(JSON.stringify(byId.fc.snapshot)).not.toContain('9630');
  });

  test('a partial payment leaves the rest owing', () => {
    const { byId } = build();
    expect(byId.fa.snapshot.months[2]).toMatchObject({ billed: 500, paid: 250, balance: 250 });
    expect(byId.fc.snapshot.months[1]).toMatchObject({ billed: 325, paid: 200, balance: 125 });
    expect(byId.fc.owing).toBe(125);
  });

  test('a payment split across two months pays both', () => {
    const { byId } = build();
    expect(byId.fb.snapshot.months[1]).toMatchObject({ paid: 650, balance: 0 });
    expect(byId.fb.snapshot.months[2]).toMatchObject({ paid: 650, balance: 0 });
  });

  test('an overpaid family is paid in full with its unapplied money as a credit', () => {
    const { byId } = build();
    expect(byId.fb.status).toBe('credit');
    expect(byId.fb.owing).toBe(0);
    expect(byId.fb.credit).toBe(650);
  });

  test('an invoice dated after today is never counted', () => {
    const all = build({ from: '2026-09', to: '2027-06', rows: f.gridRows() });
    const cut = build({ from: '2026-09', to: '2027-06' });
    expect(all.byId.fc.owing).toBe(450);
    expect(cut.byId.fc.owing).toBe(125);
    expect(cut.byId.fc.snapshot.months.find((m) => m.month === '2027-01')).toMatchObject({ hasInvoice: false, billed: 0 });
  });

  test('a school-applied subsidy invoice is not the family\'s to pay', () => {
    const { byId } = build({ from: '2026-12', to: '2026-12' });
    expect(byId.fg.status).toBe('paid');
    expect(byId.fg.snapshot.months[0].invoices).toEqual(['9851']);
    expect(JSON.stringify(byId.fg.snapshot)).not.toContain('9850');
  });

  test('nothing billed in the period: not included, listed under needs attention', () => {
    const { byId, totals } = build({ from: '2026-10', to: '2026-12' });
    expect(byId.fd).toMatchObject({ included: false, sendable: false, reason: 'NOTHING_BILLED', attention: true });
    expect(totals.excludedCount).toBe(2);
  });

  test('nothing billed but an earlier balance with the option on: included', () => {
    const { byId } = build({ from: '2026-10', to: '2026-12', includeEarlier: true });
    expect(byId.fd).toMatchObject({ included: true, sendable: true, reason: null, status: 'owing', owing: 700 });
    expect(byId.fd.snapshot.months.every((m) => !m.hasInvoice)).toBe(true);
  });

  test('a family with no email can be reviewed and downloaded but not sent', () => {
    const { byId } = build();
    expect(byId.fe).toMatchObject({ included: true, sendable: false, status: 'owing', owing: 650, recipients: [] });
    expect(byId.fe.flags).toContainEqual({ code: 'NO_EMAIL' });
    expect(byId.fe.attention).toBe(true);
  });

  test('an unlinked family is left out with the reason', () => {
    const { byId } = build();
    expect(byId.ff).toMatchObject({ included: false, sendable: false, reason: 'UNLINKED', attention: true });
  });

  test('recipients: each address once, lowercased, primary first, with the contact name', () => {
    const { byId } = build();
    expect(byId.fa.snapshot.recipients).toEqual([
      { email: 'karim@example.com', name: 'Karim Saleh' },
      { email: 'rania.saleh@example.com', name: 'Rania Saleh' },
    ]);
  });

  test('students: active ones with grades; a family whose children all left still lists them', () => {
    const { byId } = build({ includeEarlier: true });
    expect(byId.fa.students).toEqual([{ name: 'Omar Saleh', grade: 'Grade 4' }, { name: 'Dana Saleh', grade: 'Grade 7' }]);
    expect(byId.fb.students).toEqual([{ name: 'Sara Younes', grade: 'SK' }]);
    expect(byId.fd.students).toEqual([{ name: 'Lina Khalil', grade: 'Grade 5' }]);
    expect(byId.fd.flags.map((x) => x.code)).toContain('NO_ACTIVE_STUDENTS');
  });

  test('the same period sent before is flagged, not blocked', () => {
    const sentBefore = new Map([['fb', '2026-12-01T15:00:00.000Z']]);
    const { byId } = build({ sentBefore });
    expect(byId.fb.flags).toContainEqual({ code: 'ALREADY_SENT', sentAt: '2026-12-01T15:00:00.000Z' });
    expect(byId.fb).toMatchObject({ sendable: true, attention: false });
  });

  test('a credit beside a balance is flagged', () => {
    const rows = f.statementRows();
    rows.payments.push({ qbo_id: 'pa9', customer_qbo_id: '100', txn_date: '2026-12-15', total_amt: '100.00', unapplied_amt: '100.00', deleted_at: null });
    const { byId } = build({ rows });
    expect(byId.fa).toMatchObject({ status: 'owing', owing: 750, credit: 100 });
    expect(byId.fa.flags).toContainEqual({ code: 'CREDIT_AND_BALANCE', credit: 100 });
  });

  test('a manual prepaid credit waiting for its month counts as credit; an applied one pays its month', () => {
    const rows = f.statementRows();
    rows.manualCredits = [
      { credit_id: 'm1', family_id: 'fe', month_key: '2026-12', amount: '650.00', note: 'cash' },
      { credit_id: 'm2', family_id: 'fb', month_key: '2027-01', amount: '650.00', note: 'prepaid' },
    ];
    const { byId, grid } = build({ rows });
    const fe = grid.families.find((x) => x.familyId === 'fe');
    expect(byId.fe.owing).toBeCloseTo(fe.parent.cells['2026-12'].balance, 2);
    expect(byId.fe.status).toBe('paid');
    expect(byId.fb.credit).toBe(1300);
  });

  test('every month of the period has a row; an empty one says so', () => {
    const { byId } = build({ from: '2026-09', to: '2027-06' });
    expect(byId.fb.snapshot.months).toHaveLength(10);
    expect(byId.fb.snapshot.months[4]).toMatchObject({ month: '2027-01', label: 'January 2027', hasInvoice: false, invoices: [], billed: 0, paid: 0, balance: 0 });
  });

  test('totals: families included, owing, paid in full, attention, addresses', () => {
    const { totals } = build();
    expect(totals).toEqual({
      families: 6,
      owingCount: 4,
      totalOwing: 750 + 125 + 700 + 650,
      paidCount: 2,
      creditCount: 1,
      attentionCount: 2,
      excludedCount: 1,
      sendableCount: 5,
      addresses: 6,
    });
  });

  test('the snapshot never carries QuickBooks ids, notes or warnings', () => {
    const { rows } = build();
    const text = JSON.stringify(rows.map((r) => r.snapshot));
    for (const id of ['a9', 'b10', 'c10v', 'pa1', 'pb2', '"100"', 'Customer 100']) expect(text).not.toContain(id);
    expect(text).not.toMatch(/warning|notes|qboId/i);
  });
});

describe('tuition statements: the review hash', () => {
  test('changes with the numbers and the addresses, not with the dates', () => {
    const a = build().byId.fa;
    const later = buildStatementRows(assembleGrid(f.statementRows()), {
      period: resolvePeriod({ from: '2026-09', to: '2026-12' }, assembleGrid(f.statementRows()).months),
      asOf: '2026-12-31T09:00:00Z', today: '2026-12-31',
    }).rows.find((r) => r.familyId === 'fa');
    expect(later.hash).toBe(a.hash);

    const paid = f.statementRows();
    paid.invoices = paid.invoices.map((i) => (i.qbo_id === 'a12' ? { ...i, balance: '0.00' } : i));
    paid.applications.push(f.app('pa4', 'a12', 500, '2026-12-29'));
    expect(build({ rows: paid }).byId.fa.hash).not.toBe(a.hash);

    const moved = f.statementRows();
    moved.contacts = moved.contacts.map((c) => (c.contact_id === 'c2' ? { ...c, email: 'karim.new@example.com' } : c));
    expect(build({ rows: moved }).byId.fa.hash).not.toBe(a.hash);
  });

  test('statementHash ignores asOf and statementDate', () => {
    const s = build().byId.fb.snapshot;
    expect(statementHash({ ...s, asOf: null, statementDate: '2027-01-05' })).toBe(statementHash(s));
  });

  test('gradeLabel', () => {
    expect(gradeLabel('4')).toBe('Grade 4');
    expect(gradeLabel('Grade 7')).toBe('Grade 7');
    expect(gradeLabel('JK')).toBe('JK');
    expect(gradeLabel(null)).toBe('');
  });
});
