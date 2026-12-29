// The privacy boundary of the list import: what a column becomes before a
// model may see it. Property-style: many generated addresses, numbers, dates
// and names, and none of them may come out the other side. Made-up people only.
const { profileColumn, scrub, shapeOf, typeOf, isPrivate } = require('../../../../services/listImport/profile');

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
const HEADINGS = ['Grade', 'Subject', 'Role', 'Class', 'Notes', 'Parent 1', 'Name', 'Mystery', 'ID', 'Gender', null];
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

describe('nothing private leaves in a column', () => {
  describe.each(Object.entries(KINDS))('%s', (_kind, make) => {
    it.each(HEADINGS)('under the heading %s: many distinct, few distinct, and a handful', (heading) => {
      for (let run = 0; run < 6; run += 1) {
        const all = many(120, make);
        expectNothingPrivate(profileColumn(heading, all), all);
        const few = many(int(1, 12), make);
        expectNothingPrivate(profileColumn(heading, repeated(60, few)), few);
        expectNothingPrivate(profileColumn(heading, few), few);
      }
    });

    it('inside a sentence, among ordinary values, or two to a cell', () => {
      const values = many(80, make);
      const sentences = values.map((v, i) => pick([
        `Please call ${v} after school`, `${v} (pick up)`, `Mom: ${v}`, `see ${v}, or ask the office`, `${v} / ${values[(i + 1) % values.length]}`,
      ]));
      for (const heading of ['Notes', 'Subject', 'Grade', 'Mystery', null]) {
        expectNothingPrivate(profileColumn(heading, sentences), values);
        expectNothingPrivate(profileColumn(heading, repeated(40, sentences.slice(0, 5))), values);
        expectNothingPrivate(profileColumn(heading, [...repeated(40, ['4', '5', 'JK']), ...sentences.slice(0, 4)]), values);
      }
    });

    it('in a heading, a sheet name or a file name', () => {
      const values = many(200, make);
      for (const v of values) expectNothingPrivate([scrub(v), scrub(`Contact ${v}`), scrub(`list ${v}.csv`), scrub(`${v}_${v}`)], [v]);
    });
  });

  it('also in other digits and wide letters', () => {
    const values = ['٤١٦٥٥٥٠١٠٠', '４１６-５５５-０１００', 'amina＠example.test', '416\u200b555\u200b0100'];
    for (const v of values) {
      expect(isPrivate(v)).toBe(true);
      for (const heading of HEADINGS) {
        const json = JSON.stringify(profileColumn(heading, repeated(20, [v])));
        expect(json).not.toContain(v);
        expect(json.normalize('NFKC')).not.toMatch(/@|\d{6}/);
      }
      expect(scrub(`x ${v}`)).not.toContain(v);
    }
  });

  it('an address with its @ missing or spelled out is never sent as typed', () => {
    for (const v of ['amina.haddad.example.com', 'amina at example dot com', 'amina(at)example.ca']) {
      for (const heading of HEADINGS) expect(JSON.stringify(profileColumn(heading, repeated(20, [v])))).not.toMatch(/amina|example/);
    }
  });
});

describe('names', () => {
  it('a column of 300 distinct names is only ever shape-masked', () => {
    const names = [...new Set(many(400, () => `${proper()} ${proper()}`))].slice(0, 300);
    for (const heading of ['Student', 'Name', 'Mystery', 'Class', null]) {
      const sent = profileColumn(heading, names);
      expect(sent).toMatchObject({ type: 'text', filled: 300, distinct: 300 });
      expect(sent.values).toBeUndefined();
      expect(sent.shapes.length).toBeGreaterThan(0);
      for (const shape of sent.shapes) expect(shape).toMatch(/^[aA9 .'’,-]+$/);
      const json = JSON.stringify(sent).toLowerCase();
      for (const name of names) for (const part of name.toLowerCase().split(' ')) expect(json.includes(`"${part}`) || json.includes(` ${part}`)).toBe(false);
    }
  });

  // Twelve or fewer names is what a small school's list looks like. They are
  // people, not categories, so the "12 or fewer are sent as typed" rule must not reach them.
  it.each([
    ['Name', ['Amina Test', 'Yusuf Test', 'Sara Sample']],
    ['Student', ['Test, Amina', 'Test, Yusuf']],
    ['First Name', ['Amina', 'Yusuf', 'French']],
    ['Last name', ['Haddad', 'Art', 'Khalil']],
    ['Parent 1', ['Amina Test', 'Yusuf Test']],
    ["Mother's Name", ['Amina Test']],
    ['Homeroom Teacher', ['Ms. Test', 'Mr. Sample']],
    ['Grade/Teacher', ['Haddad', 'Khalil']],
    ['Emergency contact', ['Grandma Layla', 'Uncle Sami']],
    ['Siblings', ['Zayd', 'Musa']],
    ['Mystery', ['Amina Test', 'Yusuf Test', 'Sara Sample']],
    ['Mystery', ['Amina', 'Yusuf', 'Sara']],
    [null, ['Amina Test', 'Yusuf Test', 'Sara Sample']],
    ['Class', ['4A - Ms. Haddad', '5B - Mr. Khalil']],
    ['Led by', ['Amina Haddad', 'Yusuf Khalil']],
    ['Class', ['Amina Haddad', 'Yusuf Khalil']],
    ['Group', ['Haddad, Amina', 'Khalil, Yusuf']],
    ['Role', ['Amina Haddad']],
    ['Phone', ['Haddad', 'Khalil']],
    ['Email', ['Amina', 'Yusuf']],
  ])('a short list of people under "%s" is masked, once or repeated', (heading, people) => {
    for (const values of [people, repeated(60, people)]) {
      const json = JSON.stringify(profileColumn(heading, values));
      if (heading === 'Mystery' && values.length > people.length && !people[0].includes(' ')) continue; // one repeated word under a heading that names nobody: a category
      for (const part of people.join(' ').split(/[^A-Za-z]+/)) if (part.length > 3) expect(json).not.toContain(part);
    }
  });
});

describe('what is sensitive without being a contact detail', () => {
  it.each([
    ['Medical Notes', ['Peanut allergy', 'Asthma']], ['Allergies', ['Peanuts', 'None']], ['Custody', ['Mother only']],
    ['Address', ['12 Test St', '9 Sample Ave']], ['Comments', ['Good', 'Late']], ['Health Condition', ['Diabetes']], ['IEP', ['Yes', 'No']],
  ])('%s is only ever shape-masked', (heading, list) => {
    const sent = profileColumn(heading, repeated(30, list));
    expect(sent.values).toBeUndefined();
    for (const v of list) expect(JSON.stringify(sent)).not.toContain(v);
  });
});

it('a street address is never sent as typed, whatever its column is called', () => {
  for (const heading of ['Room', 'Group', 'Pickup', 'Misc', null]) {
    for (const v of ['12 Testman Street', '4-120 Sampleton Rd.', '9 rue Testman', '77 Fixture Cres']) {
      expect(JSON.stringify(profileColumn(heading, repeated(30, [v])))).not.toMatch(/Testman|Sampleton|Fixture/);
    }
  }
});

describe('categories are sent as typed', () => {
  it('a column of 8 distinct subjects', () => {
    const subjects = ['Math', 'Science', 'English', 'French', 'Arabic', 'Art', 'Music', 'Physical Education'];
    for (const heading of ['Subject', 'Course name', 'Mystery', null]) {
      for (const values of [subjects, repeated(64, subjects)]) {
        const sent = profileColumn(heading, values);
        expect(sent.type).toBe('text');
        expect(sent.distinct).toBe(8);
        expect([...sent.values].sort()).toEqual([...subjects].sort());
      }
    }
  });

  it.each([
    ['Grade', ['Gr. 4', 'Grade Four', '4A', 'JK', 'Sr. K', '10']], ['Homeroom', ['4A', 'SK']], ['Student Grade', ['1', '2', '3']], ['Gender', ['M', 'F']], ['Sex', ['Boy', 'Girl']],
    ['Role', ['Teacher', 'Vice Principal', 'Admin']], ['Position', ['Homeroom Teacher', 'Office']], ['Grade', ['Senior Kinder', 'Junior Class']], ['Subject', ['Social Skills', 'Language Support']], ['Class', ['Owls', 'Bears']], ['Subject', ['Robotics', 'Qur’an']],
  ])('%s', (heading, list) => {
    expect([...profileColumn(heading, repeated(30, list)).values].sort()).toEqual([...list].sort());
  });

  it('is off past 12 distinct values', () => {
    const thirteen = Array.from({ length: 13 }, (_, i) => `club ${String.fromCharCode(97 + i)}`);
    expect(profileColumn('Subject', repeated(39, thirteen)).values).toBeUndefined();
    expect(profileColumn('Subject', repeated(36, thirteen.slice(0, 12))).values).toHaveLength(12);
  });

  it('leaves out only the private values of a category column', () => {
    const sent = profileColumn('Grade', [...repeated(30, ['4', '5']), '416-555-0100', 'ask amina@example.test']);
    expect([...sent.values].sort()).toEqual(['4', '5']);
    expect(sent.distinct).toBe(4);
  });

  it("isn't in the order of the rows, so two columns can't be lined up", () => {
    const order = (list) => profileColumn('Grade', list).values;
    expect(order(['5', '4', 'JK'])).toEqual(order(['JK', '5', '4']));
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
    expect(profileColumn('Cell', ['416-555-0100', '416-555-0101', 'none', ''])).toEqual({ type: 'phone', filled: 3, distinct: 3 });
    expect(profileColumn('Email', [])).toEqual({ type: 'text', filled: 0, distinct: 0 });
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
    expect(profileColumn('Name', ['Aa Bb', 'Cc Dd', 'Abc', 'Abcd', 'Abcde Fg']).shapes).toHaveLength(3);
    expect(profileColumn('Name', ['Aa Bb', 'Cc Dd', 'Abc']).shapes[0]).toBe('Aa Aa');
  });
});

describe('scrub', () => {
  it('leaves an ordinary heading as typed, a school year too', () => {
    for (const h of ['Student Name', 'Parent 1 – Phone #', 'Grade (2026-2027)', 'Grade 26/27', 'D.O.B. (yyyy-mm-dd)', 'Prénom', 'Phone 2']) expect(scrub(h)).toBe(h);
  });
  it('takes out only the private part when it can', () => {
    expect(scrub('Contact amina@example.test')).toBe('Contact [hidden]');
    expect(scrub('Ring 416-555-0100 first')).toBe('Ring [hidden] first');
    expect(scrub('export_20261229.csv')).toBe('export_[hidden].csv');
  });
  it('is short', () => expect(scrub('a '.repeat(400)).length).toBeLessThanOrEqual(121));
});
