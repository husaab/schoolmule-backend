// What a checked list would do, row by row, without a database: the plan that
// both Check and Bring them in are made from. Made-up people only.
const { dateReader } = require('../../../../services/listImport/dates');
const { staffIndex } = require('../../../../services/listImport/people');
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

describe('staffIndex', () => {
  const people = [
    { id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test' }, { id: 'b', first: 'Yusuf', last: 'Khalil', email: 'b@example.test' },
    { id: 'c', first: 'Sara', last: 'Khalil', email: 'c@example.test' }, { id: 'd', first: 'José Luis', last: 'Test-Sample', email: 'd@example.test' },
  ];
  const find = (raw) => staffIndex(people).find(raw)?.id ?? null;
  it.each([
    ['Amina Haddad', 'a'], ['Haddad, Amina', 'a'], ['ms. amina haddad', 'a'], ['Ms. Haddad', 'a'], ['Haddad', 'a'], ['A. Haddad', 'a'], ['A@Example.test', 'a'], ['Mme Haddad', 'a'],
    ['Amina Layla Haddad', 'a'], ['Jose Luis Test Sample', 'd'], ['Amina', 'a'], ['Y. Khalil', 'b'],
    ['Khalil', null], ['Mr. Khalil', null], ['Nobody Here', null], ['', null], ['x@example.test', null], ['TBD', null], ['Amina Khalil', null],
  ])('%s', (raw, id) => expect(find(raw)).toBe(id));
  it('also by a name the list itself used for them', () => {
    const index = staffIndex(people);
    index.alias('Mina Haddad-Test', people[0]);
    expect(index.find('Mina Haddad-Test').id).toBe('a');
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
Quiet, Sara|5|n/a|none|-|n/a||TBD||`)], { people: [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test' }] });
    expect(p.students.create.map((s) => s.values)).toEqual([
      { name: 'Amina Test', grade: '4', dateOfBirth: '2016-05-01', motherName: 'Rania Test', motherPhone: '416-555-0100', motherEmail: 'rania@example.test', studentEmail: 'amina@example.test', address: '12 Test St, Mapleton' },
      { name: 'Yusuf Sample', grade: 'JK', motherName: 'Huda Sample' },
      { name: 'Sara Quiet', grade: '5' },
    ]);
    expect(p.students.create.map((s) => [s.row, s.section, s.homeroom?.id ?? null])).toEqual([[2, 'A', 'a'], [3, null, null], [4, null, null]]);
    expect(codes(p)).toEqual([[3, 'BAD_DATE', 'dateOfBirth', true], [3, 'BAD_PHONE', 'motherPhone', true], [3, 'BAD_EMAIL', 'motherEmail', true], [3, 'BAD_EMAIL', 'studentEmail', true], [3, 'HOMEROOM_NOT_FOUND', 'homeroomTeacher', true]]);
    expect(p.counts).toEqual({ students: { create: 3, already: 0, problems: 0 }, staff: { create: 0, already: 0, problems: 0 }, classes: { create: 0, already: 0, problems: 0 } });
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
    expect(codes(p)).toEqual([[3, 'DUPLICATE_IN_FILE', 'name', false], [2, 'DUPLICATE_IN_FILE', 'name', false]]);
    const turned = plan(list('Omar Ali|4||||', 'Ali Omar|4||||'));
    expect([count(turned), codes(turned)]).toEqual([[2, 0, 0], [[3, 'POSSIBLE_DUPLICATE', 'name', true]]]);
    expect(turned.problems[0].message).toBe('Your lists have the same words in another order, in the same grade. Both come in as students.');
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
      for (const name of ['Child/Test', 'Child; Test', 'Child Test /']) expect(read(`${name}|4||||`)).toEqual(UNSURE);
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
      for (const name of ['Sara Twin', 'Child B. Test']) expect(said(`${name}|4|111 111 111|2016-01-01||`, one())).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { [name]: null }, LEFT_OFF]);
      expect(said('Sara Twin|4|s 1001|||', one({ oen: 'S-1001' }))).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Sara Twin': null }, LEFT_OFF]);
      const sara = (more) => [...one(), { student_id: '2', name: 'Sara Twin', grade: '4', ...more }];
      expect(said('Sara Twin|4|111111111|||', sara({}))).toEqual([[0, 1, 0], [], {}, undefined]);
      expect(said('Sara Twin|4|111111111|||', sara({ oen: '333333333' })).slice(0, 2)).toEqual(UNSURE.slice(0, 2)); // hers says otherwise
      // On somebody who was archived, and on two at once.
      expect(said('Sara Twin|4|111111111|||', one({ archived: true }))).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Sara Twin': null }, 'This OEN is already on an archived student, so it was left off this one. Check both.']);
      expect(said('Child Test|4|111111111|||', one({ archived: true })).slice(0, 3)).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], { 'Child Test': null }]);
      const shared = [...one(), { student_id: '2', name: 'Other Test', grade: '4', oen: '111-111-111' }];
      expect(said('Third Test|4|111111111|||', shared)).toEqual([[1, 0, 0], [[2, 'OEN_SHARED', 'oen', true]], { 'Third Test': null }, 'This OEN is already on more than one student, so it was left off this one. Check them all.']);
      expect(said('Other Test|4|111111111|||', shared).slice(0, 2)).toEqual([[0, 1, 0], []]);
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
      const born = plan(list('Sara Test|4|999999999|2016-01-01||', 'Sara Test|4|999999999|2016-09-09||'));
      expect([count(born), born.students.create.map((r) => r.values.oen), codes(born).map((c) => c[1])]).toEqual([[2, 0, 0], [undefined, undefined], ['OEN_SHARED', 'OEN_SHARED']]);
      // The same child twice keeps it, whatever the grade says.
      const same = plan(list('Sara Test|4|999999999|||', 'Sara Test|5|999 999 999|||'));
      expect([oens(same), codes(same)]).toEqual([{ 'Sara Test': '999999999' }, [[3, 'DUPLICATE_IN_FILE', 'name', false]]]);
    });

    it('an OEN that does not look like one is kept as written, and said', () => {
      const p = plan(list('Sara Test|4|S-1001|||', 'Amina Test|4|123 456 789|||', 'Omar Test|4|12345|||', 'Hana Test|4|000000000|||'));
      expect(oens(p)).toEqual({ 'Sara Test': 'S-1001', 'Amina Test': '123 456 789', 'Omar Test': '12345', 'Hana Test': '000000000' });
      expect(codes(p)).toEqual([[2, 'OEN_UNUSUAL', 'oen', true], [4, 'OEN_UNUSUAL', 'oen', true], [5, 'OEN_UNUSUAL', 'oen', true]]);
      expect(p.problems[0].message).toBe("This doesn't look like an OEN. It was kept as written.");
      // Signs alone are compared as they stand: two with "??" don't both get it.
      expect(oens(plan(list('Sara Test|4|??|||', 'Omar Test|4|??|||', 'Hana Test|4|?!|||')))).toEqual({ 'Sara Test': null, 'Omar Test': null, 'Hana Test': '?!' });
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

    // An outside judge. It reads names, OENs and birth dates by itself and knows nothing of how the plan was made.
    it('for any school and any list: nobody is written on, no OEN goes to two, and no row is lost without a word', () => {
      let seed = 20261229;
      const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const pick = (from) => from[Math.floor(rnd() * from.length)];
      const some = (from, to, make) => Array.from({ length: from + Math.floor(rnd() * (to - from + 1)) }, (_, i) => make(i));
      const NAMES = [['Omar', 'Ali'], ['Ali', 'Omar'], ['Omar', 'Ali', 'Test'], ['Sara', 'Ali'], ['Amina', 'Test'], ['Test', 'Amina']];
      const OENS = [null, null, '1001', '1002', 'S1001', 'ab12c', '123456789', '987654321', '1234567890'];
      const DAYS = [null, null, '2016-01-01', '2016-02-02'];
      const writeName = (words) => {
        const [first, last] = [words.slice(0, -1).join(' '), words[words.length - 1]];
        return pick([words.join(' '), words.join(' '), words.join('  ').toUpperCase(), `${last}, ${first}`, `${last}، ${first}`, `${last}，${first}`, `${first}/${last}`, `${first}; ${last}`]);
      };
      const writeOen = (oen) => oen && pick([oen, oen.toUpperCase(), `0${oen}`, oen.split('').join('-').slice(0, 19), `${oen.slice(0, 2)} ${oen.slice(2)}`, `${oen.slice(0, 3)}.${oen.slice(3)}`]);

      const nameOf = (text, lastFirst) => {
        const parts = text.toLowerCase().split(/[,،，]/);
        const words = (parts.length === 2 ? `${parts[1]} ${parts[0]}` : text.toLowerCase()).split(/[\s/;]+/).filter(Boolean);
        return (parts.length === 1 && lastFirst ? [...words.slice(1), words[0]] : words).join(' ');
      };
      const keyOf = (oen) => (oen ? oen.toLowerCase().replace(/[\s.-]/g, '').replace(/^0+/, '') : null);
      const differ = (a, b) => Boolean(a && b && a !== b);
      const certain = (row, student, lastFirst) => !/[;/]/.test(row.name + student.name) && !student.archived && nameOf(row.name, lastFirst) === nameOf(student.name)
        && !differ(keyOf(row.oen), keyOf(student.oen)) && !differ(row.born, student.date_of_birth) && (row.grade === student.grade || (row.oen && keyOf(row.oen) === keyOf(student.oen)));

      const seen = { quiet: 0, unsure: 0, created: 0, oenLeftOff: 0 };
      for (let i = 0; i < 12000; i += 1) {
        const lastFirst = rnd() < 0.25;
        const students = some(0, 3, (n) => ({ student_id: `s${n}`, name: writeName(pick(NAMES)), grade: pick(['4', '4', '4', '5']), oen: writeOen(pick(OENS)), date_of_birth: pick(DAYS), archived: rnd() < 0.15 }));
        const rows = some(1, 5, () => ({ name: writeName(pick(NAMES)), grade: pick(['4', '4', '4', '5']), oen: writeOen(pick(OENS)), born: pick(DAYS) }));
        const before = JSON.stringify(students);
        const look = (these) => plan([{ ...list(...these.map((r) => `${r.name}|${r.grade}|${r.oen || ''}|${r.born || ''}||`))[0], nameOrder: lastFirst ? 'last_first' : 'first_last' }], { students });
        const p = look(rows);
        const about = { students, rows, lastFirst, p: { create: p.students.create.map((r) => [r.row, r.values]), already: p.students.already, problems: codes(p) } };

        // (i) nobody who is here is written on.
        expect(JSON.stringify(students)).toBe(before);
        // (ii) no OEN is given to somebody while another has it.
        const held = students.map((s) => keyOf(s.oen)).filter(Boolean);
        const given = p.students.create.map((r) => keyOf(r.values.oen)).filter(Boolean);
        expect({ about, twice: given.filter((k, at) => held.includes(k) || given.indexOf(k) !== at) }).toEqual({ about, twice: [] });
        // (iii) every row is a new student, certainly one who is here, or said.
        const created = new Set(p.students.create.map((r) => r.row));
        const told = new Set(p.problems.map((x) => x.row));
        const quiet = p.students.already.filter((r) => !told.has(r.row) || p.problems.filter((x) => x.row === r.row).every((x) => x.code === 'OEN_SHARED'));
        rows.forEach((row, at) => {
          const sure = quiet.find((r) => r.row === at + 2);
          const fine = created.has(at + 2) || (sure ? certain(row, students.find((s) => s.student_id === sure.studentId) || { name: '' }, lastFirst) : told.has(at + 2));
          expect({ about, row, fine }).toEqual({ about, row, fine: true });
        });
        expect({ about, twice: new Set(quiet.map((r) => r.studentId)).size }).toEqual({ about, twice: quiet.length }); // one row at most stands for a student in silence
        expect(count(p).reduce((a, b) => a + b, 0)).toBe(rows.length);
        // Turned upside down it finds the same students.
        const who = (q) => q.students.already.map((r) => r.studentId).filter(Boolean).sort();
        expect({ about, who: who(look([...rows].reverse())) }).toEqual({ about, who: who(p) });

        seen.quiet += quiet.length; seen.created += created.size;
        seen.unsure += p.problems.filter((x) => x.code === 'ALREADY_HERE_UNSURE').length;
        seen.oenLeftOff += p.problems.filter((x) => /^OEN_(?:SHARED|OF_ANOTHER)$/.test(x.code)).length;
      }
      for (const [what, n] of Object.entries(seen)) expect({ what, often: n > 1000 }).toEqual({ what, often: true });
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
Amina Again|amina@example.test|Teacher|`);

  it('each row, by the rules an invitation follows', () => {
    const p = plan([list], { holders });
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

  it('names everyone who would become an administrator', () => {
    expect(plan([list], { holders }).admins).toEqual([{ sheetId: list.sheetId, row: 3, name: 'Yusuf Test', email: 'yusuf@example.test' }]);
  });

  it('an email that is another person\'s account: the row is left out, and no class goes to that person', () => {
    const people = [{ id: 'u1', first: 'Omar', last: 'Khan', email: 'khan@example.test' }];
    const held = new Map([['khan@example.test', { userId: 'u1', name: 'Omar Khan' }]]);
    const read = (name, taughtBy = name) => {
      const p = plan([sheet('staff', `Name|Email|Role\n${name}|khan@example.test|Teacher`), sheet('classes', `Subject|Grade|Teacher\nMath|4|${taughtBy}`)], { holders: held, people });
      return [p.counts.staff.already, p.problems.map((x) => [x.code, x.rowComesIn]), p.classes.create.map((c) => c.teacher.id)];
    };
    for (const taughtBy of ['Sara Khan', 'Ms. Khan', 'Khan, Sara', 'S. Khan']) expect([taughtBy, read('Sara Khan', taughtBy)]).toEqual([taughtBy, [0, [['EMAIL_HELD_BY_OTHER', false], ['TEACHER_NOT_FOUND', false]], []]]);
    expect(read('Sara Khan', 'Omar Khan')).toEqual([0, [['EMAIL_HELD_BY_OTHER', false]], ['u1']]);
    // The same person under a name written a little differently.
    for (const name of ['Omar Khan', 'Mr. Omar Khan', 'Khan, Omar', 'Khan Omar', 'O. Khan', 'Omar A. Khan', 'Omer Khan', 'Omar Haddad']) expect([name, read(name)]).toEqual([name, [1, [], ['u1']]]);
  });

  it('two people with one email in the lists: the second is left out, and no class goes to the first for it', () => {
    const p = plan([sheet('staff', 'Name|Email|Role\nOmar Khan|khan@example.test|Teacher\nSara Khan|khan@example.test|Teacher\nOmar Khan|khan@example.test|Teacher'), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Khan\nArt|4|Omar Khan')]);
    expect(p.problems.map((x) => [x.row, x.code])).toEqual([[3, 'EMAIL_HELD_BY_OTHER'], [4, 'DUPLICATE_IN_FILE'], [2, 'TEACHER_NOT_FOUND']]);
    expect(p.classes.create.map((c) => c.subject)).toEqual(['Art']);
    // Nor when somebody is left out for another reason: this Ms. Khan has no email.
    const bare = plan([sheet('staff', 'Name|Email|Role\nSara Khan||Teacher'), sheet('classes', 'Subject|Grade|Teacher\nMath|4|Ms. Khan')], { people: [{ id: 'u1', first: 'Omar', last: 'Khan', email: 'o@example.test' }] });
    expect(bare.classes.create).toEqual([]);
  });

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
    expect(plan([settled], { holders }).staff.create.map((s) => [s.email, s.role])).toContainEqual(['dina@example.test', 'ADMIN']);
  });

  it('staffEmails is every address to ask about, once', () => {
    expect(staffEmails([list, sheet('students', 'Student Name|Grade\nA B|4')])).toEqual(expect.arrayContaining(['amina@example.test', 'owner@example.test']));
    expect(staffEmails([list])).toHaveLength(8);
  });
});

describe('classes', () => {
  const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test' }];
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
    expect(p.counts.classes).toEqual({ create: 1, already: 1, problems: 0 });
  });

  it('a staff row for someone who is here already still names them for the classes', () => {
    const staff = sheet('staff', 'Name|Email|Role\nMina H. Test|a@example.test|Teacher');
    const p = plan([sheet('classes', 'Subject|Grade|Teacher\nMath|4|Mina H. Test'), staff], { people, holders: new Map([['a@example.test', { userId: 'a' }]]) });
    expect(p.classes.create.map((c) => c.teacher.id)).toEqual(['a']);
  });
});

describe('which classes the new students join', () => {
  const people = [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test' }];
  const classes = [
    { class_id: 'c1', subject: 'Math 4A', grade: '4', teacher_id: 'z' }, { class_id: 'c2', subject: 'Math B', grade: '4', teacher_id: 'z' }, { class_id: 'c3', subject: 'Visual Arts', grade: '4', teacher_id: 'z' }, { class_id: 'c4', subject: 'Math', grade: '5', teacher_id: 'z' },
  ];
  const kids = sheet('students', 'Student Name|Grade\nAmina Test|4A\nYusuf Test|4B\nSara Test|4\nZayd Test|5A\nHana Test|6');
  const joined = (p) => Object.fromEntries(p.enrol.existing.map((e) => [e.classId, e.newStudents.map((i) => p.students.create[i].values.name.split(' ')[0])]));

  it('those of their grade in the current term, and of their own section where classes have one', () => {
    const p = plan([kids], { classes });
    expect(joined(p)).toEqual({ c1: ['Amina', 'Sara'], c2: ['Yusuf', 'Sara'], c3: ['Amina', 'Yusuf', 'Sara'], c4: ['Zayd'] });
    expect(p.enrolSummary).toBe('New students join up to 3 classes each in Term 1; 1 of 5 has none to join yet.');
  });

  it('a class made in the same drop takes them the same way, and those who are here already', () => {
    const here = [{ student_id: 's1', name: 'Here Listed', grade: '4' }, { student_id: 's2', name: 'Here Unlisted', grade: '4' }];
    const more = sheet('students', 'Student Name|Grade\nHere Listed|4A\nAmina Test|4A\nYusuf Test|4B');
    const p = plan([more, sheet('classes', 'Subject|Grade|Teacher\nMath|4A|Ms. Haddad\nMath|4B|Ms. Haddad\nArt|4|Ms. Haddad')], { students: here, people });
    expect(p.classes.create.map((c) => [c.subject, c.newStudents.map((i) => p.students.create[i].values.name.split(' ')[0]), c.studentIds])).toEqual([
      ['Math A', ['Amina'], ['s1']], ['Math B', ['Yusuf'], []], ['Art', ['Amina', 'Yusuf'], ['s1', 's2']],
    ]);
    expect(p.enrolSummary).toBe('New students join 2 classes each in Term 1.');
  });

  it("a class's section is read wherever its name says it, and nothing else is", () => {
    const named = (...subjects) => subjects.map((subject, i) => ({ class_id: `c${i}`, subject, grade: '4', teacher_id: 'z' }));
    const all = named('4A Math', 'Gr. 4-B Math', 'Quran (4A)', 'Math Blue', 'French Grade 4 B', 'Phys Ed', 'Islamic Studies', 'Room 14A Art');
    const inThem = (grade) => plan([sheet('students', `Student Name|Grade\nAmina Test|${grade}`)], { classes: all }).enrol.existing.map((e) => Number(e.classId.slice(1)));
    expect(inThem('4A')).toEqual([0, 2, 3, 5, 6, 7]);
    expect(inThem('4B')).toEqual([1, 3, 4, 5, 6, 7]);
    expect(inThem('Grade 4 Blue')).toEqual([3, 5, 6, 7]);
    expect(inThem('4')).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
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
    const found = plan([kids, classes], { term: null, people: [{ id: 'a', first: 'Amina', last: 'Haddad', email: 'a@example.test' }] });
    expect([found.ready, codes(found), found.counts.classes.create, found.enrolSummary]).toEqual([false, [[null, 'NO_ACTIVE_TERM', null, false]], 1, 'There are no classes for the new students to join yet.']);
  });

  it('skipped and unknown sheets count for nothing', () => {
    const p = plan([{ ...sheet('students', 'Student Name|Grade\nAmina Test|4'), kind: 'skip' }, { ...sheet('students', 'Student Name|Grade\nAmina Test|4'), kind: 'unknown' }]);
    expect(p).toMatchObject({ ready: true, problems: [], leftOut: 0 });
    expect(p.counts.students).toEqual({ create: 0, already: 0, problems: 0 });
  });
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
