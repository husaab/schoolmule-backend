// services/billing/agreed.js: a plan agreed with a founder school, month by
// month. The first real one is here in numbers: $75 from January to June 2027,
// nothing in July and August, $150 from September.
const a = require('../../../../services/billing/agreed');

const TERMS = [{ from: '2027-01', monthlyCents: 7500 }, { from: '2027-07', monthlyCents: null }, { from: '2027-09', monthlyCents: 15000 }];
const at = (iso) => new Date(iso);

describe('agreed terms', () => {
  it('cost what was agreed, each month', () => {
    const year = Array.from({ length: 14 }, (_, i) => a.centsIn(TERMS, a.addMonths('2026-12', i)));
    expect(year).toEqual([0, 7500, 7500, 7500, 7500, 7500, 7500, 0, 0, 15000, 15000, 15000, 15000, 15000]);
    expect(a.centsIn(TERMS, '2031-05')).toBe(15000);
  });

  it('are billed on a day that is the 1st in Toronto, summer and winter, and after the daily look at 8', () => {
    for (let month = '2027-01'; month < '2029-01'; month = a.addMonths(month, 1)) {
      const day = new Date(a.anchorOf(month) * 1000).toLocaleString('en-CA', { timeZone: 'America/Toronto', dateStyle: 'short', timeStyle: 'short', hour12: false });
      expect(day).toMatch(new RegExp(`^${month}-01, (09|10):00$`));
      expect(a.monthOf(a.anchorOf(month) * 1000)).toBe(month);
    }
  });

  describe('a card added', () => {
    const plan = (iso, billed) => a.fromNow(TERMS, at(iso), new Set(billed)).map((s) => [s.from, s.until, s.cents]);

    it('before the first month: nothing until its 1st', () => {
      expect(plan('2026-12-30T20:00:00Z')).toEqual([['2026-12', '2027-01', 0], ['2027-01', '2027-07', 7500], ['2027-07', '2027-09', 0], ['2027-09', null, 15000]]);
      expect(a.dueAtOnce(TERMS, at('2026-12-30T20:00:00Z'))).toBe(0);
    });

    it('in a billed month: that whole month at once, and the ones before it never', () => {
      expect(plan('2027-03-20T20:00:00Z')).toEqual([['2027-03', '2027-07', 7500], ['2027-07', '2027-09', 0], ['2027-09', null, 15000]]);
      expect(a.dueAtOnce(TERMS, at('2027-03-20T20:00:00Z'))).toBe(7500);
      expect(a.missedMonths(TERMS, '2027-03')).toEqual(['2027-01', '2027-02']);
      expect(a.missedMonths(TERMS, '2027-01')).toEqual([]);
    });

    it('in a month Stripe has an invoice for already: not a second time', () => {
      expect(plan('2027-03-20T20:00:00Z', ['2027-03'])).toEqual([['2027-03', '2027-04', 0], ['2027-04', '2027-07', 7500], ['2027-07', '2027-09', 0], ['2027-09', null, 15000]]);
    });

    it('in a month that is not billed: nothing until billing goes on', () => {
      expect(plan('2027-07-15T20:00:00Z')).toEqual([['2027-07', '2027-09', 0], ['2027-09', null, 15000]]);
      expect(plan('2028-02-15T20:00:00Z')).toEqual([['2028-02', null, 15000]]);
    });

    it('on the 1st, in the hours before that month is billed: it is billed when they are over', () => {
      expect(plan('2027-02-01T12:30:00Z')).toEqual([['2027-01', '2027-02', 0], ['2027-02', '2027-07', 7500], ['2027-07', '2027-09', 0], ['2027-09', null, 15000]]);
      // January 31 in the evening is February 1 in UTC, and still January in Toronto.
      expect(plan('2027-02-01T03:00:00Z')[0]).toEqual(['2027-01', '2027-07', 7500]);
    });
  });

  it.each([
    ['2026-12-30T20:00:00Z', { on: '2027-01-01', monthlyCents: 7500 }], ['2027-01-01T12:00:00Z', { on: '2027-01-01', monthlyCents: 7500 }], ['2027-01-01T15:00:00Z', { on: '2027-02-01', monthlyCents: 7500 }],
    ['2027-06-10T12:00:00Z', { on: '2027-09-01', monthlyCents: 15000 }], ['2027-08-31T12:00:00Z', { on: '2027-09-01', monthlyCents: 15000 }], ['2030-01-10T12:00:00Z', { on: '2030-02-01', monthlyCents: 15000 }],
  ])('the next charge after %s is %j', (now, next) => { expect(a.nextCharge(TERMS, at(now))).toEqual(next); });

  it('there is no next charge once nothing is billed any more', () => {
    const over = [{ from: '2027-01', monthlyCents: 7500 }, { from: '2027-07', monthlyCents: null }];
    expect(a.nextCharge(over, at('2027-05-10T12:00:00Z'))).toEqual({ on: '2027-06-01', monthlyCents: 7500 });
    expect(a.nextCharge(over, at('2027-06-10T12:00:00Z'))).toBeNull();
  });

  describe('as the owner types them', () => {
    const NOW = at('2026-12-30T20:00:00Z');
    const say = (input) => { try { return a.readTerms(input, NOW); } catch (err) { return [err.status, err.code]; } };

    it('are kept as they are, without a line that changes nothing', () => {
      expect(say(TERMS)).toEqual(TERMS);
      expect(say([TERMS[0], { from: '2027-03', monthlyCents: 7500 }, TERMS[1], { from: '2027-08', monthlyCents: null }, TERMS[2]])).toEqual(TERMS);
      expect(say([{ ...TERMS[0], school: 'OTHER', id: 7 }])).toEqual([TERMS[0]]);
    });

    it.each([
      [undefined], [[]], [{}], ['2027-01'], [[null]], [[{ from: '2027-01' }]], [[{ from: '2027-13', monthlyCents: 7500 }]], [[{ from: '2027-1', monthlyCents: 7500 }]], [[{ from: 202701, monthlyCents: 7500 }]],
      [[{ from: '2027-01-01', monthlyCents: 7500 }]], [[{ from: '2027-01', monthlyCents: null }]], [[{ from: '2027-01', monthlyCents: 99 }]], [[{ from: '2027-01', monthlyCents: 8_000_001 }]],
      [[{ from: '2027-01', monthlyCents: 75.5 }]], [[{ from: '2027-01', monthlyCents: '7500' }]], [[{ from: '2027-01', monthlyCents: 0 }]], [[TERMS[1], TERMS[0]]], [[TERMS[0], TERMS[0]]], [[TERMS[0], TERMS[2], TERMS[1]]],
      [[{ from: '2032-01', monthlyCents: 7500 }]], [Array.from({ length: 25 }, (_, i) => ({ from: a.addMonths('2027-01', i), monthlyCents: 1000 + i }))],
    ])('are refused: %j', (input) => { expect(say(input)).toEqual([400, 'BAD_INPUT']); });

    it('may be 24 lines', () => {
      expect(say(Array.from({ length: 24 }, (_, i) => ({ from: a.addMonths('2027-01', i), monthlyCents: 1000 + i })))).toHaveLength(24);
    });
  });

  it.each([
    [TERMS, '$75 a month from January 2027. Not billed in July and August 2027. $150 a month from September 2027.'],
    [[{ from: '2027-01', monthlyCents: 7550 }, { from: '2027-06', monthlyCents: null }], '$75.50 a month from January 2027. Not billed from June 2027 on.'],
    [[{ from: '2027-01', monthlyCents: 100000 }, { from: '2027-07', monthlyCents: null }, { from: '2027-08', monthlyCents: 200 }], '$1,000 a month from January 2027. Not billed in July 2027. $2 a month from August 2027.'],
    [[{ from: '2027-01', monthlyCents: 200 }, { from: '2027-11', monthlyCents: null }, { from: '2028-02', monthlyCents: 200 }], '$2 a month from January 2027. Not billed from November 2027 to January 2028. $2 a month from February 2028.'],
  ])('in words', (terms, words) => { expect(a.inWords(terms)).toBe(words); });
});
