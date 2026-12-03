const { codeFromName, slugFromName, cleanSchoolName, isSchoolCode } = require('../../../../services/schools/schoolCode');
const { defaultYear, defaultTerms } = require('../../../../services/schools/defaults');

describe('school code and slug', () => {
  it('derives the enum code and slug from the name', () => {
    expect(codeFromName('Greenhill Islamic School')).toBe('GREENHILLISLAMICSCHOOL');
    expect(slugFromName('Greenhill Islamic School')).toBe('greenhill-islamic-school');
    expect(codeFromName('École Sainte-Thérèse')).toBe('ECOLESAINTETHERESE');
    expect(codeFromName("Al-Zahra Institute")).toBe('ALZAHRAINSTITUTE');
  });

  it('accepts only codes safe to put in ALTER TYPE', () => {
    expect(isSchoolCode('GREENHILLISLAMICSCHOOL')).toBe(true);
    expect(isSchoolCode("X'; DROP TABLE users; --")).toBe(false);
    expect(isSchoolCode('1SCHOOL')).toBe(false);
    expect(isSchoolCode('AB')).toBe(false);
    expect(isSchoolCode('A'.repeat(41))).toBe(false);
  });

  it('cleans names', () => {
    expect(cleanSchoolName('  Greenhill   Islamic School ')).toBe('Greenhill Islamic School');
    expect(cleanSchoolName('x')).toBeNull();
    expect(cleanSchoolName(42)).toBeNull();
  });
});

describe('default school year and terms (Al Haadi dates)', () => {
  it('in December the year is the one that started in September', () => {
    const now = new Date('2026-12-02T15:00:00Z');
    const year = defaultYear(now);
    expect(year).toEqual({ label: '2026-2027', startDate: '2026-09-02', endDate: '2027-06-30' });
    expect(defaultTerms(year, now)).toEqual([
      { name: 'Term 1', startDate: '2026-09-02', endDate: '2027-01-31', isActive: true },
      { name: 'Term 2', startDate: '2027-02-01', endDate: '2027-06-30', isActive: false },
    ]);
  });

  it('in March Term 2 is active; in August the coming year starts with Term 1', () => {
    const march = new Date('2027-03-10T15:00:00Z');
    expect(defaultTerms(defaultYear(march), march).map((t) => t.isActive)).toEqual([false, true]);
    const august = new Date('2027-08-15T15:00:00Z');
    const year = defaultYear(august);
    expect(year.label).toBe('2027-2028');
    expect(defaultTerms(year, august).map((t) => t.isActive)).toEqual([true, false]);
  });
});
