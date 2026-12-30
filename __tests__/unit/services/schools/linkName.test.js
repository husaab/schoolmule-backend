const {
  CODE_RE, LINK_NAME_RE, RESERVED_CODES, isReservedCode, linkNameFromName, nameMentionsPlatform, selfServeNameProblem, suggestLinkNames,
} = require('../../../../services/schools/schoolCode');

describe('link names', () => {
  it('come from the school name', () => {
    expect(linkNameFromName('Maple Grove Academy')).toBe('maplegroveacademy');
    expect(linkNameFromName('École Sainte-Test')).toBe('ecolesaintetest');
    expect(linkNameFromName('x'.repeat(60))).toBe('x'.repeat(40));
  });

  it('a name with no Latin letters gives none', () => {
    expect(linkNameFromName('مدرسة النور')).toBe('');
    expect(linkNameFromName(undefined)).toBe('');
  });

  it('must start with a letter, 3 to 40 letters and digits in lower case', () => {
    expect(LINK_NAME_RE.test('maplegrove')).toBe(true);
    expect(LINK_NAME_RE.test('maple2')).toBe(true);
    expect(LINK_NAME_RE.test('a'.repeat(40))).toBe(true);
    expect(LINK_NAME_RE.test(linkNameFromName('1st Avenue School'))).toBe(false);
    for (const bad of ['', 'ab', 'a'.repeat(41), 'maple-grove', 'maple grove', 'MapleGrove', 'maplegrove\n']) {
      expect(LINK_NAME_RE.test(bad)).toBe(false);
    }
  });

  it('is always a school code once in capitals', () => {
    for (const name of ['maplegrove', 'a12', 'z'.repeat(40)]) {
      expect(LINK_NAME_RE.test(name)).toBe(true);
      expect(CODE_RE.test(name.toUpperCase())).toBe(true);
    }
  });
});

describe('reserved codes', () => {
  it('holds the words the website and SchoolMule use', () => {
    expect(isReservedCode('ADMIN')).toBe(true);
    expect(isReservedCode('GETSTARTED')).toBe(true);
    expect(isReservedCode('admin')).toBe(true);
    expect(isReservedCode('billing')).toBe(true); // the billing page's own address (billing/rules.js)
    expect(RESERVED_CODES.has('SCHOOLMULE')).toBe(true);
  });

  it('and anything that starts with SCHOOLMULE', () => {
    expect(isReservedCode('SCHOOLMULEACADEMY')).toBe(true);
  });

  it('but not a school that only contains one of them', () => {
    expect(isReservedCode('MAPLEGROVE')).toBe(false);
    expect(isReservedCode('ADMINISTRATORSACADEMY')).toBe(false);
    expect(isReservedCode('')).toBe(false);
  });
});

describe('nameMentionsPlatform', () => {
  it('sees SchoolMule through capitals, spaces, punctuation and accents', () => {
    for (const name of ['School Mule Academy', 'SCHOOLMULE', 'The School-Mule', 'Schöol  Mulé', `${'Maple '.repeat(10)}schoolmule`]) {
      expect(nameMentionsPlatform(name)).toBe(true);
    }
  });

  it('sees it through letters that only look Latin', () => {
    for (const name of [
      'Sch\u043eolMule', // Cyrillic о
      'S\u0441ho\u043elMul\u0435', // Cyrillic с, о, е
      'Sch\u03bfolMule', // Greek ο
      '\u0405\u0421\u041d\u041e\u041eL\u041cUL\u0415', // capitals: ЅСНООLМULЕ
      '\u039cule Schoo\u04cf \u041cule', // Μule Schooӏ Мule
      'SchooIMule', // a capital i
      'Sch00lMule',
    ]) expect([name, nameMentionsPlatform(name)]).toEqual([name, true]);
  });

  it("leaves a school's own name alone", () => {
    for (const name of ['Maple Grove Academy', 'Mule Creek School', 'مدرسة النور', '', undefined]) {
      expect(nameMentionsPlatform(name)).toBe(false);
    }
  });
});

describe('selfServeNameProblem', () => {
  it('lets a name be all in one alphabet, whichever it is, or in several words of different ones', () => {
    for (const name of [
      'Maple Grove Academy', 'École Sainte-Test', 'مدرسة النور', '楓樹學校', 'Школа Клён', 'Σχολείο Ελιά', 'Клён School', 'Школа-School No. 5', "St. Test's 2nd School",
    ]) expect([name, selfServeNameProblem(name)]).toEqual([name, null]);
  });

  it('refuses a word that mixes Latin letters with Cyrillic or Greek ones, joined or not', () => {
    for (const name of ['M\u0430ple Grove', 'Maple Gr\u03bfve', 'Ma\u200d\u0440le Grove']) {
      expect([name, selfServeNameProblem(name)]).toEqual([name, 'Use one alphabet in each word.']);
    }
  });

  it("refuses SchoolMule's name", () => {
    expect(selfServeNameProblem('The School Mule Academy')).toBe("Use your school's own name.");
    expect(selfServeNameProblem('Sch\u043eolMule')).toBe("Use your school's own name.");
  });
});

describe('suggestLinkNames', () => {
  it('adds 2 to 9, then two endings of two random digits', () => {
    const names = suggestLinkNames('maplegrove');
    expect(names.slice(0, 8)).toEqual([2, 3, 4, 5, 6, 7, 8, 9].map((n) => `maplegrove${n}`));
    expect(names).toHaveLength(10);
    for (const name of names.slice(8)) expect(name).toMatch(/^maplegrove\d\d$/);
    expect(new Set(names).size).toBe(10);
  });

  it('cuts a long base so every suggestion fits', () => {
    const names = suggestLinkNames('x'.repeat(40));
    expect(names).toHaveLength(10);
    for (const name of names) expect(name).toMatch(LINK_NAME_RE);
  });

  it('has nothing to offer without a base', () => {
    expect(suggestLinkNames('')).toEqual([]);
  });
});
