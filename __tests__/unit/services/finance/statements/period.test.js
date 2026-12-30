const { periodLabel, periodShort, resolvePeriod, monthLabel, monthsIn } = require('../../../../../services/finance/statements/period');
const { monthKeys } = require('../../../../../services/finance/ledger');

const MONTHS = monthKeys('2026-09-01', '2027-06-30');

describe('tuition statement period', () => {
  test('labels one month, a run inside one year, and a run across years', () => {
    expect(periodLabel('2026-11', '2026-11')).toBe('November 2026');
    expect(periodLabel('2026-09', '2026-12')).toBe('September to December 2026');
    expect(periodLabel('2026-09', '2027-06')).toBe('September 2026 to June 2027');
    expect(periodLabel('2027-01', '2027-04')).toBe('January to April 2027');
    expect(monthLabel('2027-06')).toBe('June 2027');
  });

  test('short form for file names', () => {
    expect(periodShort('2026-11', '2026-11')).toBe('Nov 2026');
    expect(periodShort('2026-09', '2026-12')).toBe('Sep-Dec 2026');
    expect(periodShort('2026-09', '2027-06')).toBe('Sep 2026-Jun 2027');
  });

  test('resolves a period inside the school year', () => {
    expect(resolvePeriod({ from: '2026-09', to: '2026-12' }, MONTHS)).toEqual({
      from: '2026-09', to: '2026-12', months: ['2026-09', '2026-10', '2026-11', '2026-12'],
      label: 'September to December 2026', short: 'Sep-Dec 2026',
    });
    expect(resolvePeriod({ from: '2026-11', to: '2026-11' }, MONTHS).months).toEqual(['2026-11']);
    expect(resolvePeriod({ from: '2026-09', to: '2027-06' }, MONTHS).months).toHaveLength(10);
  });

  test.each([
    [{}, 'Choose a from month and a to month'],
    [{ from: '2026-9', to: '2026-12' }, 'Choose a from month and a to month'],
    [{ from: '2026-13', to: '2026-12' }, 'Choose a from month and a to month'],
    [{ from: 202609, to: '2026-12' }, 'Choose a from month and a to month'],
    [{ from: '2026-12', to: '2026-09' }, 'The from month must come before the to month'],
    [{ from: '2026-08', to: '2026-12' }, 'Choose months inside this school year'],
    [{ from: '2027-01', to: '2027-07' }, 'Choose months inside this school year'],
  ])('rejects %j', (input, error) => {
    expect(resolvePeriod(input, MONTHS)).toEqual({ error });
  });

  test('monthsIn keeps the order of the year', () => {
    expect(monthsIn(MONTHS, '2026-12', '2027-02')).toEqual(['2026-12', '2027-01', '2027-02']);
  });
});
