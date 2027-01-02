const { codeFromName, slugFromName, cleanSchoolName, nameKey, isSchoolCode } = require('../../../../services/schools/schoolCode');
const { defaultYear, defaultTerms, isTermCount } = require('../../../../services/schools/defaults');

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

  it('refuses a name with a control character, but not a pasted tab or line break', () => {
    expect(cleanSchoolName('Maple Grove\u0000 Academy')).toBeNull();
    expect(cleanSchoolName('Maple\u001b Grove')).toBeNull();
    expect(cleanSchoolName('Maple\tGrove\n')).toBe('Maple Grove');
  });

  it('drops characters that hide or turn the text around', () => {
    expect(cleanSchoolName('\u202EMaple\u200B Grove\u2066')).toBe('Maple Grove');
    expect(cleanSchoolName('\uFEFFMaple Grove')).toBe('Maple Grove');
  });

  // Letters to Unicode, nothing on the screen: Hangul fillers, and the like.
  const FILLERS = ['\u3164', '\uFFA0', '\u115F', '\u1160', '\u034F', '\u00AD', '\uFE0F', '\u{E0101}'];

  it.each(FILLERS)('takes out a filler that prints as nothing (%j)', (filler) => {
    expect(cleanSchoolName(`${filler}Maple${filler} Grove${filler}`)).toBe('Maple Grove');
    expect(cleanSchoolName(filler.repeat(5))).toBeNull();
    // A name stored before this rule is compared without it too.
    expect(nameKey(`Maple Grove${filler}`)).toBe(nameKey('Maple Grove'));
  });

  it('compares names without joiners, and still tells names in other scripts apart', () => {
    expect(nameKey('کتاب\u200Cخانه')).toBe(nameKey('کتابخانه'));
    expect(nameKey('مدرسة النور')).not.toBe(nameKey('مدرسة الهدى'));
    expect(nameKey('서울 학교')).not.toBe(nameKey('부산 학교'));
  });

  it('keeps the joiners Arabic and Persian names are written with, which are not a name on their own', () => {
    expect(cleanSchoolName('دبستان کتاب\u200Cخانه')).toBe('دبستان کتاب\u200Cخانه');
    expect(cleanSchoolName('\u200C\u200D\u200C')).toBeNull();
  });

  it('a forms slug cut short never ends in a hyphen', () => {
    expect(slugFromName(`${'a'.repeat(89)} School`)).toBe('a'.repeat(89));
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

  it('splits the year into three or four terms with no day between them', () => {
    const now = new Date('2027-02-10T15:00:00Z');
    const year = defaultYear(now);
    expect(defaultTerms(year, now, 3)).toEqual([
      { name: 'Term 1', startDate: '2026-09-02', endDate: '2026-12-31', isActive: false },
      { name: 'Term 2', startDate: '2027-01-01', endDate: '2027-03-31', isActive: true },
      { name: 'Term 3', startDate: '2027-04-01', endDate: '2027-06-30', isActive: false },
    ]);
    expect(defaultTerms(year, now, 4).map((t) => [t.startDate, t.endDate, t.isActive])).toEqual([
      ['2026-09-02', '2026-11-15', false],
      ['2026-11-16', '2027-01-31', false],
      ['2027-02-01', '2027-04-15', true],
      ['2027-04-16', '2027-06-30', false],
    ]);
  });

  it('after the last day of June the last term stays the current one', () => {
    const year = defaultYear(new Date('2027-03-10T15:00:00Z'));
    expect(defaultTerms(year, new Date('2027-07-05T15:00:00Z'), 3).map((t) => t.isActive)).toEqual([false, false, true]);
  });

  it('knows how many terms a school can start with', () => {
    expect([1, 2, 3, 4, 5, '3', null, undefined].filter(isTermCount)).toEqual([2, 3, 4]);
  });
});
