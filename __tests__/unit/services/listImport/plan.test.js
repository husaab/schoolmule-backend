// What a checked list would do, row by row, without a database: the plan that
// both Check and Bring them in are made from. Made-up people only.
const { performance } = require('perf_hooks');
const { dateReader } = require('../../../../services/listImport/dates');
const { staffDirectory } = require('../../../../services/listImport/people');
const { planImport, staffEmails, SENTENCES } = require('../../../../services/listImport/plan');
const { describeSheet } = require('../../../../services/listImport/headings');
const { remapSheet } = require('../../../../services/listImport/mapper');

describe('dateReader', () => {
  const read = (values) => { const one = dateReader(values, new Date('2026-12-29T12:00:00Z')); return values.map(one); };
  it('reads what a school writes', () => {
    expect(read(['2016-05-01', '2016/5/1', '20160501', 'May 1, 2016', '1 May 2016', 'Sept. 3rd 2015', '3 févr. 2015', '1-May-16', '2016-05-01T00:00:00', '42491']))
      .toEqual(['2016-05-01', '2016-05-01', '2016-05-01', '2016-05-01', '2016-05-01', '2015-09-03', '2015-02-03', '2016-05-01', '2016-05-01', '2016-05-01']);
  });
  it('the day or the month first is settled by the whole column', () => {
    expect(read(['05/06/2016', '25/06/2016'])).toEqual(['2016-06-05', '2016-06-25']);
    expect(read(['05/06/2016', '06/25/2016'])).toEqual(['2016-05-06', '2016-06-25']);
    expect(read(['05/06/2016'])).toEqual(['2016-06-05']); // nothing says: day first, as everywhere in the app
    expect(read(['5/6/16', '13/6/16'])).toEqual(['2016-06-05', '2016-06-13']);
    expect(read(['05/06/2016', '25/06/2016', '06/25/2016', '04/04/2016'])).toEqual([null, '2016-06-25', '2016-06-25', '2016-04-04']); // both ways in one column: only what can't be mistaken
  });
  it('refuses what is no date, or no birth date', () => {
    expect(read(['31/02/2016', 'soon', '2016', '2031-01-01', '1890-01-01', '416-555-0100'])).toEqual([null, null, null, null, null, null]);
  });
});

describe('whom a list means', () => {
  const account = (id, first, last, more = {}) => ({ id, first, last, email: `${id}@example.test`, teaches: true, archived: false, ...more });
  const people = [account('a', 'Amina', 'Haddad'), account('b', 'Yusuf', 'Khalil'), account('c', 'Sara', 'Khalil'), account('d', 'José Luis', 'Test-Sample'), account('e', 'Hana', 'Al Haddad'),
    account('p', 'Noor', 'Head', { teaches: false }), account('g', 'Gone', 'Person', { archived: true }), account('m', 'Madonna', ''), account('w', 'Wait', 'Ing', { waiting: true })];
  const find = (raw, rows = []) => { const all = staffDirectory(people); for (const [name, as] of rows) all.add(name, as); const { person, why } = all.find(raw); return person ? person.id ?? person.planned.id : why; };

  it.each([
    ['a@example.test', 'a'], ['A@Example.test', 'a'], ['Amina Haddad', 'a'], ['Haddad, Amina', 'a'], ['Haddad، Amina', 'a'], ['ms. AMINA  haddad', 'a'], ['Haddad, Ms. Amina', 'a'], ['Jose Luis Test Sample', 'd'],
    ['Ms. Haddad', 'SEVERAL'], ['Ms. Al Haddad', 'e'], ['Ms.Al Haddad', 'e'], ['Ms. Amina', 'a'], ['Ms. Luis', 'd'], ['Mr. Test Sample', 'd'], ['Ms. Amina Haddad', 'a'], ['Mr. Yusuf', 'b'], ['Ms. Madonna', 'm'],
    ...['Mr.', 'Mrs', 'Ms', 'Miss', 'Mx.', 'Dr.', 'Prof.', 'Sir', 'Mme', 'Mlle', 'M.', 'Br.', 'Sr.', 'Brother', 'Sister', 'Ustadh', 'Ustadha', 'Ustaz', 'Sheikh', 'Shaykh', 'Sheikha', 'Imam', 'Moulana'].flatMap((t) => [[`${t} Yusuf`, 'b'], [`${t} Khalil`, 'SEVERAL']]),
    ['Mr. Wait Ing', 'WAITING'], ['Wait Ing', 'WAITING'], ['w@example.test', 'WAITING'], ['mailto:a@example.test', 'a'], ['MAILTO: a@example.test', 'a'],
    ['Hana Al Haddad', 'e'], ['Al Haddad, Hana', 'e'], ['Mr. Head', 'NOT_TEACHING'], ['Noor Head', 'NOT_TEACHING'], ['p@example.test', 'NOT_TEACHING'],
    ['Gone Person', 'ARCHIVED'], ['Mr. Khalil', 'SEVERAL'], ['Sara Khalil', 'c'],
    // Nothing near, half or turned round.
    ['Haddad', 'NOBODY'], ['Amina', 'NOBODY'], ['Ms. Amin', 'NOBODY'], ['Ms. Haddad Amina', 'NOBODY'], ['Mr. Luis Sample', 'NOBODY'], ['A. Haddad', 'NOBODY'], ['Amina Layla Haddad', 'NOBODY'], ['Haddad Amina', 'NOBODY'], ['Aminah Haddad', 'NOBODY'], ['Haddad, Hana Al', 'NOBODY'], ['Madonna', 'NOBODY'],
    ['Nobody Here', 'NOBODY'], ['', 'NOBODY'], ['x@example.test', 'NOBODY'], ['TBD', 'NOBODY'], ['Amina Haddad / Sara Khalil', 'NOBODY'], ['Amina & Haddad', 'NOBODY'], ['Haddad, Amina, Ms.', 'NOBODY'],
  ])('%s: %s', (raw, who) => expect(find(raw)).toBe(who));

  it('everybody counts: rows that come in, and rows that were left out', () => {
    const left = [{ first: 'Omar', last: 'Haddad', email: '' }];
    expect([find('Ms. Haddad', [left]), find('Amina Haddad', [left]), find('Omar Haddad', [left])]).toEqual(['SEVERAL', 'a', 'LEFT_OUT']);
    // Left out, with an address another person has: the address is nobody's.
    const wrong = [{ first: 'Omar', last: 'Other', email: 'a@example.test' }];
    expect([find('a@example.test', [wrong]), find('Ms. Other', [wrong]), find('Ms. Amina', [wrong])]).toEqual(['LEFT_OUT', 'LEFT_OUT', 'a']);
    const made = [{ first: 'Dina', last: 'New', email: 'n@example.test' }, { planned: { id: 'new' } }];
    expect([find('Ms. New', [made]), find('n@example.test', [made]), find('New, Dina', [made])]).toEqual(['new', 'new', 'new']);
    // The same person twice is one, and the account's own row is no second person.
    expect(find('Ms. New', [[made[0]], made, [made[0]]])).toBe('new');
    expect(find('Ms. Amina', [[{ first: 'Amina', last: 'Haddad', email: 'a@example.test' }, { account: 'a' }]])).toBe('a');
    // An account that can't be used and its own row are one, and the account is the reason; anybody else is another.
    for (const email of ['w@example.test', '']) expect([find('Ms. Ing', [[{ first: 'Wait', last: 'Ing', email }]]), find('Wait Ing', [[{ first: 'Wait', last: 'Ing', email }]])]).toEqual(['WAITING', 'WAITING']);
    expect(find('Ms. Ing', [[{ first: 'Sara', last: 'Ing', email: '' }]])).toBe('SEVERAL');
    // Everybody with the words in their name, wherever a list put them.
    const only = (accounts, rows, raw) => { const all = staffDirectory(accounts); for (const row of rows) all.add(row); const { person, why } = all.find(raw); return person?.id ?? why; };
    const omar = account('o', 'Omar', 'Khan');
    expect(only([account('s', 'Sara', 'Ali'), account('h', 'Ali', 'Hassan')], [], 'Mr. Ali')).toBe('SEVERAL');
    expect(only([omar], [{ first: 'Khan', last: 'Sara', email: '' }], 'Ms. Khan')).toBe('SEVERAL');
    expect(only([omar], [{ first: 'Khan', last: '', email: '' }], 'Ms. Khan')).toBe('SEVERAL');
    expect(only([account('g', 'Omar', 'Garcia Lopez')], [{ first: 'Maria Garcia', last: 'Lopez', email: '' }], 'Ms. Garcia Lopez')).toBe('SEVERAL');
    expect(only([omar], [], 'Ms. Khan')).toBe('o');
    // An account without a last name is no "Sara Khan".
    expect([only([account('x', 'Sara', '')], [], 'Sara Khan'), only([account('x', 'Sara', '')], [], 'Sara')]).toEqual(['NOBODY', 'NOBODY']);
    // A second person of one full name.
    expect(find('Amina Haddad', [[{ first: 'Amina', last: 'Haddad', email: '' }]])).toBe('SEVERAL');
  });
});

// A sheet as it stands after the first step, mapped by its headings.
let n = 0;
const sheet = (kind, text, valueMaps) => {
  const rows = text.split('\n').map((line) => line.split('|').map((c) => c.trim()));
  const { headerRow, columns, rowCount } = describeSheet(rows);
  n += 1;
  const mapped = remapSheet({ kind, rows, headerRow }, columns);
  return { sheetId: `s${n}`, kind, rows, headerRow, rowCount, columns: mapped.columns, mapping: mapped.mapping, valueMaps: valueMaps || mapped.valueMaps };
};
const TERM = { term_id: 't1', name: 'Term 1' };
const plan = (sheets, more = {}) => planImport({ sheets, students: [], people: [], classes: [], holders: new Map(), term: TERM, now: new Date('2026-12-29T12:00:00Z'), ...more });
const codes = (p) => p.problems.map((x) => [x.row, x.code, x.field, x.rowComesIn]);

describe('students', () => {
  it('a row becomes a student; a value that cannot be read is left out, the student is not', () => {
    const p = plan([sheet('students', `Student (Last, First)|Grade|DOB|Mother Name|Mother Phone|Mother Email|Student Email|Homeroom Teacher|Street|City
Test, Amina|Gr. 4A|2016-05-01|Rania Test|416-555-0100|Rania@Example.test|amina@example.test|Ms. Haddad|12 Test St|Mapleton
Sample, Yusuf|JK|someday|Huda Sample|555|huda.example.test|nope|Ms. Nobody||
Quiet, Sara|5|n/a|none|-|n/a||TBD||`)], { people: [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }] });
    expect(p.students.create.map((s) => s.values)).toEqual([
      { name: 'Amina Test', grade: '4', dateOfBirth: '2016-05-01', motherName: 'Rania Test', motherPhone: '416-555-0100', motherEmail: 'rania@example.test', studentEmail: 'amina@example.test', address: '12 Test St, Mapleton' },
      { name: 'Yusuf Sample', grade: 'JK', motherName: 'Huda Sample' },
      { name: 'Sara Quiet', grade: '5' },
    ]);
    expect(p.students.create.map((s) => [s.row, s.section, s.homeroom?.id ?? null])).toEqual([[2, 'A', 'a'], [3, null, null], [4, null, null]]);
    expect(codes(p)).toEqual([[3, 'BAD_DATE', 'dateOfBirth', true], [3, 'BAD_PHONE', 'motherPhone', true], [3, 'BAD_EMAIL', 'motherEmail', true], [3, 'BAD_EMAIL', 'studentEmail', true], [3, 'HOMEROOM_NOT_FOUND', 'homeroomTeacher', true]]);
    expect(p.counts).toEqual({ students: { create: 3, already: 0, problems: 0 }, staff: { create: 0, already: 0, problems: 0 }, parents: { create: 0, linked: 0, already: 0, problems: 0 }, classes: { create: 0, already: 0, problems: 0 } });
    expect(p.ready).toBe(true);
  });

  it('a row with no student in it is left out, and says every reason', () => {
    const p = plan([sheet('students', 'Student Name|Grade|Mother Phone\n|4|416-555-0100\nAmina Test||x\nYusuf Test|Gr. 9|\nSara Test|Owls|\n||\nTotal: 4||')]);
    expect(codes(p)).toEqual([[2, 'MISSING_NAME', 'name', false], [3, 'MISSING_GRADE', 'grade', false], [4, 'GRADE_OUTSIDE_RANGE', 'grade', false], [5, 'GRADE_NOT_READ', 'grade', false], [7, 'MISSING_GRADE', 'grade', false]]);
    expect(p.problems[2]).toMatchObject({ sheetId: expect.any(String), value: 'Gr. 9', message: expect.stringContaining('JK to Grade 8') });
    expect(p.counts.students).toEqual({ create: 0, already: 0, problems: 5 });
    expect(p.leftOut).toBe(5);
    expect(p.ready).toBe(true);
  });

  it("the admin's own reading of a grade wins, both ways", () => {
    const p = plan([sheet('students', 'Student Name|Grade\nAmina Test|Owls\nYusuf Test|4', { grade: { Owls: '3', 4: null } })]);
    expect(p.students.create.map((s) => s.values.grade)).toEqual(['3']);
    expect(codes(p)).toEqual([[3, 'GRADE_NOT_READ', 'grade', false]]);
    // The section stays the cell's own when only the grade was changed.
    const moved = plan([sheet('students', 'Student Name|Grade\nAmina Test|4A', { grade: { '4A': '5' } })]).students.create[0];
    expect([moved.values.grade, moved.section]).toEqual(['5', 'A']);
  });

  it('already here: the same name and grade, however it is written, in any script', () => {
    const here = [
      { student_id: '1', name: 'Amina  TEST', grade: '4' }, { student_id: '2', name: 'José Test', grade: '5' }, { student_id: '3', name: 'مريم اختبار', grade: '1' }, { student_id: '4', name: 'Sara Test', grade: '2' },
      { student_id: '5', name: 'Sara مريم', grade: '6' },
    ];
    const p = plan([sheet('students', 'Student Name|Grade\nAmina Test|4\nJose Test|5\nمريم اختبار|1\nSara Test|3\nعلي اختبار|1\nSara علي|6\nSara مريم|6')], { students: here });
    expect(p.students.already.map((s) => s.studentId)).toEqual(['1', '2', '3', '5']);
    expect(p.students.create.map((s) => s.values.name)).toEqual(['Sara Test', 'علي اختبار', 'Sara علي']); // the whole name counts, not its Latin half
    expect(p.counts.students).toEqual({ create: 3, already: 4, problems: 0 });
  });

  const list = (...lines) => [sheet('students', ['Student Name|Grade|OEN|DOB|Mother Email|Student Email', ...lines].join('\n'))];
  const orders = (...lines) => [lines, [...lines].reverse()];
  const count = (p) => [p.counts.students.create, p.counts.students.already, p.counts.students.problems];
  /** Each new student's name with the OEN they come in with. */
  const oens = (p) => Object.fromEntries(p.students.create.map((r) => [r.values.name, r.values.oen ?? null]));

  it('the same child twice in the lists comes in once; two children who share a name both do', () => {
    const p = plan([...list('Amina Test|4||2016-05-01||', 'Amina Test|4||||', 'Omar Test|4||2016-05-01||', 'Omar Test|4||2016-09-09||', 'Zayd Test|4|111 111 118|||', 'Zayd Test|4|222222226|||'), sheet('students', 'Student Name|Grade\nAmina Test|Grade 4')]);
    expect(p.students.create.map((s) => s.values.name)).toEqual(['Amina Test', 'Omar Test', 'Omar Test', 'Zayd Test', 'Zayd Test']);
    expect(codes(p)).toEqual([[3, 'DUPLICATE_IN_FILE', 'name', false], [2, 'DUPLICATE_IN_FILE', 'name', false], ...[4, 5, 6, 7].map((row) => [row, 'POSSIBLE_DUPLICATE', 'name', true])]);
  });

  it('whoever may be the same child is said, on both rows, in any order', () => {
    const said = (rows, students = []) => { const p = plan(list(...rows), { students }); return [p.counts.students.create, codes(p).filter((c) => c[1] === 'POSSIBLE_DUPLICATE').map((c) => c[0])]; };
    const both = (a, b) => orders(a, b).map((rows) => said(rows));
    for (const [a, b] of [
      ['Omar Test|4||2016-01-01||', 'Omar Test|4||2016-01-02||'], ['Omar Test|4|123456789|||', 'Omar Test|4|123456780|||'], // one name and grade, told apart by a digit
      ['Omar Ali|4||||', 'Ali Omar|4||||'],
      ['Omar Test|4||2016-01-01||', 'Omar Test|5||2016-01-01||'], ['Omar Ali|4||2016-01-01||', 'Ali Omar|5||2016-01-01||'], // a birth date in common
      ['Omar Test|4|123456789|||', 'Omar Test|5|123456789|||'],
      ['Omar A. Test|4||2016-01-01||', 'Omar Test|4||2016-01-01||'], ['Omar Ali Test|4|123456789|||', 'Omar Test|6|123456789|||'],
    ]) expect([a, b, ...both(a, b)]).toEqual([a, b, [2, [2, 3]], [2, [2, 3]]]);
    // Not said: a middle initial, the same name in another grade, or a birth date, with nothing else in common.
    for (const [a, b] of [['Omar A. Test|4||||', 'Omar Test|4||||'], ['Omar Test|4||||', 'Omar Test|5||||'], ['Omar Test|4||2016-01-01||', 'Omar Test|5||2016-09-09||'], ['Omar Test|4||2016-01-01||', 'Sara Test|4||2016-01-01||']]) expect([a, b, ...both(a, b)]).toEqual([a, b, [2, []], [2, []]]);
    // The same of a student at the school, one who was archived, and one who is here under a row of their own.
    const here = (more) => [{ student_id: '1', name: 'Omar Test', grade: '4', date_of_birth: '2016-01-01', ...more }];
    expect(said(['Omar Test|5||2016-01-01||'], here())).toEqual([1, [2]]);
    expect(said(['Omar B. Test|4||2016-01-01||'], here())).toEqual([1, [2]]);
    expect(said(['Omar Test|4||2016-01-01||'], here({ archived: true }))).toEqual([1, [2]]);
    expect(said(['Omar Test|5||||'], here())).toEqual([1, []]);
    const message = (rows, students) => plan(list(...rows), { students }).problems.find((x) => x.code === 'POSSIBLE_DUPLICATE').message;
    expect(message(['Omar Test|4||||'], here({ archived: true }))).toBe('Your school has an archived student who may be the same child. This one comes in as a new student.');
    expect(message(['Omar Test|5||2016-01-01||'], here())).toBe('Your school has a student with a similar name and the same birth date or OEN. This one comes in as a new student.');
    for (const rows of orders('Omar Test|4||2016-01-01||', 'Omar Test|5||2016-01-01||')) expect(said(rows, here({ date_of_birth: null }))[0]).toBe(1);
    for (const rows of orders('Omar Test|4|123456789|||', 'Omar Test|5|123456789|||')) {
      const p = plan(list(...rows), { students: here({ date_of_birth: null }) });
      expect([count(p), p.problems.map((x) => [x.code, rows[x.row - 2].split('|')[1]]).sort()]).toEqual([[1, 1, 0], [['OEN_SHARED', '4'], ['OEN_SHARED', '5'], ['POSSIBLE_DUPLICATE', '5'], ['SAME_NAME_OTHER_GRADE', '5']]]);
    }
  });

  // One rule. A row is quietly "already here" only when the match is certain: the name agrees in the order written,
  // and neither the OEN nor the birth date says otherwise. Nothing is ever written on a student who is here, and
  // whatever is not brought in for a weaker reason is said.
  describe('is it the same child?', () => {
    const one = (more = {}) => [{ student_id: '1', name: 'Child Test', grade: '4', oen: '111111111', date_of_birth: '2016-01-01', ...more }];
    const read = (row, more) => { const p = plan(list(row), { students: one(more) }); return [count(p), codes(p), p.students.already.map((r) => r.studentId)]; };
    const QUIET = [[0, 1, 0], [], ['1']];
    const UNSURE = [[0, 1, 0], [[2, 'ALREADY_HERE_UNSURE', 'name', false]], [null]];
    const TWO = [[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true]], []];

    it('the same name with nothing against it: here, and nothing to say', () => {
      for (const [row, more] of [['Child Test|4||||', {}], ['Child Test|4|111-111-111|2016-01-01||', {}], ['Test, Child|4||||', {}], ['Test، Child|4||||', {}], ['Test， Child|4||||', {}], ['CHILD  Tést|4|n/a|||', { oen: null, date_of_birth: null }],
        ['Child Test|5|111 111 111|||', {}], ['Child Test|4|s1001|||', { oen: 'S-1001' }], ['Child Test|4|00 10.02|||', { oen: '1002' }], ['Child Test|4||someday||', { date_of_birth: null }]]) expect([row, read(row, more).slice(0, 1).concat(read(row, more).slice(2))]).toEqual([row, [QUIET[0], QUIET[2]]]);
      expect(read('Child Test|4||||')).toEqual(QUIET);
    });

    it('another OEN, of any kind, or another birth date: a new student, and it is said', () => {
      expect(read('Child Test|4|222222222|2016-09-09||')).toEqual(TWO);
      expect(read('Child Test|4||2016-09-09||')).toEqual(TWO);
      expect(read('Child Test|4|222222222|2016-01-01||')).toEqual(TWO);
      expect(read('Child Test|4|1002|||', { oen: '1001' })).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true], [2, 'OEN_UNUSUAL', 'oen', true]], []]);
      expect(read('Child Test|4|S-1002|||', { oen: 'S-1001' })[0]).toEqual([1, 0, 0]);
    });

    it('the same words in another order is another child, on whichever side the comma is', () => {
      for (const row of ['Ali, Omar|4||||', 'Omar Ali|4||||', 'ALI،omar|4||||']) expect(read(row, { name: 'Ali Omar', oen: null, date_of_birth: null })).toEqual(TWO);
      expect(read('Ali Omar|4||||', { name: 'Ali, Omar', oen: null, date_of_birth: null })).toEqual(TWO);
      expect(read('Ali Omar|4||||', { name: 'Ali، Omar', oen: null, date_of_birth: null })).toEqual(TWO);
      expect(read('Omar Ali|4||||', { name: 'Ali, Omar', oen: null, date_of_birth: null })).toEqual(QUIET);
    });

    it('a match that is less than certain is not brought in, and is said', () => {
      expect(read('Test Child|4|111111111|||')).toEqual(UNSURE); // their OEN, the words turned round
      expect(read('Child Test|4|111111111|2016-09-09||')).toEqual(UNSURE); // their OEN, another birth date
      expect(read('Child Test|4||someday||')).toEqual(UNSURE); // a birth date nobody can read, and one on file
      for (const name of ['Child/Test', 'Child; Test', 'Child Test /', 'Child & Test', 'Child + Test', 'Child \\ Test', 'Child ∕ Test', 'Child؛ Test', 'Child ＆ Test']) expect(read(`${name}|4||||`)).toEqual(UNSURE);
      expect(read('Child Test|4||||', { name: 'Child; Test' })).toEqual(UNSURE);
      expect(plan(list('Child Test|4|111111111|2016-09-09||'), { students: one() }).problems[0]).toMatchObject({ value: 'Child Test', message: 'A student with a similar name is already here, so this row was not brought in. If this is a different child, add them by hand.' });
      // Two here fit equally.
      const two = [...one({ oen: null, date_of_birth: null }), ...one({ student_id: '2', oen: null, date_of_birth: null })];
      const p = plan(list('Child Test|4||||'), { students: two });
      expect([count(p), codes(p)]).toEqual(UNSURE.slice(0, 2));
      expect(plan(list('Child Test|4||2016-02-02||'), { students: [two[0], { ...two[1], date_of_birth: '2016-02-02' }] }).students.already[0].studentId).toBe('2');
    });

    it('nothing is written on a student who is here, and nothing else about the row is said', () => {
      const students = one({ mother_email: '' });
      const before = JSON.stringify(students);
      const p = plan(list('Child Test|4||||m@example.test|child@example.test'), { students });
      expect(JSON.stringify(students)).toBe(before);
      expect(p).not.toHaveProperty('fills');
      expect(p.students.already[0]).toEqual({ sheetId: expect.any(String), row: 2, grade: '4', section: null, studentId: '1' });
    });

    it("another student's OEN with another name: the child comes in without it, or is found by their own name", () => {
      const said = (row, students) => { const p = plan(list(row), { students }); return [count(p), codes(p), oens(p), p.problems[0]?.message]; };
      const LEFT_OFF = 'This OEN is already on another student, so it was left off this one. Check both.';
      expect(said('Sara Twin|4|111 111 111|2016-01-01||', one())).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Sara Twin': null }, LEFT_OFF]);
      expect(said('Child B. Test|4|111 111 111|2016-01-01||', one()).slice(0, 3)).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true], [2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Child B. Test': null }]);
      expect(said('Sara Twin|4|s 1001|||', one({ oen: 'S-1001' }))).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Sara Twin': null }, LEFT_OFF]);
      const sara = (more) => [...one(), { student_id: '2', name: 'Sara Twin', grade: '4', ...more }];
      expect(said('Sara Twin|4|111111111|||', sara({}))).toEqual([[0, 1, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], {}, 'This OEN is on another student at your school, so your list has it wrong here. Nothing was changed.']);
      expect(said('Sara Twin|4|111111111|||', sara({ oen: '333333333' })).slice(0, 2)).toEqual(UNSURE.slice(0, 2)); // hers says otherwise
      // On somebody who was archived, and on two at once.
      expect(said('Sara Twin|4|111111111|||', one({ archived: true }))).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Sara Twin': null }, 'This OEN is already on an archived student, so it was left off this one. Check both.']);
      expect(said('Child Test|4|111111111|||', one({ archived: true })).slice(0, 3)).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true], [2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Child Test': null }]);
      const shared = [...one(), { student_id: '2', name: 'Other Test', grade: '4', oen: '111-111-111' }];
      expect(said('Third Test|4|111111111|||', shared)).toEqual([[1, 0, 0], [[2, 'OEN_SHARED', 'oen', true]], { 'Third Test': null }, 'This OEN is already on more than one student, so it was left off this one. Check them all.']);
      expect(said('Other Test|4|111111111|||', shared).slice(0, 2)).toEqual([[0, 1, 0], []]);
    });

    it('two children with one name and grade and two OENs are two, also when one of the OENs is somebody else\'s', () => {
      for (const lines of orders('Sara Test|4|111111111|||', 'Sara Test|4|222222222|||')) {
        const p = plan(list(...lines), { students: one() });
        expect([count(p), p.students.create.map((r) => r.values.oen ?? null).sort(), p.problems.map((x) => [x.code, lines[x.row - 2].split('|')[2]]).sort()]).toEqual([
          [2, 0, 0], ['222222222', null], [['OEN_OF_ANOTHER', '111111111'], ['POSSIBLE_DUPLICATE', '111111111'], ['POSSIBLE_DUPLICATE', '222222222']],
        ]);
      }
      // Or when one of them is on two children of the lists.
      for (const lines of orders('Sara Test|4|333333333|||', 'Sara Test|4|222222222|||')) {
        const p = plan(list(...lines, 'Omar Test|4|333333333|||'));
        expect([count(p), p.students.create.map((r) => r.values.oen ?? null).sort()]).toEqual([[3, 0, 0], ['222222222', null, null]]);
      }
      // The same child twice is still one.
      expect(count(plan(list('Sara Test|4|111111111|||', 'Sara Test|4|111 111 111|||', 'Sara Test|4||||'), { students: one() }))).toEqual([1, 0, 2]);
    });

    it('two children in the lists with one OEN, in any order: neither gets it, and both are told', () => {
      for (const lines of orders('Sara Test|4|S-1001|||', 'Amina Test|2|s1001|||')) {
        const p = plan(list(...lines));
        expect([oens(p), codes(p)]).toEqual([{ 'Sara Test': null, 'Amina Test': null }, [[2, 'OEN_SHARED', 'oen', true], [3, 'OEN_SHARED', 'oen', true]]]);
        expect(p.problems[0].message).toBe('Two students in your lists have this OEN, so neither was given it. Check whose it is.');
      }
      // One of them is here already, without an OEN on file.
      for (const lines of orders('Child Test|4|999999999|||', 'Sara Twin|4|999999999|||')) {
        const p = plan(list(...lines), { students: one({ oen: null }) });
        expect([count(p), oens(p), codes(p)]).toEqual([[1, 1, 0], { 'Sara Twin': null }, [[2, 'OEN_SHARED', 'oen', true], [3, 'OEN_SHARED', 'oen', true]]]);
      }
      // Two of one name born on different days, and the words turned round.
      expect(oens(plan(list('Omar Ali|4|999999999|||', 'Ali Omar|4|999999999|||')))).toEqual({ 'Omar Ali': null, 'Ali Omar': null });
      for (const [a, b] of [['Sara Test|4|999999999|2016-01-01||', 'Sara Test|4|999999999|2016-09-09||'], ['Sara Test|4|999999999|||', 'Sara Test|5|999999999|||']]) {
        const apart = plan(list(a, b));
        expect([count(apart), apart.students.create.map((r) => r.values.oen), codes(apart).map((c) => c[1]).sort()]).toEqual([[2, 0, 0], [undefined, undefined], ['OEN_SHARED', 'OEN_SHARED', 'POSSIBLE_DUPLICATE', 'POSSIBLE_DUPLICATE']]);
      }
      // One of them has it on file already: she keeps it, and is told of the other.
      for (const lines of orders('Child Test|4|111111111|||', 'Sara Twin|4|111111111|||')) {
        const p = plan(list(...lines), { students: one() });
        expect(p.problems.map((x) => [x.code, lines[x.row - 2].split('|')[0], x.message]).sort()).toEqual([
          ['OEN_OF_ANOTHER', 'Sara Twin', 'This OEN is already on another student, so it was left off this one. Check both.'],
          ['OEN_SHARED', 'Child Test', 'This student already has this OEN and keeps it. The other row in your lists with it came in without it.'],
        ]);
      }
      // The same child twice keeps it.
      const same = plan(list('Sara Test|4|999999999|||', 'Sara Test|4|999 999 999|||'));
      expect([oens(same), codes(same)]).toEqual([{ 'Sara Test': '999999999' }, [[3, 'DUPLICATE_IN_FILE', 'name', false]]]);
    });

    it('an OEN that does not look like one is kept as written, and said', () => {
      const p = plan(list('Sara Test|4|S-1001|||', 'Amina Test|4|123 456 789|||', 'Omar Test|4|12345|||', 'Hana Test|4|١٢٣٤٥٦٧٨٠|||', 'Zayd Test|4|987654321.0|||'));
      expect(oens(p)).toEqual({ 'Sara Test': 'S-1001', 'Amina Test': '123 456 789', 'Omar Test': '12345', 'Hana Test': '١٢٣٤٥٦٧٨٠', 'Zayd Test': '987654321' }); // ".0" is the spreadsheet's
      expect(codes(p)).toEqual([[2, 'OEN_UNUSUAL', 'oen', true], [4, 'OEN_UNUSUAL', 'oen', true]]);
      expect(p.problems[0].message).toBe("This doesn't look like an OEN. It was kept as written.");
    });

    it('digits are digits in any script, and a spreadsheet\'s ".0" is none', () => {
      for (const oen of ['١١١١١١١١١', '۱۱۱۱۱۱۱۱۱', '１１１１１１１１１', '111111111.0', '111-111-111']) expect(codes(plan(list(`Sara Twin|4|${oen}|||`), { students: one() }))).toEqual([[2, 'OEN_OF_ANOTHER', 'oen', true]]);
    });

    it('what stands for no OEN is none, in the list and at the school', () => {
      for (const oen of ['N/A', 'na', '-', '--', '0', '000', '000 000 000', '0.0', 'TBD', 'None', 'nil', 'UNKNOWN', 'x', '?', '??', '٠٠٠', 'pending', 'TBC', 'Applied', 'applied for', 'not yet', 'Not available', 'new', 'No', 'n.a.']) {
        const p = plan(list(`Sara Test|4|${oen}|||`, `Omar Test|4|${oen}|||`), { students: one({ oen }) });
        expect([oen, codes(p), oens(p)]).toEqual([oen, [], { 'Sara Test': null, 'Omar Test': null }]);
      }
    });

    it('several rows for one student who is here: one is them, and every other row is said', () => {
      for (const lines of orders('Child Test|4||||', 'Child Test|4||2016-01-01||', 'Child Test|4||2016-09-09||')) {
        const p = plan(list(...lines), { students: one() });
        expect([count(p), p.students.already.map((r) => r.studentId)]).toEqual([[1, 1, 1], ['1']]);
        expect(p.problems.map((x) => x.code).sort()).toEqual(['DUPLICATE_IN_FILE', 'POSSIBLE_DUPLICATE']);
      }
      // Two children, and nothing on file to say which of them is here.
      for (const lines of orders('Child Test|4||2016-01-01||', 'Child Test|4||2016-09-09||')) {
        const p = plan(list(...lines), { students: one({ oen: null, date_of_birth: null }) });
        expect([count(p), p.students.already.map((r) => r.studentId), p.problems.map((x) => x.code).sort()]).toEqual([[1, 1, 0], [null], ['ALREADY_HERE_UNSURE', 'POSSIBLE_DUPLICATE']]);
      }
    });

    it('a list written last name first is read that way round, but for a cell with a comma', () => {
      const turned = (row, nameOrder = 'last_first') => { const p = plan([{ ...list(row)[0], nameOrder }], { students: one() }); return [count(p), codes(p), p.students.create.map((r) => r.values.name)]; };
      expect(turned('Test Child|4||||')).toEqual([[0, 1, 0], [], []]);
      expect(turned('Test, Child|4||||')).toEqual([[0, 1, 0], [], []]);
      expect(turned('Child Test|4||||')).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true]], ['Test Child']]);
      expect(turned('Test Child|4||||', 'first_last')[0]).toEqual([1, 0, 0]);
      expect(turned('El Haddad Sara Amina|4||||')[2]).toEqual(['Sara Amina El Haddad']);
    });

    it('what one row fills in, the next one is known by, in whatever order an OEN and a birth date come', () => {
      const came = (...rows) => { const p = plan([sheet('students', ['Student Name|Grade|OEN|DOB', ...rows.map((r) => `Omar Ali|4|${r}`)].join('\n'))]); return p.students.create.map((r) => r.row); };
      const [one, two, first, second] = ['123456789', '987654321', '2016-01-01', '2016-02-02'];
      expect(came(`${one}|`, `${one}|${first}`, `|${first}`)).toEqual([2]); // the third has the birth date the second told of the first
      expect(came(`|${first}`, `${one}|`)).toEqual([2]);
      expect(came(`|${first}`, `${one}|`, `${two}|${second}`, `|${second}`, `${one}|`)).toEqual([2, 4]);
      expect(came(`${one}|${first}`, `${two}|`, `|${second}`, `${two}|${second}`)).toEqual([2, 3]);
      expect(came(`${one}|${first}`, `${two}|${second}`, `|${second}`, `|${first}`, '|')).toEqual([2, 3]);
    });

    it('an OEN on two children born on different days goes to neither, nor to a row without a birth date that could be either', () => {
      const p = plan([sheet('students', 'Student Name|Grade|OEN|DOB\nOmar Ali|4|123456789|\nOmar Ali|4|123456789|2016-02-02\nOmar Ali|4|123456789|2016-01-01')]);
      expect(p.students.create.map((r) => [r.row, r.values.oen ?? null])).toEqual([[2, null], [4, null]]);
      expect(codes(p).filter((c) => c[1] === 'OEN_SHARED').map((c) => c[0])).toEqual([2, 4]);
    });

    // An outside judge. It reads names, OENs and birth dates by itself, says what should become of every row, and knows
    // nothing of how the plan was made.
    it('for any school and any list: nobody who is here is written on, no OEN goes to two, and every row has the outcome and the words it should', () => {
      let seed = 20261229;
      const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const pick = (from) => from[Math.floor(rnd() * from.length)];
      const some = (from, to, make) => Array.from({ length: from + Math.floor(rnd() * (to - from + 1)) }, (_, i) => make(i));
      const NAMES = [['Omar', 'Ali'], ['Ali', 'Omar'], ['Omar', 'B', 'Ali'], ['Sara', 'Ali'], ['Amina', 'Test'], ['Test', 'Amina']];
      const OENS = [null, null, '1001', '1002', 'S1001', 'ab12c', '123456789', '987654321', '1234567890', 'N/A', '-', '000', 'tbd', '?'];
      const [DAYS, GRADES] = [[null, null, '2016-01-01', '2016-02-02'], ['4', '4', '4', '5']];
      const writeName = (words) => {
        const [first, last] = [words.slice(0, -1).join(' '), words[words.length - 1]];
        return pick([words.join(' '), words.join(' '), words.join('  ').toUpperCase(), `${last}, ${first}`, `${last}، ${first}`, `${last}，${first}`, `${first}/${last}`, `${first}; ${last}`, `${first} & ${last}`]);
      };
      const arabic = (text) => text.replace(/\d/g, (d) => '٠١٢٣٤٥٦٧٨٩'[d]);
      const writeOen = (oen) => (!oen || !/[1-9]/.test(oen) ? oen : pick([oen, oen.toUpperCase(), `0${oen}`, oen.split('').join('-'), `${oen.slice(0, 2)} ${oen.slice(2)}`, `${oen.slice(0, 3)}.${oen.slice(3)}`, arabic(oen), /^\d+$/.test(oen) ? `${oen}.0` : oen]));

      const nameOf = (text, lastFirst) => {
        const parts = text.toLowerCase().split(/[,،，]/);
        const words = (parts.length === 2 ? `${parts[1]} ${parts[0]}` : text.toLowerCase()).split(/\s+/).filter(Boolean);
        return (parts.length === 1 && lastFirst ? [...words.slice(1), words[0]] : words).join(' ').split(/[\s/;&]+/).filter(Boolean).join(' ');
      };
      const keyOf = (oen) => (oen && /[1-9]/.test(oen.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d))) ? oen.toLowerCase().replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d)).replace(/^(\d+)\.0$/, '$1').replace(/[\s.-]/g, '').replace(/^0+/, '') : null);
      const arabicOff = (text) => text.replace(/[٠-٩]/g, (d) => '٠١٢٣٤٥٦٧٨٩'.indexOf(d));
      const differ = (a, b) => Boolean(a && b && a !== b);
      const sorted = (name) => name.split(' ').sort().join(' ');
      const within = (a, b) => a.split(' ').every((w) => b.split(' ').includes(w)) || b.split(' ').every((w) => a.split(' ').includes(w));
      const isLinked = (a, b) => {
        const shares = (a.born && a.born === b.born) || (a.key && a.key === b.key);
        return (sorted(a.name) === sorted(b.name) && a.grade === b.grade) || Boolean(shares && within(a.name, b.name));
      };
      const isCertain = (row, s) => !s.archived && !/[;/&]/.test(row.written + s.written) && row.name === s.name && !differ(row.key, s.key) && !differ(row.born, s.born) && (row.grade === s.grade || Boolean(row.key && row.key === s.key));

      const seen = {};
      for (let i = 0; i < 12000; i += 1) {
        const lastFirst = rnd() < 0.25;
        const students = some(0, 3, (n) => ({ student_id: `pupil-${n}`, name: writeName(pick(NAMES)), grade: pick(GRADES), oen: writeOen(pick(OENS)), date_of_birth: pick(DAYS), archived: rnd() < 0.15 }));
        const lines = some(1, 5, () => ({ name: writeName(pick(NAMES)), grade: pick(GRADES), oen: writeOen(pick(OENS)), born: pick(DAYS), inside: pick(['', '', 'A', 'B']), beside: pick(['', '', 'A', 'b', 'Sec. A', '(B)', 'Morning', 'n/a']) }));
        const before = JSON.stringify(students);
        const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }];
        const kids = (these) => ({ ...sheet('students', ['Student Name|Grade|OEN|DOB|Section', ...these.map((r) => `${r.name}|${r.grade}${r.inside}|${r.oen || ''}|${r.born || ''}|${r.beside}`)].join('\n')), nameOrder: lastFirst ? 'last_first' : 'first_last' });
        const EXISTING = [['art', null], ['art 4a', 'a'], ['4b art', 'b']];
        const look = (these) => plan([kids(these), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Haddad\nGym|4A|Ms. Haddad\nGym|4B|Ms. Haddad')], { students, people, classes: EXISTING.map(([subject]) => ({ class_id: subject, subject, grade: '4', teacher_id: 'a' })) });
        const p = look(lines);
        const here = students.map((s) => ({ id: s.student_id, archived: s.archived, written: s.name, name: nameOf(s.name), grade: s.grade, key: keyOf(s.oen), born: s.date_of_birth }));
        const rows = lines.map((r, n) => ({ row: n + 2, written: r.name, name: nameOf(r.name, lastFirst), grade: r.grade, key: keyOf(r.oen), oen: r.oen, born: r.born, inside: r.inside.toLowerCase(), beside: ({ 'Sec. A': 'a', '(B)': 'b', Morning: '?', 'n/a': '' })[r.beside] ?? r.beside.toLowerCase() }));
        const about = { students, lines, lastFirst, plan: { create: p.students.create.map((r) => [r.row, r.values]), already: p.students.already, problems: codes(p) } };
        const agree = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) expect({ about, what, got }).toEqual({ about, what, got: want }); };

        // (i) Every place in the plan that names a student who is here. Two are allowed: who a row is, and a new class
        // that takes its grade, which is announced. No archived student is in one.
        agree('the list we gave', JSON.stringify(students), before);
        const named = [];
        const walk = (value, path) => { if (typeof value === 'string') { if (value.startsWith('pupil-')) named.push([path, value]); } else if (value && typeof value === 'object') for (const [key, inside] of Object.entries(value)) walk(inside, `${path}.${key}`.replace(/\.\d+/g, '')); };
        walk(p, '');
        const taken = named.filter(([path]) => path === '.classes.create.studentIds').map(([, id]) => id);
        agree('students written on', named.filter(([path]) => !['.classes.create.studentIds', '.students.already.studentId'].includes(path)), []);
        const sectionOf = (r) => (r.beside && r.beside !== '?' ? r.beside : r.inside) || null;
        const placeOf = (s) => { const sure = p.students.already.find((r) => r.studentId === s.id); return sure ? sectionOf(rows.find((r) => r.row === sure.row)) : null; };
        for (const [n, section] of [[0, null], [1, 'a'], [2, 'b']]) agree(`who new class ${n} takes`, [...p.classes.create[n].studentIds].sort(), here.filter((s) => !s.archived && s.grade === '4' && (!section || placeOf(s) === section)).map((s) => s.id));
        agree('which classes the new ones join', [...EXISTING.map(([id]) => p.enrol.existing.find((e) => e.classId === id)?.newStudents ?? []), ...p.classes.create.map((c) => c.newStudents)],
          [...EXISTING, [0, null], [1, 'a'], [2, 'b']].map(([, section]) => p.students.create.flatMap((c, n) => { const r = rows.find((one) => one.row === c.row); return r.grade === '4' && (!section || sectionOf(r) === section) ? [n] : []; })));
        agree('that it is said', /will also take \d+ Grade 4 students? who (?:is|are) here already/.test(p.enrolSummary ?? ''), taken.length > 0);
        for (const { newStudents } of [...p.enrol.existing, ...p.classes.create]) agree('new students only', newStudents.filter((n) => !p.students.create[n]), []);
        // (ii) No OEN is given to somebody while another has it.
        const given = new Map(p.students.create.map((r) => [r.row, keyOf(r.values.oen)]));
        const keys = [...given.values()].filter(Boolean);
        agree('an OEN on two', keys.filter((k, n) => here.some((s) => s.key === k) || keys.indexOf(k) !== n), []);
        // (iii) Every row: what became of it, and exactly the words that go with that.
        const isNew = new Set(given.keys());
        const isHere = new Map(p.students.already.map((r) => [r.row, r.studentId]));
        const saidOf = (row) => p.problems.filter((x) => x.row === row).map((x) => `${x.code} ${x.rowComesIn}`).sort();
        const repeated = (r) => !isNew.has(r.row) && !isHere.has(r.row);
        // Which rows have to come in, or be found, whatever the plan thinks: decided from the lists alone.
        const odd = (r) => /[;/&]/.test(r.written);
        const isOther = (a, b) => a.name !== b.name || differ(a.key, b.key) || differ(a.born, b.born) || odd(a) || odd(b);
        for (const r of rows) {
          const mates = rows.filter((o) => o !== r && o.grade === r.grade && o.name === r.name);
          const ofTheirs = here.filter((s) => !s.archived && sorted(s.name) === sorted(r.name) && (s.grade === r.grade || (r.key && s.key === r.key)));
          if (!ofTheirs.length && mates.every((o) => isOther(r, o))) agree(`row ${r.row} comes in`, isNew.has(r.row), true);
          if (ofTheirs.length === 1 && isCertain(r, ofTheirs[0]) && !rows.some((o) => o !== r && sorted(o.name) === sorted(r.name))) agree(`row ${r.row} is found`, isHere.get(r.row), ofTheirs[0].id);
          const twin = mates.find((o) => isNew.has(o.row) && o.row < r.row && !odd(o) && !odd(r) && (!r.key || r.key === o.key) && (!r.born || r.born === o.born));
          if (twin) agree(`row ${r.row} is row ${twin.row} again`, isNew.has(r.row), false);
        }
        for (const r of rows) {
          const holders = here.filter((s) => r.key && s.key === r.key);
          // On two different children anywhere in the lists, also when this row could be either of them.
          const carriers = rows.filter((o) => o.key && o.key === r.key);
          const contested = carriers.some((o) => carriers.some((x) => o.name !== x.name || o.grade !== x.grade || differ(o.born, x.born) || (o !== x && /[;/&]/.test(o.written + x.written))));
          let want;
          if (isNew.has(r.row)) {
            want = [];
            // What a repeated row knows belongs to the row it repeats: a link through one may be said.
            const them = (o) => [o, ...rows.filter((x) => repeated(x) && x.name === o.name)];
            const direct = here.some((s) => isLinked(r, s)) || rows.some((o) => o !== r && !repeated(o) && isLinked(r, o));
            const through = them(r).some((x) => here.some((s) => isLinked(x, s)) || rows.some((o) => o !== r && !repeated(o) && them(o).some((y) => y !== x && isLinked(x, y))));
            if (direct || (through && saidOf(r.row).includes('POSSIBLE_DUPLICATE true'))) want.push('POSSIBLE_DUPLICATE true');
            // The same name in another grade, unless a student who is here was named already.
            const linkedHere = (x) => here.some((s) => !s.archived && isLinked(x, s));
            const otherGrade = here.some((s) => !s.archived && s.name === r.name && s.grade !== r.grade);
            if (otherGrade && !linkedHere(r) && !(them(r).some(linkedHere) && !saidOf(r.row).includes('SAME_NAME_OTHER_GRADE true'))) want.push('SAME_NAME_OTHER_GRADE true');
            if (holders.length) want.push(holders.length > 1 ? 'OEN_SHARED true' : 'OEN_OF_ANOTHER true');
            else if (contested) want.push('OEN_SHARED true');
            if (r.beside === '?') want.push('SECTION_NOT_READ true');
            else if (r.beside && r.inside && r.beside !== r.inside) want.push('SECTION_CONFLICT true');
            if (!holders.length && !contested && r.key && !/^\d{9}$/.test(arabicOff(r.oen).replace(/^(\d+)\.0$/, '$1').replace(/[\s.-]/g, ''))) want.push('OEN_UNUSUAL true');
            agree(`the OEN of row ${r.row}`, given.get(r.row), holders.length || contested ? null : r.key);
          } else if (isHere.get(r.row)) {
            const s = here.find((one) => one.id === isHere.get(r.row));
            agree(`row ${r.row} is certainly them`, isCertain(r, s), true);
            const keeps = s.key && s.key === r.key;
            want = holders.length && !keeps ? ['OEN_OF_ANOTHER true'] : (keeps ? rows.some((o) => o.key === r.key && isNew.has(o.row)) : contested) ? ['OEN_SHARED true'] : [];
          } else if (isHere.has(r.row)) {
            want = ['ALREADY_HERE_UNSURE false'];
            agree(`somebody like row ${r.row}`, here.some((s) => !s.archived && sorted(s.name) === sorted(r.name)), true);
          } else {
            want = ['DUPLICATE_IN_FILE false'];
            agree(`another row like ${r.row}`, rows.some((o) => o !== r && !repeated(o) && (o.name === r.name && !odd(o) && !odd(r)) && (!isOther(r, o) || (r.key && r.key === o.key))), true);
          }
          agree(`what is said of row ${r.row}`, saidOf(r.row), want.sort());
          for (const code of want.length ? want : ['QUIET']) seen[code] = (seen[code] || 0) + 1;
        }
        agree('one row in silence for each student', new Set([...isHere.values()].filter(Boolean)).size, [...isHere.values()].filter(Boolean).length);
        agree('the counts', count(p).reduce((x, y) => x + y, 0), rows.length);
        agree('the tally', p.problemCounts, p.problems.reduce((all, x) => ({ ...all, [x.code]: (all[x.code] || 0) + 1 }), {}));
        // Turned upside down it finds the same students.
        const who = (q) => q.students.already.map((r) => r.studentId).filter(Boolean).sort();
        agree('the same students', who(look([...lines].reverse())), who(p));
      }
      expect(Object.keys(seen).sort()).toEqual(['ALREADY_HERE_UNSURE false', 'DUPLICATE_IN_FILE false', 'OEN_OF_ANOTHER true', 'OEN_SHARED true', 'OEN_UNUSUAL true', 'POSSIBLE_DUPLICATE true', 'QUIET', 'SAME_NAME_OTHER_GRADE true', 'SECTION_CONFLICT true', 'SECTION_NOT_READ true']);
      for (const [what, n] of Object.entries(seen)) expect({ what, often: n > 500 }).toEqual({ what, often: true });
    }, 60_000);
  });

  it("a student's own address is nobody else's: not another child's, and not a parent's", () => {
    const read = (rows, students = []) => { const p = plan(list(...rows), { students }); return [p.students.create.map((r) => r.values.studentEmail ?? null), codes(p).filter((c) => c[1] === 'STUDENT_EMAIL_NOT_ALLOWED').map((c) => [c[0], c[3]])]; };
    expect(read(['Sara Test|4|||m@example.test|sara@example.test', 'Omar Test|4||||omar@example.test'])).toEqual([['sara@example.test', 'omar@example.test'], []]);
    for (const rows of orders('Sara Test|4||||kids@example.test', 'Omar Test|4||||KIDS@example.test')) expect(read(rows)).toEqual([[null, null], [[2, true], [3, true]]]);
    expect(read(['Sara Test|4|||m@example.test|m@example.test'])).toEqual([[null], [[2, true]]]);
    expect(read(['Sara Test|4|||m@example.test|', 'Omar Test|4||||m@example.test'])).toEqual([[null, null], [[3, true]]]); // his aunt's, say
    expect(read(['Sara Test|4||||kid@example.test', 'Sara Test|4||||kid@example.test'])).toEqual([['kid@example.test'], []]); // one child, twice
    const here = [{ student_id: '1', name: 'Hana Test', grade: '4', student_email: 'Hana@example.test ', father_email: 'dad@example.test' }];
    expect(read(['Omar Test|4||||hana@example.test', 'Zayd Test|4||||dad@example.test'], here)).toEqual([[null, null], [[2, true], [3, true]]]);
  });

  it('a gender we cannot read is said, and left blank', () => {
    const p = plan([sheet('students', 'Student Name|Grade|Gender\nAmina Test|4|Fe male\nYusuf Test|4|M\nSara Test|4|n/a')]);
    expect(codes(p)).toEqual([[2, 'GENDER_NOT_READ', 'gender', true]]);
    expect(p.students.create.map((s) => s.values.gender)).toEqual([undefined, 'male', undefined]);
  });
});

describe('staff', () => {
  const holders = new Map([['here@example.test', { userId: 'u1' }], ['away@example.test', {}], ['owner@example.test', { owner: true }]]);
  const list = sheet('staff', `Name|Email|Position|Job Title
Ms. Amina Test|Amina@Example.test|Homeroom Teacher|Grade 4
Yusuf Test|yusuf@example.test|Principal|Principal
Sara Test|sara@example.test||
Hana Test|here@example.test|Teacher|
Omar Test|away@example.test|Teacher|
Zayd Test|owner@example.test|Teacher|
Noor Test|noor@|Teacher|
Musa Test||Teacher|
Madonna|m@example.test|Teacher|
Dina Test|dina@example.test|Office Secretary|
Amina Test|amina@example.test|Teacher|`);
  const people = [{ id: 'u1', first: 'Hana', last: 'Test', email: 'here@example.test', teaches: true }];

  it('each row, by the rules an invitation follows', () => {
    const p = plan([list], { holders, people });
    expect(p.staff.create.map(({ row, first, last, email, role, title, honorific }) => ({ row, first, last, email, role, title, honorific }))).toEqual([
      { row: 2, first: 'Amina', last: 'Test', email: 'amina@example.test', role: 'TEACHER', title: 'Grade 4', honorific: 'Ms.' },
      { row: 3, first: 'Yusuf', last: 'Test', email: 'yusuf@example.test', role: 'ADMIN', title: 'Principal', honorific: null },
      { row: 4, first: 'Sara', last: 'Test', email: 'sara@example.test', role: 'TEACHER', title: null, honorific: null },
    ]);
    expect(codes(p)).toEqual([
      [6, 'EMAIL_OTHER_SCHOOL', 'email', false], [7, 'EMAIL_NOT_ALLOWED', 'email', false], [8, 'BAD_EMAIL', 'email', false], [9, 'MISSING_EMAIL', 'email', false],
      [10, 'MISSING_NAME', 'fullName', false], [11, 'ROLE_NOT_READ', 'role', false], [12, 'DUPLICATE_IN_FILE', 'email', false],
    ]);
    expect(p.counts.staff).toEqual({ create: 3, already: 1, problems: 7 });
  });

  it('a list written last name first is read that way round', () => {
    const turned = sheet('staff', 'Name|Email|Role\nKhan Amina|a@example.test|Teacher\nMs. Al Haddad Sara Lina|s@example.test|Teacher\nTest, Omar|o@example.test|Teacher\nMadonna|m@example.test|Teacher');
    const read = (nameOrder) => plan([{ ...turned, nameOrder }]).staff.create.map((x) => [x.first, x.last]);
    expect(read('last_first')).toEqual([['Amina', 'Khan'], ['Sara Lina', 'Al Haddad'], ['Omar', 'Test']]);
    expect(read('first_last')).toEqual([['Khan', 'Amina'], ['Al Haddad Sara', 'Lina'], ['Omar', 'Test']]);
  });

  it('a last name of two words stays whole, in one column or two', () => {
    for (const rows of ['Name|Email|Role\nSara Al Haddad|s@example.test|Teacher\nOmar van der Test|o@example.test|Teacher', 'First Name|Last Name|Email|Role\nSara|Al Haddad|s@example.test|Teacher\nOmar|van der Test|o@example.test|Teacher']) {
      const p = plan([sheet('staff', rows), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Al Haddad\nArt|4|Haddad, Sara Al\nGym|4|Al Haddad, Sara\nMusic|4|Mr. van der Test')]);
      expect(p.staff.create.map((x) => [x.first, x.last])).toEqual([['Sara', 'Al Haddad'], ['Omar', 'van der Test']]);
      expect([p.classes.create.map((c) => [c.subject, c.teacher.planned.first]), codes(p)]).toEqual([[['Math', 'Sara'], ['Gym', 'Sara'], ['Music', 'Omar']], [[3, 'TEACHER_NOT_FOUND', 'teacher', false]]]);
    }
  });

  it('names everyone who would become an administrator', () => {
    expect(plan([list], { holders, people }).admins).toEqual([{ sheetId: list.sheetId, row: 3, name: 'Yusuf Test', email: 'yusuf@example.test' }]);
  });

  it('an email that is another person\'s account: the row is left out, and no class goes to that person', () => {
    const omar = [{ id: 'u1', first: 'Omar', last: 'Khan', email: 'khan@example.test', teaches: true }];
    const held = new Map([['khan@example.test', { userId: 'u1' }]]);
    const read = (name, taughtBy = name) => {
      const p = plan([sheet('staff', `Name|Email|Role\n${name}|khan@example.test|Teacher`), sheet('classes', `Subject|Grade|Teacher\nMath|4|${taughtBy}`)], { holders: held, people: omar });
      return [p.counts.staff.already, p.problems.map((x) => [x.code, x.rowComesIn]), p.classes.create.map((c) => c.teacher.id)];
    };
    const NOT_HERS = [0, [['EMAIL_HELD_BY_OTHER', false], ['TEACHER_NOT_FOUND', false]], []];
    for (const taughtBy of ['Sara Khan', 'Ms. Khan', 'Khan, Sara', 'S. Khan', 'khan@example.test']) expect([taughtBy, read('Sara Khan', taughtBy)]).toEqual([taughtBy, NOT_HERS]);
    expect(read('Sara Khan', 'Omar Khan')).toEqual([0, [['EMAIL_HELD_BY_OTHER', false]], ['u1']]);
    // The same first name, and the same last name or none.
    for (const name of ['Omar Khan', 'Mr. Omar Khan', 'Khan, Omar', 'OMAR KHAN']) expect([name, read(name)]).toEqual([name, [1, [], ['u1']]]);
    expect(read('Omar', 'Omar Khan')).toEqual([1, [], ['u1']]);
    // One letter apart is another person, and so is another last name.
    for (const name of ['Omer Khan', 'O. Khan', 'Omar Haddad', 'Khan Omar', 'Omar A. Khan', 'Amar Khan']) expect([name, read(name)[0], read(name)[2]]).toEqual([name, 0, []]);
    for (const [one, other] of [['Sara', 'Hana'], ['Sami', 'Rami'], ['Lina', 'Dina']]) {
      const p = plan([sheet('staff', `Name|Email|Role\n${other} Khan|khan@example.test|Teacher`), sheet('classes', `Subject|Grade|Teacher\nMath|4|${other} Khan\nArt|4|Ms. Khan`)], { holders: held, people: [{ ...omar[0], first: one }] });
      expect([other, p.counts.staff, p.classes.create]).toEqual([other, { create: 0, already: 0, problems: 1 }, []]);
    }
  });

  it('two people with one email in the lists: the second is left out, and no class goes to the first for it', () => {
    const p = plan([sheet('staff', 'Name|Email|Role\nOmar Khan|khan@example.test|Teacher\nSara Khan|khan@example.test|Teacher\nOmar Khan|khan@example.test|Teacher'), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Khan\nArt|4|Omar Khan\nGym|4|khan@example.test')]);
    expect(p.problems.map((x) => [x.row, x.code])).toEqual([[3, 'EMAIL_HELD_BY_OTHER'], [4, 'DUPLICATE_IN_FILE'], [2, 'TEACHER_NOT_FOUND'], [4, 'TEACHER_NOT_FOUND']]);
    expect(p.classes.create.map((c) => c.subject)).toEqual(['Art']);
    // Nor when somebody is left out for another reason: this Ms. Khan has no email.
    const bare = plan([sheet('staff', 'Name|Email|Role\nSara Khan||Teacher'), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Khan'), sheet('students', 'Student Name|Grade|Homeroom Teacher\nZayd Test|4|Ms. Khan')], { people: [{ id: 'u1', first: 'Omar', last: 'Khan', email: 'o@example.test', teaches: true }] });
    expect([bare.classes.create, bare.students.create[0].homeroom]).toEqual([[], null]);
    expect(bare.problems.filter((x) => /NOT_FOUND/.test(x.code)).map((x) => [x.code, x.rowComesIn, x.message])).toEqual(['TEACHER_NOT_FOUND', 'HOMEROOM_NOT_FOUND'].map((code) => [code, code[0] === 'H', '“Ms. Khan” could be more than one person at your school or in your lists. Write their email or full name.']));
  });

  it('an administrator who is here and does not teach is who is meant, and is said', () => {
    const head = { id: 'h', first: 'Noor', last: 'Khan', email: 'h@example.test', teaches: false };
    const omar = { id: 'u1', first: 'Omar', last: 'Khan', email: 'o@example.test', teaches: true };
    const read = (people) => { const p = plan([sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Khan')], { people }); return [p.classes.create.length, p.problems.map((x) => [x.code, x.rowComesIn])]; };
    expect(read([head])).toEqual([0, [['TEACHER_DOES_NOT_TEACH', false]]]);
    expect(read([head, omar])).toEqual([0, [['TEACHER_NOT_FOUND', false]]]);
    expect(read([omar])).toEqual([1, []]);
    expect(plan([sheet('students', 'Student Name|Grade|Homeroom Teacher\nZayd Test|4|Noor Khan')], { people: [head] }).problems.map((x) => [x.code, x.field, x.rowComesIn])).toEqual([['TEACHER_DOES_NOT_TEACH', 'homeroomTeacher', true]]);
  });

  it('somebody with an account under another email is said, and a waiting or archived account says why', () => {
    const sara = (more) => ({ id: 's', first: 'Sara', last: 'Khan', email: 's@example.test', teaches: true, ...more });
    const read = (staff, taughtBy, account, held = {}) => {
      const p = plan([sheet('staff', `Name|Email|Role\n${staff}`), sheet('classes', `Subject|Grade|Teacher\nMath|4|${taughtBy}`)], { people: [account], holders: new Map(Object.entries(held)) });
      return [p.counts.staff.create, p.problems.map((x) => [x.code, x.rowComesIn]), p.problems.find((x) => x.code === 'TEACHER_NOT_FOUND')?.message];
    };
    const again = [['TEACHER_NOT_FOUND', false], ['POSSIBLE_DUPLICATE_STAFF', true]];
    expect(read('Sara Khan|other@example.test|Teacher', 'Sara Khan', sara())).toEqual([1, again, '“Sara Khan” could be more than one person at your school or in your lists. Write their email or full name.']);
    expect(read('KHAN, Sara|other@example.test|Teacher', 'other@example.test', sara())).toEqual([1, [['POSSIBLE_DUPLICATE_STAFF', true]], undefined]);
    expect(read('Sara Khalil|other@example.test|Teacher', 'Ms. Khan', sara())).toEqual([1, [], undefined]);
    const row = 'Sara Khan|s@example.test|Teacher';
    const out = [['ALREADY_AS_OTHER_ROLE', false], ['TEACHER_NOT_FOUND', false]];
    for (const taughtBy of ['Sara Khan', 'Ms. Khan', 's@example.test']) {
      expect(read(row, taughtBy, sara({ waiting: true }), { 's@example.test': { otherRole: true } })).toEqual([0, out, `“${taughtBy}” has an account that is waiting for approval.`]);
      expect(read(row, taughtBy, sara({ archived: true }), { 's@example.test': { otherRole: true } })).toEqual([0, out, `“${taughtBy}” has an account that is archived.`]);
    }
  });

  // The judge knows everybody and every list, and works out by itself who comes in and whom a name can mean.
  it('for any staff and any lists: a class goes to the one person it can mean, or to nobody', () => {
    let seed = 777;
    const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
    const pick = (from) => from[Math.floor(rnd() * from.length)];
    const some = (from, to, make) => Array.from({ length: from + Math.floor(rnd() * (to - from + 1)) }, (_, i) => make(i));
    const FIRST = ['Sara', 'Ali', 'Khan', 'Omar', 'Maria Garcia', 'Al']; // some are others' last names
    const LAST = ['Khan', 'Ali', 'Haddad', 'Al Haddad', 'Garcia Lopez', 'Lopez', 'Khan', ''];
    const MAIL = ['a@x.test', 'b@x.test', 'c@x.test', 'd@x.test'];
    const TITLES = ['Ms.', 'Ms', 'Mrs.', 'Miss', 'Mr.', 'Mr', 'Dr.', 'Br.', 'Sr.', 'Ustadh', 'Ustadha', 'Sheikh', 'Mme', 'M.', 'Prof.', 'Imam', 'Sister'];
    const low = (text) => text.toLowerCase().replace(/\s+/g, ' ').trim();
    const whole = (who) => low(`${who.first} ${who.last}`);
    const without = (text, at) => text.slice(0, at) + text.slice(at + 1);
    /** One letter more, less or other, or two turned round: tried out, one by one. */
    const nearly = (a, b) => [...a, ...b].some((_, at) => without(a, at) === b || without(b, at) === a || (a.length === b.length && at < a.length && without(a, at) === without(b, at)) || (at + 1 < a.length && a.slice(0, at) + a[at + 1] + a[at] + a.slice(at + 2) === b));
    const seen = { made: 0, refused: 0, notTeaching: 0, state: 0 };
    for (let i = 0; i < 10000; i += 1) {
      const people = some(0, 3, (n) => { const state = rnd(); return { id: `u${n}`, first: pick(FIRST), last: pick(LAST), email: MAIL[n], teaches: rnd() < 0.8, archived: state < 0.12, waiting: state > 0.88 }; });
      const usable = (who) => !who.archived && !who.waiting;
      const held = new Map(people.map((p) => [p.email, usable(p) ? { userId: p.id } : { otherRole: true }]));
      const elsewhere = rnd() < 0.3;
      if (elsewhere) held.set('d@x.test', {}); // another school's
      const rows = some(0, 4, () => ({ first: pick(FIRST), last: pick(LAST), email: pick([...MAIL, ...MAIL, '', 'nope']), role: pick(['Teacher', 'Teacher', 'Teacher', 'Principal', 'Bookkeeper']) }));
      const known = [...people, ...rows];
      const mention = () => {
        const who = known.length && rnd() < 0.9 ? pick(known) : { first: pick(FIRST), last: pick(LAST), email: pick(MAIL) };
        const [t, short] = [pick(TITLES), who.last.split(' ').pop()];
        return pick([who.email, `mailto:${who.email}`, `${who.first} ${who.last}`, `${who.first} ${who.last}`.toUpperCase(), `${who.last}, ${who.first}`, `${t} ${who.last}`, `${t} ${who.last}`, `${t} ${who.first}`, `${t} ${short}`, `${t} ${who.first} ${who.last}`, who.last, who.first, `${who.first[0]}. ${who.last}`]);
      };
      const taught = some(1, 3, mention).map((text) => text.replace(/^, |, $|^mailto:$/g, '').trim() || 'Nobody Here').map((text) => (TITLES.includes(text) ? 'Nobody Here' : text));
      const p = plan([
        ...(rows.length ? [sheet('staff', ['First Name|Last Name|Email|Role', ...rows.map((r) => `${r.first}|${r.last}|${r.email}|${r.role}`)].join('\n'))] : []),
        sheet('classes', ['Subject|Grade|Teacher', ...taught.map((t, n) => `Math ${n}x|4|${t}`)].join('\n')),
        sheet('students', ['Student Name|Grade|Homeroom Teacher', ...taught.map((t, n) => `Kid${'abc'[n]} Test|4|${t}`)].join('\n')),
      ], { people, holders: held });

      // Everybody there is. One email and one name are one person; the same first name will do when the list has no last one.
      const isThem = (one, row) => row.email && one.email === row.email && one.names.some((n) => whole(n) === whole(row) || (n.first === row.first && (!row.last || n.last === row.last)));
      const everyone = people.map((who) => ({ names: [who], email: who.email, id: who.id, fate: who.archived ? 'archived' : who.waiting ? 'waiting' : who.teaches ? 'fine' : 'idle' }));
      const comesIn = [];
      rows.forEach((row, n) => {
        const mine = everyone.find((one) => isThem(one, row));
        const account = people.find((q) => q.email === row.email);
        const taken = account || (elsewhere && row.email === 'd@x.test') || everyone.some((one) => one.row && one.fate === 'fine' && one.email === row.email);
        const comes = row.email.includes('@') && !taken && Boolean(row.last) && row.role !== 'Bookkeeper';
        if (comes) comesIn.push(n + 2);
        if (mine) { mine.names.push(row); if (comes) Object.assign(mine, { fate: 'fine', row: n + 2 }); } else everyone.push({ names: [row], email: row.email, fate: comes ? 'fine' : 'out', row: n + 2 });
      });
      const about = { people, rows, elsewhere, taught };
      const agree = (what, got, want) => { if (JSON.stringify(got) !== JSON.stringify(want)) expect({ about, what, got }).toEqual({ about, what, got: want }); };
      agree('the rows that come in', p.staff.create.map((r) => r.row), comesIn);
      const twice = comesIn.filter((row) => people.some((q) => whole(q) === whole(rows[row - 2]) || nearly(whole(q), whole(rows[row - 2]))));
      agree('a second account for one name', p.problems.filter((x) => x.code === 'POSSIBLE_DUPLICATE_STAFF').map((x) => x.row), twice);

      /** Whom the text can mean, and whether it says enough. */
      const meant = (text) => {
        const t = low(text).replace(/^mailto:/, '');
        if (t.includes('@')) return [everyone.filter((one) => one.email === t), true];
        const title = TITLES.map((x) => `${x.toLowerCase()} `).find((x) => t.startsWith(x));
        const rest = title ? t.slice(title.length) : t;
        if (rest.includes(', ')) { const [last, first] = rest.split(', '); return [everyone.filter((one) => one.names.some((n) => low(n.first) === first && low(n.last) === last)), true]; }
        if (title) return [everyone.filter((one) => one.names.some((n) => ` ${whole(n)} `.includes(` ${rest} `))), true];
        const could = everyone.filter((one) => one.names.some((n) => whole(n) === rest || low(n.last) === rest));
        return [could, could.some((one) => one.names.some((n) => whole(n) === rest && n.first && n.last))];
      };
      const who = (teacher) => teacher.id ?? `row ${teacher.planned.row}`;
      taught.forEach((text, n) => {
        const [could, enough] = meant(text);
        const [one] = could;
        const want = could.length !== 1 || !enough || ['out', 'archived', 'waiting'].includes(one.fate) ? 'NOT_FOUND' : one.fate === 'idle' ? 'NOT_TEACHING' : one.id ?? `row ${one.row}`;
        const cls = p.classes.create.find((c) => c.row === n + 2);
        const kid = p.students.create.find((r) => r.row === n + 2);
        const said = (field) => p.problems.filter((x) => x.row === n + 2 && x.field === field).map((x) => [x.code, x.rowComesIn]);
        const none = (code, comesIn) => (want === 'NOT_FOUND' ? [[code, comesIn]] : want === 'NOT_TEACHING' ? [['TEACHER_DOES_NOT_TEACH', comesIn]] : want);
        agree(`the class of "${text}"`, cls ? who(cls.teacher) : said('teacher'), none('TEACHER_NOT_FOUND', false));
        agree(`the homeroom of "${text}"`, kid.homeroom ? who(kid.homeroom) : said('homeroomTeacher'), none('HOMEROOM_NOT_FOUND', true));
        if (could.length === 1 && enough && ['archived', 'waiting'].includes(one.fate)) {
          agree(`why nobody for "${text}"`, p.problems.find((x) => x.row === n + 2 && x.field === 'teacher').message.includes(one.fate), true);
          seen.state += 1;
        }
        seen[want === 'NOT_FOUND' ? 'refused' : want === 'NOT_TEACHING' ? 'notTeaching' : 'made'] += 1;
      });
      agree('the list of who gets what', p.classPlan.map((c) => [c.row, c.teacher.email]), p.classes.create.map((c) => [c.row, (c.teacher.planned ?? c.teacher).email]));
    }
    for (const [what, n] of Object.entries(seen)) expect({ what, often: n > 300 }).toEqual({ what, often: true });
  }, 60_000);

  it('someone here as a parent, or waiting, or archived, is said and left out', () => {
    const p = plan([sheet('staff', 'Name|Email|Role\nHana Test|h@example.test|Teacher')], { holders: new Map([['h@example.test', { otherRole: true }]]) });
    expect(codes(p)).toEqual([[2, 'ALREADY_AS_OTHER_ROLE', 'email', false]]);
    expect(p.counts.staff).toEqual({ create: 0, already: 0, problems: 1 });
  });

  it('a job title with no role beside it is read for the role, and kept', () => {
    const titled = sheet('staff', 'Name|Email|Job Title\nYusuf Test|y@example.test|Principal\nSara Test|s@example.test|Grade 4 Teacher\nDina Test|d@example.test|Bookkeeper\nOmar Test|o@example.test|');
    for (const mapping of [{ 0: 'fullName', 1: 'email', 2: 'title' }, { 0: 'fullName', 1: 'email', 2: 'role' }]) {
      const p = plan([{ ...titled, mapping }]);
      expect(p.staff.create.map((x) => [x.first, x.role, x.title])).toEqual([['Yusuf', 'ADMIN', 'Principal'], ['Sara', 'TEACHER', mapping[2] === 'title' ? 'Grade 4 Teacher' : null], ['Omar', 'TEACHER', null]]);
      expect(p.admins.map((x) => x.name)).toEqual(['Yusuf Test']);
      expect(p.problems.map((x) => [x.row, x.code, x.field, x.value, x.rowComesIn])).toEqual([[4, 'ROLE_NOT_READ', mapping[2], 'Bookkeeper', false]]);
    }
  });

  it('an unread role is settled by the admin, never by us', () => {
    const settled = { ...list, valueMaps: { role: { 'Office Secretary': 'ADMIN' } } };
    expect(plan([settled], { holders, people }).staff.create.map((s) => [s.email, s.role])).toContainEqual(['dina@example.test', 'ADMIN']);
  });

  it('staffEmails is every address to ask about, once', () => {
    expect(staffEmails([list, sheet('students', 'Student Name|Grade\nA B|4')])).toEqual(expect.arrayContaining(['amina@example.test', 'owner@example.test']));
    expect(staffEmails([list])).toHaveLength(8);
  });
});

describe('classes', () => {
  const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }];
  it('need a subject, a grade and a teacher who is here or in the same drop', () => {
    const staff = sheet('staff', 'Name|Email|Role\nYusuf Khalil|y@example.test|Principal\nBad Row|nope|Teacher');
    const p = plan([sheet('classes', `Subject|Grade|Section|Teacher
Math|4||Ms. Haddad
Math|4|B|Khalil, Yusuf
Science|5A||y@example.test
|4||Ms. Haddad
Art|||Ms. Haddad
Art|4||
Art|4||Bad Row
Art|9||Ms. Haddad
math|Gr. 4||Amina Haddad`), staff], { people });
    expect(p.classes.create.map((c) => [c.subject, c.grade, c.section, c.teacher.id ?? c.teacher.planned.email])).toEqual([['Math', '4', null, 'a'], ['Math B', '4', 'B', 'y@example.test'], ['Science A', '5', 'A', 'y@example.test']]);
    expect(codes(p).slice(0, 7)).toEqual([[5, 'MISSING_SUBJECT', 'subject', false], [6, 'MISSING_GRADE', 'grade', false], [7, 'MISSING_TEACHER', 'teacher', false], [8, 'TEACHER_NOT_FOUND', 'teacher', false], [9, 'GRADE_OUTSIDE_RANGE', 'grade', false], [10, 'DUPLICATE_IN_FILE', 'subject', false], [3, 'BAD_EMAIL', 'email', false]]);
    // A principal who takes a class teaches.
    expect(p.staff.create.map((s) => s.teaches)).toEqual([true]);
  });

  it('already here: the same subject, grade and teacher in the current term', () => {
    const p = plan([sheet('classes', 'Subject|Grade|Teacher\nMATH |4|Ms. Haddad\nArt|4|Ms. Haddad')], { people, classes: [{ class_id: 'c1', subject: 'Math', grade: '4', teacher_id: 'a' }, { class_id: 'c2', subject: 'Art', grade: '4', teacher_id: 'z' }] });
    expect([p.counts.classes, codes(p)]).toEqual([{ create: 0, already: 1, problems: 1 }, [[3, 'CLASS_EXISTS_OTHER_TEACHER', 'teacher', false]]]);
  });

  it('an account without a last name is not somebody with that first name and a last one', () => {
    const staff = sheet('staff', 'Name|Email|Role\nAmina Haddad|a@example.test|Teacher');
    const p = plan([sheet('classes', 'Subject|Grade|Teacher\nMath|4|Amina Haddad'), staff], { people: [{ ...people[0], last: '' }], holders: new Map([['a@example.test', { userId: 'a' }]]) });
    expect([p.classes.create, codes(p).map((c) => c[1])]).toEqual([[], ['TEACHER_NOT_FOUND', 'EMAIL_HELD_BY_OTHER']]);
  });

  it('a class the school has already is not made again, whoever teaches it and however it is written', () => {
    const [omar, noor] = [{ id: 'o', first: 'Omar', last: 'Khan', email: 'o@example.test', teaches: true }, { id: 'n', first: 'Noor', last: 'Test', email: 'n@example.test', teaches: true }];
    const have = (subject, grade = '4', teacher_id = 'o') => ({ class_id: subject, subject, grade, teacher_id });
    const read = (row, classes) => { const p = plan([sheet('classes', `Subject|Grade|Section|Teacher\n${row}`)], { people: [omar, noor], classes }); return [p.classes.create.length, p.counts.classes.already, codes(p)]; };
    for (const [row, was] of [['Math|4||Omar Khan', 'MATH'], ['Math|4|A|Omar Khan', 'Math A'], ['Math|4A||Omar Khan', '4A Math'], ['Math|4|A|Omar Khan', 'Math 4A'], ['Math|4||Omar Khan', 'Grade 4 Math'], ['Math|4|A|Omar Khan', 'Math (Section A)'], ['Math|4|Blue|Omar Khan', 'Math Blue']]) expect([row, was, read(row, [have(was)])]).toEqual([row, was, [0, 1, []]]);
    expect(read('Language|JK-A||Omar Khan', [have('JKA Language', 'JK')])).toEqual([0, 1, []]);
    expect(read('Math|4|A|Noor Test', [have('Math 4A')])).toEqual([0, 0, [[2, 'CLASS_EXISTS_OTHER_TEACHER', 'teacher', false]]]);
    expect(read('Math|4|A|Noor Test', [have('Math 4A'), have('Math A', '4', 'n')])).toEqual([0, 1, []]);
    // Another section, subject or grade is another class.
    for (const [row, was, grade] of [['Math|4|B|Omar Khan', 'Math A', '4'], ['Math|4||Omar Khan', 'Math A', '4'], ['Math|4|A|Omar Khan', 'Math', '4'], ['Maths Club|4||Omar Khan', 'Math', '4'], ['Math|5||Omar Khan', 'Math', '4']]) expect([row, was, read(row, [have(was, grade)])]).toEqual([row, was, [1, 0, []]]);
  });

  it('says who gets which class', () => {
    const p = plan([sheet('staff', 'Name|Email|Role\nYusuf Khalil|y@example.test|Teacher'), sheet('classes', 'Subject|Grade|Section|Teacher\nMath|4|A|Ms. Haddad\nArt|JK||Yusuf Khalil')], { people });
    expect(p.classPlan).toEqual([
      { sheetId: expect.any(String), row: 2, name: 'Math A', grade: '4', section: 'A', teacher: { name: 'Amina Haddad', email: 'a@example.test' } },
      { sheetId: expect.any(String), row: 3, name: 'Art', grade: 'JK', section: null, teacher: { name: 'Yusuf Khalil', email: 'y@example.test' } },
    ]);
  });
});

describe('which classes the new students join', () => {
  const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }];
  const classes = [
    { class_id: 'c1', subject: 'Math 4A', grade: '4', teacher_id: 'z' }, { class_id: 'c2', subject: 'Math B', grade: '4', teacher_id: 'z' }, { class_id: 'c3', subject: 'Visual Arts', grade: '4', teacher_id: 'z' }, { class_id: 'c4', subject: 'Math', grade: '5', teacher_id: 'z' },
  ];
  const kids = sheet('students', 'Student Name|Grade\nAmina Test|4A\nYusuf Test|4B\nSara Test|4\nZayd Test|5A\nHana Test|6');
  const joined = (p) => Object.fromEntries(p.enrol.existing.map((e) => [e.classId, e.newStudents.map((i) => p.students.create[i].values.name.split(' ')[0])]));

  it('those of their grade in the current term, and of their own section where classes have one', () => {
    const p = plan([kids], { classes });
    // Sara's list doesn't say which Math is hers.
    expect(joined(p)).toEqual({ c1: ['Amina'], c2: ['Yusuf'], c3: ['Amina', 'Yusuf', 'Sara'], c4: ['Zayd'] });
    expect(p.enrolSummary).toBe('New students join up to 2 classes each in Term 1; 1 of 5 has none to join yet. 1 student has no section in your list, so they were not put in sectioned classes.');
  });

  it('a class made in the same drop takes them the same way, and those who are here already', () => {
    const here = [{ student_id: 's1', name: 'Here Listed', grade: '4' }, { student_id: 's2', name: 'Here Unlisted', grade: '4' }];
    const more = sheet('students', 'Student Name|Grade\nHere Listed|4A\nAmina Test|4A\nYusuf Test|4B');
    const p = plan([more, sheet('classes', 'Subject|Grade|Teacher\nMath|4A|Ms. Haddad\nMath|4B|Ms. Haddad\nArt|4|Ms. Haddad')], { students: here, people });
    expect(p.classes.create.map((c) => [c.subject, c.newStudents.map((i) => p.students.create[i].values.name.split(' ')[0]), c.studentIds])).toEqual([
      ['Math A', ['Amina'], ['s1']], ['Math B', ['Yusuf'], []], ['Art', ['Amina', 'Yusuf'], ['s1', 's2']],
    ]);
    expect(p.enrolSummary).toBe('New students join 2 classes each in Term 1. 1 student who is here already has no section in your lists, so they were not put in the new sectioned classes. The new class “Math A” will also take 1 Grade 4 student who is here already. The new class “Art” will also take 2 Grade 4 students who are here already.');
    // Said as well when nobody is new, and in one sentence for many classes. Not an archived student, who joins nothing.
    const only = (subjects, students) => plan([sheet('classes', ['Subject|Grade|Teacher', ...subjects.map((x) => `${x}|4|Ms. Haddad`)].join('\n'))], { students, people });
    expect(only(['Art'], here).enrolSummary).toBe('The new class “Art” will also take 2 Grade 4 students who are here already.');
    expect(only(['Art', 'Math', 'Gym', 'Music'], here).enrolSummary).toBe('4 of the new classes will also take students who are here already, 2 students in all.');
    const gone = only(['Art'], [here[0], { ...here[1], archived: true }]);
    expect([gone.classes.create[0].studentIds, gone.enrolSummary]).toEqual([['s1'], 'The new class “Art” will also take 1 Grade 4 student who is here already.']);
  });

  it("a class's section is read wherever its name says it, and nothing else is", () => {
    const named = (...subjects) => subjects.map((subject, i) => ({ class_id: `c${i}`, subject, grade: '4', teacher_id: 'z' }));
    const all = named('4A Math', 'Gr. 4-B Math', 'Quran (4A)', 'Math Blue', 'French Grade 4 B', 'Phys Ed', 'Islamic Studies', 'Room 14A Art');
    const inThem = (grade) => plan([sheet('students', `Student Name|Grade\nAmina Test|${grade}`)], { classes: all }).enrol.existing.map((e) => Number(e.classId.slice(1)));
    expect(inThem('4A')).toEqual([0, 2, 3, 5, 6, 7]);
    expect(inThem('4B')).toEqual([1, 3, 4, 5, 6, 7]);
    expect(inThem('Grade 4 Blue')).toEqual([3, 5, 6, 7]);
    expect(inThem('4')).toEqual([3, 5, 6, 7]); // none that has a section; "Blue" is only known as one when a list says it
  });

  describe('a section in a column of its own', () => {
    const classes = ['Math 4A', 'Math 4B', 'Gym'].map((subject) => ({ class_id: subject, subject, grade: '4', teacher_id: 'z' }));
    const read = (grade, section, more = {}) => {
      const p = plan([sheet('students', `Student Name|Grade|Section\nAmina Test|${grade}|${section}\nOther Test|1|A`)], { classes, ...more });
      return [p.enrol.existing.filter((e) => e.newStudents.includes(0)).map((e) => e.classId), codes(p).map((c) => [c[1], c[2], c[3]]), p.students.create[0].values];
    };
    const [A, B, NONE] = [['Math 4A', 'Gym'], ['Math 4B', 'Gym'], ['Gym']];

    it('puts a child where "4A" in the grade would, however it is written, and is not kept on the student', () => {
      for (const [grade, section] of [['4A', ''], ['Gr. 4', 'A'], ['4', 'a'], ['Grade 4', 'Sec. A'], ['4', '(A)'], ['4', 'Section A'], ['4', '4A'], ['4', '4-A'], ['4', 'Gr. 4A'], ['4A', 'A'], ['4A', 'n/a'], ['4A', '-']]) expect([grade, section, ...read(grade, section)]).toEqual([grade, section, A, [], { name: 'Amina Test', grade: '4' }]);
      expect(read('Gr. 4', 'B').slice(0, 2)).toEqual([B, []]);
    });

    it('wins over the one in the grade, and that is said', () => {
      expect(read('4A', 'B').slice(0, 2)).toEqual([B, [['SECTION_CONFLICT', 'section', true]]]);
      expect(plan([sheet('students', 'Student Name|Grade|Section\nAmina Test|4A|B')]).problems[0]).toMatchObject({ value: '4A, B', message: "The grade and the section column don't say the same section. The section column was used." });
    });

    it('that cannot be read is said, and the child joins only classes without one', () => {
      for (const section of ['Blue Whales', 'A/B', '5A', 'A & B', 'Morning']) expect([section, ...read('Gr. 4', section).slice(0, 2)]).toEqual([section, NONE, [['SECTION_NOT_READ', 'section', true]]]);
      expect(read('4A', 'Blue Whales').slice(0, 2)).toEqual([A, [['SECTION_NOT_READ', 'section', true]]]); // the grade still says it
      const said = (grade) => plan([sheet('students', `Student Name|Grade|Section\nAmina Test|${grade}|Blue Whales`)]).problems[0].message;
      expect([said('4'), said('4A')]).toEqual(["We couldn't read “Blue Whales” as a section, so this student joins only classes without one.", "We couldn't read “Blue Whales” as a section, so the one in the grade was used."]);
      expect(read('Gr. 4', '').slice(0, 2)).toEqual([NONE, []]);
    });

    it('of up to four letters or digits, and Boys and Girls', () => {
      const named = ['Quran Blue', 'Quran Red', 'Quran Boys', 'Quran Girls', 'Quran 1'].map((subject) => ({ class_id: subject, subject, grade: '4', teacher_id: 'z' }));
      const all = sheet('students', 'Student Name|Grade|Section\nA Test|4|blue\nB Test|4|Red\nC Test|4|Boys\nD Test|4|GIRLS\nE Test|4|1');
      expect(plan([all], { classes: named }).enrol.existing).toEqual(named.map((c, i) => ({ classId: c.class_id, newStudents: [i] })));
    });

    it('and a grade whose classes all have one: who has none joins none, and the summary says how many', () => {
      const p = plan([sheet('students', 'Student Name|Grade|Section\nAmina Test|4|A\nYusuf Test|4|\nSara Test|4|Morning\nZayd Test|5|')], { classes: classes.slice(0, 2) });
      expect([p.enrol.existing, p.enrolSummary]).toEqual([[{ classId: 'Math 4A', newStudents: [0] }], 'New students join up to 1 class each in Term 1; 3 of 4 have none to join yet. 2 students have no section in your list, so they were not put in sectioned classes.']);
    });

    it('decides for students who are here as well: classes brought in later do not take everybody twice', () => {
      const here = [{ student_id: 's1', name: 'Amina Test', grade: '4' }, { student_id: 's2', name: 'Yusuf Test', grade: '4' }];
      const lists = [sheet('classes', 'Subject|Grade|Section|Teacher\nMath|4|A|Ms. Haddad\nMath|4|B|Ms. Haddad\nGym|4||Ms. Haddad')];
      const taken = (p) => p.classes.create.map((c) => c.studentIds);
      const alone = plan(lists, { students: here, people });
      expect([taken(alone), alone.enrolSummary]).toEqual([[[], [], ['s1', 's2']], '2 students who are here already have no section in your lists, so they were not put in the new sectioned classes. The new class “Gym” will also take 2 Grade 4 students who are here already.']);
      expect(taken(plan([...lists, sheet('students', 'Student Name|Grade|Section\nAmina Test|4|A\nYusuf Test|4|B')], { students: here, people }))).toEqual([['s1'], ['s2'], ['s1', 's2']]);
    });
  });

  it.each([['JK', 'JK'], ['SK', 'SK'], ['4', '4'], ['8', 'Grade 8']])('sections of %s, however a class writes them', (grade, written) => {
    const code = written.replace('Grade ', '');
    const subjects = [`${code}-A Language`, `${code} A Language`, `Language ${code}A`, `Arabic ${code}-A`, `Arabic (${code} A)`, `${code}A Art`, `Language ${code} A`, `${code} - A Music`];
    const classes = [...subjects, ...subjects.map((x) => x.replace(/A(?=\)|$| Language$| Art$| Music$)/, 'B')), `${code} Language`, grade.length > 1 ? 'Arabic K' : 'Gym'].map((subject, i) => ({ class_id: `c${i}`, subject, grade, teacher_id: 'z' }));
    const inThem = (section) => plan([sheet('students', `Student Name|Grade\nAmina Test|${written}${section}`)], { classes }).enrol.existing.map((e) => Number(e.classId.slice(1)));
    expect(inThem(grade.length > 1 ? '-A' : 'A')).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 16, 17]);
    expect(inThem('B')).toEqual([8, 9, 10, 11, 12, 13, 14, 15, 16, 17]);
  });

  it('says so when there is nothing to join, and nothing when nobody is new', () => {
    expect(plan([kids]).enrolSummary).toBe('There are no classes for the new students to join yet.');
    expect(plan([kids], { classes, term: null }).enrolSummary).toBe('There are no classes for the new students to join yet.');
    expect(plan([sheet('students', 'Student Name|Grade\n|')]).enrolSummary).toBe(null);
  });
});

describe('what holds everything up', () => {
  it('a required column nobody chose, once for each, with no row', () => {
    const half = sheet('staff', 'Name|Email\nAmina Test|a@example.test');
    half.mapping = { 0: 'fullName' };
    const kids = sheet('students', 'Student Name|Notes\nAmina Test|x');
    kids.mapping = {};
    const p = plan([half, kids]);
    expect(p.ready).toBe(false);
    expect(p.problems.map((x) => [x.sheetId, x.row, x.code, x.field, x.rowComesIn])).toEqual([[half.sheetId, null, 'NO_MAPPING_FOR_REQUIRED', 'email', false], [kids.sheetId, null, 'NO_MAPPING_FOR_REQUIRED', 'name', false], [kids.sheetId, null, 'NO_MAPPING_FOR_REQUIRED', 'grade', false]]);
    expect(p.leftOut).toBe(0);
  });

  it('no current term, only when there are classes', () => {
    const classes = sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Haddad');
    const kids = sheet('students', 'Student Name|Grade\nAmina Test|4');
    expect(plan([kids], { term: null }).ready).toBe(true);
    const p = plan([kids, classes], { term: null });
    expect(p.ready).toBe(false);
    expect(p.problems[0]).toMatchObject({ sheetId: classes.sheetId, row: null, field: null, code: 'NO_ACTIVE_TERM' });
    // The same when the class would have been fine: its teacher is there.
    const found = plan([kids, classes], { term: null, people: [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }] });
    expect([found.ready, codes(found), found.counts.classes.create, found.enrolSummary]).toEqual([false, [[null, 'NO_ACTIVE_TERM', null, false]], 1, 'There are no classes for the new students to join yet.']);
  });

  it('skipped and unknown sheets count for nothing', () => {
    const p = plan([{ ...sheet('students', 'Student Name|Grade\nAmina Test|4'), kind: 'skip' }, { ...sheet('students', 'Student Name|Grade\nAmina Test|4'), kind: 'unknown' }]);
    expect(p).toMatchObject({ ready: true, problems: [], leftOut: 0 });
    expect(p.counts.students).toEqual({ create: 0, already: 0, problems: 0 });
  });
});

it('a problem says whom its row is about, when the row does', () => {
  const p = plan([sheet('students', 'Student Name|Grade\n"Test, Amina|\nTest, Yusuf|\n|4'.replace('"', '')), sheet('staff', 'Name|Email|Role\nMs. Sara Khan||Teacher\n|a@example.test|Teacher'), sheet('classes', 'Subject|Grade|Teacher\nMath||Ms. X\n|4|Ms. X')]);
  expect(p.problems.map((x) => [x.code, x.name ?? null])).toEqual(expect.arrayContaining([['MISSING_GRADE', 'Amina Test'], ['MISSING_GRADE', 'Yusuf Test'], ['MISSING_NAME', null], ['MISSING_EMAIL', 'Sara Khan'], ['MISSING_GRADE', 'Math'], ['MISSING_SUBJECT', null]]));
  for (const x of p.problems) expect('name' in x).toBe(Boolean(x.name));
});

describe('what an admin has to see before anything is made', () => {
  it('every new student and staff member, by name', () => {
    const p = plan([sheet('students', 'Student Name|Grade\n"Test, Amina|4A\nYusuf Test|SK\nNo Grade|'.replace('"', '')), sheet('staff', 'Name|Email|Role\nMs. Sara Khan|S@example.test|Teacher\nBad Row||Teacher')]);
    expect(p.newStudents.map(({ sheetId, ...x }) => x)).toEqual([{ row: 2, name: 'Amina Test', grade: '4' }, { row: 3, name: 'Yusuf Test', grade: 'SK' }]);
    expect(p.newStaff.map(({ sheetId, ...x }) => x)).toEqual([{ row: 2, name: 'Sara Khan', email: 's@example.test' }]);
    for (const x of [...p.newStudents, ...p.newStaff]) expect(typeof x.sheetId).toBe('string');
  });

  it("next year's list: a name that is here in another grade is said, and the row comes in", () => {
    const here = (grade, more = {}) => ({ student_id: `s${grade}`, name: 'Amina Test', grade, date_of_birth: null, oen: null, ...more });
    const said = (row, students) => plan([sheet('students', `Student Name|Grade|DOB\n${row}`)], { students }).problems.map((x) => [x.code, x.rowComesIn, x.message]);
    const note = (where) => [['SAME_NAME_OTHER_GRADE', true, `A student with this name is already here in ${where}. If this is the same child, change their grade there instead.`]];
    expect(said('"Test, Amina|5|'.replace('"', ''), [here('4')])).toEqual(note('Grade 4'));
    expect(said('AMINA  Test|1|', [here('SK')])).toEqual(note('SK'));
    expect(said('Amina Test|6|', [here('4'), here('5')])).toEqual(note('Grade 4 and Grade 5'));
    // Nothing where the child is found, where the name is only alike, or where the other one has left.
    expect([said('Amina Test|4|', [here('4'), here('5')]), said('Amina B. Test|5|', [here('4')]), said('Amina Test|5|', [here('4', { archived: true })])]).toEqual([[], [], []]);
    // With the same birth date it is said once, by the stronger note.
    expect(said('Amina Test|5|2016-01-01', [here('4', { date_of_birth: '2016-01-01' })]).map((x) => x[0])).toEqual(['POSSIBLE_DUPLICATE']);
  });

  it('a staff name one letter from that of an account', () => {
    const people = [{ id: 'a', first: 'Sara', last: 'Hadley', email: 'sara@example.test', teaches: true }];
    const said = (name) => plan([sheet('staff', `Name|Email|Role\n${name}|new@example.test|Teacher`)], { people }).problems.map((x) => [x.code, x.rowComesIn, x.message.includes('nearly the same name')]);
    for (const name of ['Sarah Hadley', 'Sar Hadley', 'Zara Hadley', 'Sara Hadely', 'Ms. Sara Hadlay', 'Hadley, Sarah']) expect([name, said(name)]).toEqual([name, [['POSSIBLE_DUPLICATE_STAFF', true, true]]]);
    expect(said('Sara Hadley')).toEqual([['POSSIBLE_DUPLICATE_STAFF', true, false]]);
    for (const name of ['Sarahh Hadley', 'Saar Hadely', 'Hana Hadley', 'Sara Khan']) expect([name, said(name)]).toEqual([name, []]);
    people.push({ id: 'b', first: 'Sarah', last: 'Hadley', email: 'sarah@example.test', teaches: true }); // the very name comes before one that is near
    expect(said('Sarah Hadley')).toEqual([['POSSIBLE_DUPLICATE_STAFF', true, false]]);
  });

  it('a school on trial makes only so many accounts a day', () => {
    const three = sheet('staff', `Name|Email|Role\n${[1, 2, 3].map((n) => `Test Person${n}|p${n}@example.test|Teacher`).join('\n')}`);
    const look = (staffRoom) => { const p = plan([three], { staffRoom }); return [p.ready, p.problems.map((x) => [x.code, x.row, x.value, x.rowComesIn, x.message])]; };
    expect([look(null), look(undefined), look(3)]).toEqual([[true, []], [true, []], [true, []]]);
    expect(look(2)).toEqual([false, [['STAFF_LIMIT', null, '2', false, 'Your school can add 2 more staff today, and these lists have 3 new ones. Bring in 2 now, and the others tomorrow.']]]);
    expect(look(0)).toEqual([false, [['STAFF_LIMIT', null, '0', false, "Your school can't add more staff today. Leave the staff list out for now, and bring it in tomorrow."]]]);
  });

  it('a list whose letters may be wrong', () => {
    const p = plan([{ ...sheet('students', 'Student Name|Grade\nAmina Test|4'), textUnsure: true }]);
    expect([p.ready, p.counts.students.create, p.problems.map((x) => [x.code, x.row, x.field, x.rowComesIn])]).toEqual([true, 1, [['ENCODING_UNSURE', null, null, true]]]);
  });
});

describe('how many places in classes one import may fill', () => {
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test', teaches: true }];
  const kids = (n) => sheet('students', ['Student Name|Grade', ...many(n, (i) => `Test Person${i}|4`)].join('\n'));
  const lessons = (n) => sheet('classes', ['Subject|Grade|Teacher', ...many(n, (i) => `Thing ${i} here|4|Ms. Haddad`)].join('\n'));
  const there = (n) => many(n, (i) => ({ class_id: `c${i}`, subject: `Old ${i} here`, grade: '4', teacher_id: 'a' }));
  const here = (n) => many(n, (i) => ({ student_id: `s${i}`, name: `Other Kid${i}`, grade: '4', oen: null, date_of_birth: null }));
  const look = (sheets, more) => { const p = plan(sheets, { people, ...more }); return [p.ready, p.problems.map((x) => [x.code, sheets.findIndex((s) => s.sheetId === x.sheetId), x.row, x.field, x.value, x.rowComesIn])]; };
  const over = (value, at = 0) => [false, [['TOO_MANY_PLACES', at, null, null, value, false]]];

  it('100,000 and no more, of new students in classes that are here', () => {
    expect(look([kids(2000)], { classes: there(50) })).toEqual([true, []]);
    expect(look([kids(2000)], { classes: there(51) })).toEqual(over('102000'));
  });
  it('and of new and old students in new classes: what is here already and stays as it is counts for nothing', () => {
    // (1,000 new + 1,000 here) x 40 new classes + 1,000 new x 20 that are here.
    expect(look([kids(1000), lessons(40)], { classes: there(20), students: here(1000) })).toEqual([true, []]);
    expect(look([kids(1000), lessons(40)], { classes: there(20), students: here(1001) })).toEqual(over('100040', 1));
    expect(look([kids(1001), lessons(40)], { classes: there(20), students: here(1000) })).toEqual(over('100060', 1));
    expect(look([lessons(100)], { students: here(1000), classes: there(500) })).toEqual([true, []]);
    expect(look([lessons(100)], { students: here(1001), classes: there(500) })).toEqual(over('100100'));
  });
  it('says so in words, and sections or no current term put it right', () => {
    const p = plan([kids(2000), lessons(120)], { people });
    expect(p.problems[0].message).toBe('These lists would put students into classes 240,000 times. Bring them in as smaller lists, or give classes their sections.');
    const inSections = [sheet('students', ['Student Name|Grade|Section', ...many(2000, (i) => `Test Person${i}|4|${'ABCD'[i % 4]}`)].join('\n')), sheet('classes', ['Subject|Grade|Section|Teacher', ...many(120, (i) => `Thing ${i} here|4|${'ABCD'[i % 4]}|Ms. Haddad`)].join('\n'))];
    expect(look(inSections)).toEqual([true, []]);
    expect(look([kids(2000), lessons(120)], { term: null })[1].map((x) => x[0])).toEqual(['NO_ACTIVE_TERM']);
  });
});

describe('the longest lists a drop may hold are planned in under a second', () => {
  const HERE = 5000;
  const many = (n, make) => Array.from({ length: n }, (_, i) => make(i));
  const kids = (row) => sheet('students', ['Student Name|Grade|DOB|OEN|Homeroom Teacher|Section', ...many(2000, row)].join('\n'));
  const people = many(1000, (i) => ({ id: `u${i}`, first: `Teacher${i}`, last: 'Khan', email: `t${i}@example.test`, teaches: true }));
  const others = [sheet('staff', ['Name|Email|Role', ...many(300, (i) => `Teacher${i}x Khan|n${i}@example.test|Teacher`)].join('\n')), sheet('classes', ['Subject|Grade|Teacher|Section', ...many(500, (i) => `Math ${i}|4|Ms. Khan ${i}|S${i % 90}`)].join('\n'))];
  const here = (make) => many(HERE, (i) => ({ student_id: `x${i}`, grade: '4', oen: null, date_of_birth: null, ...make(i) }));
  const WORDS = ['ali', 'bin', 'omar', 'sara', 'test', 'khan', 'musa', 'noor', 'adam', 'zayd', 'hana'];
  const mix = (i) => WORDS.filter((_, bit) => (i * 7919 + 13) & (1 << bit)).join(' ') || 'ali bin';
  /** The quickest of three: how long the work takes, not how busy the computer is. */
  const quickest = (work) => Math.min(...many(3, () => { const from = performance.now(); work(); return performance.now() - from; }));

  it.each([
    ['one name, an OEN each', (i) => `Same Name|4|2016-01-01|${1000 + i}|Ms. Khan ${i}|S${i % 90}`, () => []],
    ['one name that thousands have here', (i) => `Same Name|4||${1000 + i}||`, () => here((i) => ({ name: 'Same Name', oen: String(900000 + i), date_of_birth: '2016-01-01' }))],
    ['one name and nothing else, here and in the list', () => 'Same Name|4||||', () => here(() => ({ name: 'Same Name' }))],
    ['names made of the same few words, on one birth date', (i) => `${mix(i)}|4|2016-01-01|||`, () => here((i) => ({ name: mix(i * 3), date_of_birth: '2016-01-01' }))],
    ['two words that all of them share, and one OEN', (i) => `Same Name X${i}|4||1001||`, () => here((i) => ({ name: `Same Name Y${i}`, oen: '1001' }))],
  ])('%s', (_what, row, students) => {
    const [list, school] = [kids(row), students()];
    expect(quickest(() => plan([list, ...others], { students: school, people }))).toBeLessThan(1000);
  });

  // Each once took seconds, 2,000 characters at a time.
  it.each([
    ['students', 'studentEmail', `a@${'.'.repeat(1990)}@`], ['students', 'section', `A${'.'.repeat(1990)}@`], ['students', 'homeroomTeacher', `${'al '.repeat(660)}x y`], ['students', 'motherName', `${'al '.repeat(660)}x y`],
    ['staff', 'fullName', `${'ع '.repeat(990)}x`], ['staff', 'fullName', `${'1 '.repeat(990)}x`], ['staff', 'email', `a@${'.'.repeat(1990)}@`], ['classes', 'teacher', `${'al '.repeat(660)}x y`],
  ])('a long text on every row: %s, %s %#', (kind, field, text) => {
    const base = { students: { name: (i) => `Test Person${i}`, grade: () => '4' }, staff: { fullName: (i) => `Test Person${i}`, email: (i) => `t${i}@example.test` }, classes: { subject: (i) => `Math ${i}`, grade: () => '4', teacher: () => 'Ms. Khan' } }[kind];
    const cells = { ...base, [field]: (i) => `${i}${text}` };
    const names = Object.keys(cells);
    const rows = [names, ...many({ students: 2000, staff: 300, classes: 500 }[kind], (i) => names.map((n) => cells[n](i)))];
    const one = { sheetId: 's', kind, headerRow: 1, nameOrder: 'first_last', valueMaps: {}, mapping: Object.fromEntries(names.map((n, i) => [i, n])), columns: [], rows };
    expect(quickest(() => planImport({ sheets: [one], students: [], people, classes: [], holders: new Map(), term: null }))).toBeLessThan(1000);
  });

  it('an email too long to be one is none, however it is cut', () => {
    for (const email of [`a@${'b'.repeat(400)}.test`, `a@b.${'c'.repeat(400)}`]) expect(plan([sheet('staff', `Name|Email|Role\nSara Test|${email}|Teacher`)]).problems.map((x) => x.code)).toEqual(['BAD_EMAIL']);
  });
});

it('rows with nothing in a chosen column are counted and said once for the sheet, and hold nothing up', () => {
  const kids = sheet('students', 'Student Name|Grade|Bus\nAmina Test|4|7\n||12\n||\n||see office\nYusuf Test|5|');
  const p = plan([kids]);
  expect(p.problems).toEqual([{ sheetId: kids.sheetId, row: null, field: null, code: 'ROWS_WITHOUT_MAPPED_DATA', message: '2 rows have nothing in the columns you chose, so they were not brought in.', value: '2', rowComesIn: false }]);
  expect([p.ready, p.counts.students]).toEqual([true, { create: 2, already: 0, problems: 0 }]);
  expect(plan([sheet('students', 'Student Name|Grade|Bus\nAmina Test|4|7\n||12')]).problems[0].message).toBe('1 row has nothing in the columns you chose, so it was not brought in.');
});

it('what matters comes first, what only looks odd last, and all of it is counted', () => {
  const p = plan([sheet('students', ['Student Name|Grade|OEN|Mother Phone', 'Amina Test|4|S-1|', 'Yusuf Test|4|S-2|55', 'Omar Ali|4|S-3|', 'Ali Omar|4|S-4|', 'Sara Test|Owls|S-5|'].join('\n'))]);
  expect(codes(p).map((c) => [c[0], c[1]])).toEqual([[6, 'GRADE_NOT_READ'], [4, 'POSSIBLE_DUPLICATE'], [5, 'POSSIBLE_DUPLICATE'], [3, 'BAD_PHONE'], [2, 'OEN_UNUSUAL'], [3, 'OEN_UNUSUAL'], [4, 'OEN_UNUSUAL'], [5, 'OEN_UNUSUAL']]);
  expect(p.problemCounts).toEqual({ GRADE_NOT_READ: 1, POSSIBLE_DUPLICATE: 2, BAD_PHONE: 1, OEN_UNUSUAL: 4 });
});

it('blocking problems come first, then rows left out, then values left out; every code has a sentence', () => {
  const kids = sheet('students', 'Student Name|Grade|Mother Phone\nAmina Test|4|x1\nYusuf Test||');
  const p = plan([kids, sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. X')], { term: null });
  expect(p.problems.map((x) => x.code)).toEqual(['NO_ACTIVE_TERM', 'MISSING_GRADE', 'TEACHER_NOT_FOUND', 'BAD_PHONE']);
  for (const say of Object.values(SENTENCES)) for (const value of ['Gr. 9', '']) expect(say('email', value)).toMatch(/^[^—]+\.$/);
});

it('1,000 students are planned at once', () => {
  const text = ['Student Name|Grade|Mother Email', ...Array.from({ length: 1000 }, (_, i) => `Test Person${i}|${1 + (i % 8)}|p${i}@example.test`)].join('\n');
  const here = Array.from({ length: 1000 }, (_, i) => ({ student_id: String(i), name: `Other Person${i}`, grade: String(1 + (i % 8)) }));
  const kids = sheet('students', text);
  const started = Date.now();
  expect(plan([kids], { students: here }).counts.students.create).toBe(1000);
  expect(Date.now() - started).toBeLessThan(500);
});

it('text cut short is never cut inside a character', () => {
  const emoji = '😀'.repeat(150); // two units each
  const p = plan([sheet('students', `Student Name|Grade|Mother Name|Mother Email\nx${emoji}|4|y${emoji}|z${emoji}`), sheet('classes', `Subject|Grade|Teacher\nx${emoji}|4|y${emoji}`)], { people: [] });
  expect(JSON.stringify(p)).not.toMatch(/\\ud[89a-f]/i); // how JSON writes half of one
  expect(p.students.create[0].values.name.length).toBeLessThanOrEqual(200);
});

it('a thousand rows that share a birth date, an OEN, a last name and a teacher are planned at once', () => {
  const kids = (row) => sheet('students', ['Student Name|Grade|DOB|OEN|Homeroom Teacher', ...Array.from({ length: 1000 }, (_, i) => row(i))].join('\n'));
  const people = Array.from({ length: 300 }, (_, i) => ({ id: `u${i}`, first: `Teacher${i}`, last: 'Khan', email: `t${i}@example.test`, teaches: true }));
  const students = Array.from({ length: 1000 }, (_, i) => ({ student_id: `s${i}`, name: `Kid${i} Test`, grade: '4', oen: '1', date_of_birth: '2016-01-01' }));
  for (const drop of [kids((i) => `Child${i} Test|4|2016-01-01|1|Teacher${i % 300} Khan`), kids((i) => `Same Name|4|2016-01-01|${1000 + i}|Ms. Khan`), kids((i) => `${Array.from({ length: 40 }, (_, w) => `w${w}x${i}`).join(' ')}|4|2016-01-01|1|Ms. Khan`)]) {
    const started = Date.now();
    expect(plan([drop], { people, students }).counts.students.create).toBe(1000);
    expect(Date.now() - started).toBeLessThan(2500);
  }
});
