// The privacy boundary of the list import: what a column becomes before a
// model may see it. Property-style: many generated addresses, numbers, dates
// and names, and none of them may come out the other side. Made-up people only.
const { profileColumn, maskLabel, shapeOf, typeOf, flat, isPrivate } = require('../../../../services/listImport/profile');
const { HEADING_WORDS } = require('../../../../services/listImport/vocabulary');

// A small seeded generator, so a failure can be run again.
const random = (seed) => () => {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const rnd = random(20261229);
const int = (from, to) => from + Math.floor(rnd() * (to - from + 1));
const pick = (list) => list[int(0, list.length - 1)];
const digits = (n) => Array.from({ length: n }, (_, i) => (i === 0 ? int(1, 9) : int(0, 9))).join('');
const letters = (n) => Array.from({ length: n }, () => String.fromCharCode(97 + int(0, 25))).join('');
const word = () => letters(int(3, 9));
const proper = () => { const w = word(); return w[0].toUpperCase() + w.slice(1); };
const two = (n) => String(n).padStart(2, '0');

const email = () => pick([
  () => `${word()}.${word()}@${word()}.test`, () => `${word()}${int(1, 9999)}@${word()}.example.com`,
  () => `${proper()}_${word()}@${word()}.example.org`, () => `${letters(1)}${word()}+school@${word()}.test`,
])();
const phone = () => {
  const [a, b, c] = [`${int(2, 9)}${digits(2)}`, `${int(2, 9)}${digits(2)}`, digits(4)];
  return pick([
    `${a}-${b}-${c}`, `(${a}) ${b}-${c}`, `${a}.${b}.${c}`, `${a} ${b} ${c}`, `${a}${b}${c}`, `+1 ${a} ${b} ${c}`,
    `1-${a}-${b}-${c}`, `(${a})${b}-${c} x${int(1, 999)}`, `${a}-${b}-${c} ext. ${int(1, 999)}`, `${b}-${c}`, `+1${a}${b}${c}`,
    `${a}–${b}–${c}`, `${a} - ${b} - ${c}`, `${a}/${b}-${c}`, `${a}\u00a0${b}\u00a0${c}`,
  ]);
};
const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const date = () => {
  const [y, m, d] = [int(2010, 2023), int(1, 12), int(1, 28)];
  const name = MONTHS[m - 1];
  return pick([
    `${y}-${two(m)}-${two(d)}`, `${two(d)}/${two(m)}/${y}`, `${m}/${d}/${y}`, `${m}/${d}/${String(y).slice(2)}`, `${d}.${m}.${y}`,
    `${name} ${d}, ${y}`, `${d} ${name.slice(0, 3)} ${y}`, `${d}-${name.slice(0, 3)}-${String(y).slice(2)}`, `${y}/${m}/${d}`,
    `${y}${two(m)}${two(d)}`, `${name.slice(0, 3)}. ${d} ${y}`, `${y}-${two(m)}-${two(d)}T00:00:00`, `${d} ${pick(['janvier', 'février', 'août', 'décembre'])} ${y}`,
    `${name} ${d}`, `${d}th ${name} ${y}`,
  ]);
};
const L = () => pick([...'ABCEGHJKLMNPRSTVXY']);
const postal = () => {
  const [a, b] = [`${L()}${int(0, 9)}${L()}`, `${int(0, 9)}${L()}${int(0, 9)}`];
  return pick([`${a} ${b}`, `${a}${b}`, `${a}-${b}`, `${a} ${b}`.toLowerCase()]);
};
const healthCard = () => {
  const [a, b, c, v] = [digits(4), digits(3), digits(3), `${L()}${L()}`];
  return pick([`${a}${b}${c}`, `${a}-${b}-${c}`, `${a} ${b} ${c}`, `${a}-${b}-${c}-${v}`, `${a}${b}${c}${v}`, `${a} ${b} ${c} ${v}`]);
};
const oen = () => { const n = digits(9); return pick([n, `${n.slice(0, 3)}-${n.slice(3, 6)}-${n.slice(6)}`, `${n.slice(0, 3)} ${n.slice(3, 6)} ${n.slice(6)}`]); };
const longNumber = () => digits(int(6, 16));

const KINDS = { email, phone, date, postal, healthCard, oen, longNumber };
const many = (n, make) => Array.from({ length: n }, make);
const repeated = (n, list) => Array.from({ length: n }, (_, i) => list[i % list.length]);

/** Fails when any of the values, a telling part of one, or a 6+ digit run is in what would be sent. */
function expectNothingPrivate(sent, values) {
  const json = JSON.stringify(sent);
  const low = json.toLowerCase();
  expect(json).not.toMatch(/\d{6}/);
  expect(json).not.toContain('@');
  for (const value of values) {
    expect(low).not.toContain(value.toLowerCase());
    // The parts too: an address's name, a phone's last four digits, a birth year.
    for (const part of value.toLowerCase().split(/[^a-z0-9]+/)) if (part.length >= 4) expect(low).not.toContain(part);
  }
}

// What each heading and tab may not do is in leaks.test.js; this is about one column.
describe('nothing private leaves in a column', () => {
  describe.each(Object.entries(KINDS))('%s', (_kind, make) => {
    it('many distinct, few distinct, and a handful', () => {
      for (let run = 0; run < 40; run += 1) {
        const all = many(120, make);
        expectNothingPrivate(profileColumn(all), all);
        const few = many(int(1, 12), make);
        expectNothingPrivate(profileColumn(repeated(60, few)), few);
        expectNothingPrivate(profileColumn(few), few);
      }
    });

    it('inside a sentence, among ordinary values, or two to a cell', () => {
      const values = many(80, make);
      const sentences = values.map((v, i) => pick([
        `Please call ${v} after school`, `${v} (pick up)`, `Mom: ${v}`, `see ${v}, or ask the office`, `${v} / ${values[(i + 1) % values.length]}`,
      ]));
      expectNothingPrivate(profileColumn(sentences), values);
      expectNothingPrivate(profileColumn(repeated(40, sentences.slice(0, 5))), values);
      expectNothingPrivate(profileColumn([...repeated(40, ['4', '5', 'JK', 'SK', '6', '7', '8', '1', '2']), ...sentences.slice(0, 3)]), values);
    });

    it('in a heading or a tab', () => {
      const values = many(200, make);
      for (const v of values) for (const label of [v, `Contact ${v}`, `list ${v}`, `${v}_${v}`]) {
        const masked = maskLabel(label);
        expect(masked).not.toMatch(/[0345678]/); // a digit is 9, or the 1 and 2 of "Parent 1"
        for (const part of v.toLowerCase().split(/[^a-z0-9]+/)) if (part.length >= 4 && !/^9+$/.test(part) && !HEADING_WORDS.has(part)) expect(masked.toLowerCase()).not.toContain(part);
      }
    });
  });

  it('also in other digits, wide letters, and with any dash between', () => {
    for (const v of ['٤١٦٥٥٥٠١٠٠', '４１６-５５５-０１００', 'amina＠example.test', '416\u200b555\u200b0100', '416\u2011555\u20110100', '416\u2015555\u20150100', '416~555~0100', "416'555'0100", '416=555=0100', '4.1.6.5.5.5']) {
      expect(isPrivate(flat(v))).toBe(true);
      const { values, shapes } = profileColumn(repeated(20, [v]));
      expect([values, shapes]).toEqual([undefined, undefined]);
      expect(maskLabel(`x ${v}`).normalize('NFKC')).not.toMatch(/@|\d/);
    }
  });
});

describe('people', () => {
  it('a column of 300 distinct names is only ever shape-masked', () => {
    const names = [...new Set(many(400, () => `${proper()} ${proper()}`))].slice(0, 300);
    const sent = profileColumn(names);
    expect(sent).toMatchObject({ type: 'text', filled: 300, distinct: 300 });
    expect(sent.values).toBeUndefined();
    expect(sent.shapes).toHaveLength(3);
    for (const shape of sent.shapes) expect(shape).toMatch(/^[aA ]+$/);
  });

  // Twelve names or fewer is what a small school's list looks like, and a house or a class may be called anything.
  it.each([
    [['Amina Test', 'Yusuf Test', 'Sara Sample']], [['Test, Amina', 'Test, Yusuf']], [['Amina', 'Yusuf', 'French']], [['Haddad', 'Art', 'Khalil']], [['Amina']], [['Ms. Test', 'Mr. Sample']],
    [['4A - Ms. Haddad', '5B - Mr. Khalil']], [['Owls', 'Bears']], [['Peanut allergy', 'Asthma']], [['Mother only']], [['12 Test Street', '9 Sample Ave']], [['Grade 4 Haddad', 'Grade 5 Khalil']], [['Special needs']],
  ])('%s is masked, once or all the way down', (list) => {
    for (const cells of [list, repeated(60, list)]) {
      const sent = profileColumn(cells);
      expect(sent.values).toBeUndefined();
      for (const shape of sent.shapes || []) expect(shape).toMatch(/^[aA9 .,-]+$/);
    }
  });
});

// Which headings are about a category is in leaks.test.js; here the category is given.
describe('our own words are sent as typed', () => {
  it('a column of 8 distinct subjects', () => {
    const subjects = ['Math', 'Science', 'English', 'French', 'Arabic', 'Art', 'Music', 'Physical Education'];
    for (const cells of [subjects, repeated(64, subjects)]) {
      const sent = profileColumn(cells, 'subject');
      expect(sent).toMatchObject({ type: 'text', distinct: 8 });
      expect([...sent.values].sort()).toEqual([...subjects].sort());
      expect(profileColumn(cells).values).toBeUndefined(); // no category, nothing shown
    }
  });

  it.each([
    ['grade', ['Gr. 4', 'Grade Four', '4A', 'JK', 'Sr. K', '10', '3e année', 'JK/SK', 'Gr. 6-B', 'Kindergarten']], ['gender', ['M', 'F']], ['gender', ['Garçon', 'Fille']], ['answer', ['Yes', 'No']], ['term', ['Term 1', 'Full year']], ['day', ['Monday', 'Thursday']],
    ['role', ['Teacher', 'Vice Principal', 'Admin', 'Grade 4 Teacher', 'Special Education Teacher', 'Vice Principal / Teacher', 'Office Administrator', 'Ms.']], ['subject', ['Qur’an', 'Islamic Studies', 'Health & Physical Education', 'Math 4A', 'Grade 4 Science', 'Core French', 'Math & Science']],
  ])('%s: %s', (category, list) => expect([...profileColumn(repeated(60, list), category).values].sort()).toEqual([...list.map(flat)].sort()));

  it('only when they are in most of the rows, and there are rows enough', () => {
    expect(profileColumn(repeated(60, ['4', '5', '6', 'Owls']), 'grade').values).toEqual(['4', '5', '6']); // the one that isn't ours stays behind
    expect(profileColumn(repeated(60, ['4', '5', 'Owls']), 'grade').values).toBeUndefined();
    expect(profileColumn(['4', '5', '6', '7'], 'grade').values).toBeUndefined();
    expect(profileColumn(['4', '5', '6', '7', '8', ''], 'grade').values).toHaveLength(5);
  });

  it('not past 12 different ones', () => {
    const codes = Array.from({ length: 13 }, (_, i) => `${1 + (i % 7)}${i < 7 ? 'A' : 'B'}`);
    expect(profileColumn(repeated(39, codes), 'grade').values).toBeUndefined();
    expect(profileColumn(repeated(36, codes.slice(0, 12)), 'grade').values).toHaveLength(12);
  });

  it("not in the order of the rows, so two columns can't be lined up", () => {
    expect(profileColumn(['5', '4', 'JK', '5', '4', 'JK'], 'grade').values).toEqual(profileColumn(['JK', '5', '4', '4', '5', 'JK'], 'grade').values);
  });

  it('what a column holds is known here whatever its heading, and is not part of the question', () => {
    expect(profileColumn(['4', '5', '6']).holds).toBe('grade');
    expect(profileColumn(['Ms.', 'Mr.']).holds).toBe('salutation');
    expect(profileColumn(['Amina', 'Yusuf']).holds).toBeUndefined();
  });
});

describe('typeOf', () => {
  it.each([
    ['amina@example.test', 'email'], ['a@example.test; b@example.test', 'email'], ['416-555-0100', 'phone'], ['(416) 555-0100 x12', 'phone'], ['4165550100', 'phone'],
    ['555-0100', 'phone'], ['416-555-0100 / 647-555-0101', 'phone'], ['2016-05-01', 'date'], ['1.5.2016', 'date'], ['10.5.2016', 'date'], ['May 1, 2016', 'date'], ['20160501', 'date'],
    ['M5V 2T6', 'postal_code'], ['m5v2t6', 'postal_code'], ['4', 'number'], ['1234-567-890', 'number'], ['1234-567-890-AB', 'number'], ['123456789', 'number'],
    ['Gr. 4', 'text'], ['12 Test St', 'text'], ['JK', 'text'], ['Amina Test', 'text'], ['May Test', 'text'], ['call 416-555-0100', 'text'],
  ])('%s is %s', (value, type) => expect(typeOf(value)).toBe(type));

  it('a column is what most of it is, and only the type is said for a private kind', () => {
    expect(profileColumn(['416-555-0100', '416-555-0101', 'none', ''])).toEqual({ type: 'phone', filled: 3, distinct: 3 });
    expect(profileColumn([])).toEqual({ type: 'text', filled: 0, distinct: 0 });
  });
});

describe('shapes', () => {
  it('keep length, capitals and punctuation, and nothing else', () => {
    expect(shapeOf('Maple Groves')).toBe('Aaaaa Aaaaaa');
    expect(shapeOf("O'Test-Sample, José 4b")).toBe("A'Aaaa-Aaaaaa, Aaaa 9a");
    expect(shapeOf('مريم 李')).toBe('aaaa a');
    expect(shapeOf('e\u0301te\u0301')).toBe('aaa');
    expect(shapeOf('x'.repeat(200)).length).toBeLessThanOrEqual(41);
    expect(shapeOf('ok 🙂')).toBe('aa ?');
  });
  it('are at most three, the commonest first', () => {
    expect(profileColumn(['Aa Bb', 'Cc Dd', 'Abc', 'Abcd', 'Abcde Fg']).shapes).toHaveLength(3);
    expect(profileColumn(['Aa Bb', 'Cc Dd', 'Abc']).shapes[0]).toBe('Aa Aa');
  });
});

it('a label keeps our words, 1 and 2, and is short', () => {
  expect(maskLabel('Parent 2 Name (required)')).toBe('Parent 2 Name (aaaaaaaa)');
  expect(maskLabel('Contact 3')).toBe('Contact 9');
  expect(maskLabel('DOB (yyyy-mm-dd)')).toBe('DOB (aaaa-aa-aa)');
  expect(maskLabel('a '.repeat(400)).length).toBeLessThanOrEqual(80);
});
