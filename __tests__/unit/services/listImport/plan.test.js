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
const plan = (sheets, more = {}) => planImport({ sheets, students: [], people: [], classes: [], holders: new Map(), blockedEmails: new Map(), term: TERM, now: new Date('2026-12-29T12:00:00Z'), ...more });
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

  it('the same child twice in the lists comes in once; two children who share a name both do', () => {
    const p = plan([sheet('students', 'Student Name|Grade|DOB|OEN\nAmina Test|4|2016-05-01|\nAmina Test|4||\nOmar Test|4|2016-05-01|\nOmar Test|4|2016-09-09|\nZayd Test|4||111 111 118\nZayd Test|4||222222226\nTest, Zayd H.|4||111-111-118'), sheet('students', 'Student Name|Grade\nAmina Test|Grade 4')]);
    expect(p.students.create.map((s) => s.values.name)).toEqual(['Amina Test', 'Omar Test', 'Omar Test', 'Zayd Test', 'Zayd Test', 'Zayd H. Test']);
    expect(codes(p)).toEqual([[3, 'DUPLICATE_IN_FILE', 'name', false], [2, 'DUPLICATE_IN_FILE', 'name', false], [8, 'POSSIBLE_DUPLICATE', 'oen', true]]);
  });

  it('two new children with one OEN both come in, and so do two with the same words in another order: it is said', () => {
    const p = plan([sheet('students', 'Student Name|Grade|OEN\nSara Test|4|111111111\nAmina Test|2|111 111 111\nOmar Ali|4|\nAli Omar|4|')]);
    expect(p.students.create.map((r) => r.values.name)).toEqual(['Sara Test', 'Amina Test', 'Omar Ali', 'Ali Omar']);
    expect(codes(p)).toEqual([[3, 'POSSIBLE_DUPLICATE', 'oen', true], [5, 'POSSIBLE_DUPLICATE', 'name', true]]);
    expect(p.problems.map((x) => x.message)).toEqual(['Another student in your lists has this OEN. Both come in, so check whose it is.', 'Your lists have the same words in another order, in the same grade. Both come in as students.']);
    // One on her own row at the school, and a sister with the OEN she would get.
    const here = [{ student_id: '1', name: 'Sara Test', grade: '4', oen: null }];
    expect(codes(plan([sheet('students', 'Student Name|Grade|OEN\nSara Test|4|111111111\nAmina Test|2|111111111')], { students: here }))).toEqual([[3, 'POSSIBLE_DUPLICATE', 'oen', true]]);
  });

  // One rule: blanks are filled only when the name agrees in the order written and neither the OEN nor the birth
  // date says otherwise. Everything weaker is left alone and, where it looks odd, said.
  describe('is it the same child?', () => {
    const one = (more = {}) => [{ student_id: '1', name: 'Child Test', grade: '4', oen: '111111111', date_of_birth: '2016-01-01', ...more }];
    const list = (...lines) => [sheet('students', ['Student Name|Grade|OEN|DOB|Mother Email|Medical Notes', ...lines].join('\n'))];
    const orders = (...lines) => [lines, [...lines].reverse()];
    const count = (p) => [p.counts.students.create, p.counts.students.already, p.counts.students.problems];

    it('the same name with nothing against it: here, and filled in', () => {
      for (const [row, more] of [['Child Test|4|||m@example.test|', {}], ['Child Test|4|111-111-111|2016-01-01|m@example.test|', {}], ['Test, Child|4|||m@example.test|', {}], ['CHILD  Tést|4|n/a|soon|m@example.test|', { oen: null, date_of_birth: null }], ['Child Test|5|111111111||m@example.test|', {}]]) {
        const p = plan(list(row), { students: one(more) });
        expect([count(p), p.students.already[0].studentId, p.fills[0].fields.includes('motherEmail')]).toEqual([[0, 1, 0], '1', true]);
      }
    });

    it('another OEN or birth date: a new student, said out loud, and nothing filled in', () => {
      for (const row of ['Child Test|4|222222222|2016-09-09|other@example.test|Peanuts', 'Child Test|4||2016-09-09|other@example.test|Peanuts', 'Child Test|4|222222222|2016-01-01|other@example.test|Peanuts']) {
        const p = plan(list(row), { students: one() });
        expect([count(p), codes(p), p.fills]).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true]], []]);
      }
    });

    it('the same words in another order is another child: Omar with epilepsy is not Ali', () => {
      const ali = one({ name: 'Ali Omar', oen: null, date_of_birth: null });
      for (const name of ['Ali, Omar', 'Omar Ali', 'OMAR ali']) {
        const p = plan(list(`${name}|4|||m@example.test|Epilepsy`), { students: ali });
        expect([count(p), codes(p), p.fills]).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true]], []]);
        expect(p.problems[0].message).toContain('another order');
        expect(p.students.create[0].values).toMatchObject({ medicalNotes: 'Epilepsy', name: expect.stringMatching(/^omar ali$/i) });
      }
      // The other way round too: a name kept at the school as "Ali, Omar" is Omar.
      const kept = one({ name: 'Ali, Omar', oen: null, date_of_birth: null });
      expect(plan(list('Ali Omar|4||||Epilepsy'), { students: kept }).fills).toEqual([]);
      expect(plan(list('Omar Ali|4||||Epilepsy'), { students: kept }).fills).toEqual([{ sheetId: expect.any(String), row: 2, name: 'Ali, Omar', rowName: 'Omar Ali', fields: ['medicalNotes'] }]);
    });

    const LEFT_OFF = 'This OEN is already on another student, so it was left off this one. Check both.';
    it('the same birth date with another name is a twin', () => {
      const twin = plan(list('Sara Twin|4||2016-01-01|m@example.test|Epilepsy'), { students: one({ name: 'Amina Twin' }) });
      expect([count(twin), codes(twin), twin.fills]).toEqual([[1, 0, 0], [], []]);
    });

    it("another student's OEN with another name: the child comes in without it, and nothing lands on the student who has it", () => {
      for (const name of ['Sara Twin', 'Amina B. Twin', 'Zayd Sample']) {
        const p = plan(list(`${name}|4|111 111 111|2016-01-01|m@example.test|Epilepsy`), { students: one({ name: 'Amina Twin' }) });
        expect([count(p), codes(p), p.fills]).toEqual([[1, 0, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], []]);
        expect(p.problems[0]).toMatchObject({ message: LEFT_OFF, value: '111 111 111' });
        expect(p.students.create[0].values).toEqual({ name, grade: '4', dateOfBirth: '2016-01-01', motherEmail: 'm@example.test', medicalNotes: 'Epilepsy' });
      }
      // Two of them: each comes in, and neither has it.
      const both = plan(list('Sara Twin|4|111111111|||', 'Hana Twin|4|111111111|||'), { students: one({ name: 'Amina Twin' }) });
      expect([count(both), both.students.create.map((r) => r.values.oen)]).toEqual([[2, 0, 0], [undefined, undefined]]);
    });

    it("a child who is here, with somebody else's OEN on her row, is found by her own name", () => {
      const sara = (more) => ({ student_id: '2', name: 'Sara Twin', grade: '4', oen: null, date_of_birth: null, ...more });
      const read = (more) => { const p = plan(list('Sara Twin|4|111111111|2016-01-01|m@example.test|Epilepsy'), { students: [...one({ name: 'Amina Twin' }), sara(more)] }); return [count(p), codes(p), p.fills.map((f) => [f.name, f.fields])]; };
      const said = [2, 'OEN_OF_ANOTHER', 'oen', true];
      expect(read({})).toEqual([[0, 1, 0], [said], [['Sara Twin', ['dateOfBirth', 'medicalNotes', 'motherEmail']]]]); // but not the OEN
      expect(read({ oen: '333333333' })).toEqual([[0, 1, 0], [said], []]); // hers says otherwise: nothing is certain
      expect(read({ date_of_birth: '2016-09-09' })).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true], said], []]);
    });

    it('of two rows for her, the certain one fills her in, not the one with the right birth date and the wrong OEN', () => {
      const here = [...one({ name: 'Amina Twin' }), { student_id: '2', name: 'Sara Twin', grade: '4', oen: '333333333', date_of_birth: '2016-01-01' }];
      for (const lines of orders('Sara Twin|4|111111111|2016-01-01|wrong@example.test|', 'Sara Twin|4|||right@example.test|')) {
        expect(plan(list(...lines), { students: here }).students.already.map((r) => [r.studentId, r.fill])).toEqual([['2', { motherEmail: 'right@example.test' }]]);
      }
    });

    it('the same OEN with the same words, or with another birth date, is the same child: nothing is changed, and it is said', () => {
      for (const [row, message] of [['Twin Amina|4|111111111||m@example.test|Epilepsy', 'This OEN is on a student whose name has the same words in another order. Nothing was changed.'], ['Amina Twin|4|111111111|2016-09-09|m@example.test|Epilepsy', 'This OEN is on a student with another birth date. Nothing was changed.']]) {
        const p = plan(list(row), { students: one({ name: 'Amina Twin' }) });
        expect([count(p), codes(p), p.fills, p.students.already[0].studentId]).toEqual([[0, 1, 0], [[2, 'OEN_OF_ANOTHER', 'oen', true]], [], null]);
        expect(p.problems[0].message).toBe(message);
      }
    });

    it('one name and OEN on two rows is one child, even with two birth dates', () => {
      for (const lines of orders('Amina Twin|4|111111111|2016-01-01||', 'Amina Twin|4|111111111|2016-09-09||')) {
        const p = plan(list(...lines), { students: one({ name: 'Amina Twin', date_of_birth: null }) });
        expect([count(p), codes(p)]).toEqual([[0, 1, 1], [[3, 'DUPLICATE_IN_FILE', 'name', false]]]);
      }
    });

    it("Amina's row and her twin's with Amina's OEN, whichever comes first: Amina's fills in Amina, Sara comes in as herself", () => {
      for (const lines of orders('Amina Twin|4|111111111|2016-01-01|m@example.test|Peanuts', 'Sara Twin|4|111111111|2016-01-01|m@example.test|Epilepsy')) {
        const p = plan(list(...lines), { students: one({ name: 'Amina Twin' }) });
        expect(p.students.already.map((r) => [r.studentId, r.fill.medicalNotes])).toEqual([['1', 'Peanuts']]);
        expect(p.students.create.map((r) => [r.values.name, r.values.oen, r.values.medicalNotes])).toEqual([['Sara Twin', undefined, 'Epilepsy']]);
        expect(p.problems.map((x) => [x.code, lines[x.row - 2].split('|')[0]])).toEqual([['OEN_OF_ANOTHER', 'Sara Twin']]);
      }
    });

    it('several rows of one name: the one the OEN or birth date points to is theirs, in any order', () => {
      for (const lines of orders('Child Test|4|||first@example.test|', 'Child Test|4||2016-01-01|right@example.test|', 'Child Test|4||2016-09-09|third@example.test|')) {
        const p = plan(list(...lines), { students: one() });
        expect(p.students.already.map((r) => [r.studentId, r.fill.motherEmail])).toEqual([['1', 'right@example.test']]);
        expect(p.problems.map((x) => x.code).sort()).toEqual(['DUPLICATE_IN_FILE', 'POSSIBLE_DUPLICATE']);
        expect(p.students.create.map((r) => r.values.motherEmail)).toEqual(['third@example.test']);
      }
    });

    it('two different children in the file and one here we know nothing of: neither fills them in, in any order', () => {
      const [a, b, none] = ['Child Test|4||2016-01-01|a@example.test|', 'Child Test|4||2016-09-09|b@example.test|', 'Child Test|4|||c@example.test|'];
      for (const lines of [[a, b], [b, a], [none, a, b], [none, b, a], [a, none, b], [a, b, none]]) {
        const p = plan(list(...lines), { students: one({ oen: null, date_of_birth: null }) });
        expect([p.counts.students.create, p.counts.students.already, p.fills]).toEqual([1, 1, []]);
        expect(p.problems.filter((x) => x.code === 'POSSIBLE_DUPLICATE')).toHaveLength(1);
      }
    });

    it('two here with one name: the OEN or birth date picks one, or nobody is filled in', () => {
      const here = [...one({ date_of_birth: null }), { student_id: '2', name: 'Child Test', grade: '4', oen: '222222222', date_of_birth: null }];
      const p = plan(list('Child Test|4|222222222||b@example.test|', 'Child Test|4|||c@example.test|'), { students: here });
      expect(p.students.already.map((s) => s.studentId)).toEqual(['2', null]);
      expect(p.fills.map((f) => f.row)).toEqual([2]);
    });

    it('an OEN two students here share says nothing: the name and birth date do, it is said, and nobody else gets it', () => {
      const here = [...one({ date_of_birth: null }), { student_id: '2', name: 'Other Test', grade: '4', oen: '111111111', date_of_birth: '2016-02-02' }, { student_id: '3', name: 'Bare Test', grade: '4' }, { student_id: '4', name: 'Own Test', grade: '4', oen: '444444444' }];
      const read = (row) => { const p = plan(list(row), { students: here }); return [count(p), codes(p), p.fills.map((f) => [f.name, f.fields]), p.students.create.map((r) => r.values.oen)]; };
      const said = [2, 'OEN_SHARED', 'oen', true];
      expect(read('Other Test|4|111111111|2016-02-02|m@example.test|')).toEqual([[0, 1, 0], [said], [['Other Test', ['motherEmail']]], []]);
      expect(read('Child Test|4|111111111||m@example.test|')).toEqual([[0, 1, 0], [said], [['Child Test', ['motherEmail']]], []]);
      expect(read('Bare Test|4|111111111||m@example.test|')).toEqual([[0, 1, 0], [said], [['Bare Test', ['motherEmail']]], []]);
      expect(read('Own Test|4|111111111||m@example.test|')).toEqual([[0, 1, 0], [said], [], []]);
      expect(read('Third Test|4|111111111||m@example.test|')).toEqual([[1, 0, 0], [said], [], [undefined]]);
      expect(read('Other Test|4|111111111|2016-09-09|m@example.test|')).toEqual([[1, 0, 0], [[2, 'POSSIBLE_DUPLICATE', 'name', true], said], [], [undefined]]);
      const message = (row) => plan(list(row), { students: here }).problems[0].message;
      expect(message('Third Test|4|111111111|||')).toBe('This OEN is already on more than one student, so it was left off this one. Check them all.');
      expect(message('Child Test|4|111111111|||')).toBe('More than one student at your school has this OEN, so we went by the name and birth date.');
    });

    it('a list written last name first is read that way round; that alone finds a student and is not enough to fill them in', () => {
      const turned = (row, more, nameOrder = 'last_first') => plan([{ ...list(row)[0], nameOrder }], { students: one(more) });
      const found = turned('Test Child|4|||m@example.test|', {});
      expect([count(found), codes(found), found.fills, found.students.already[0].studentId]).toEqual([[0, 1, 0], [], [], null]); // nor put in a section by it
      expect(turned('Test Child|4||2016-01-01|m@example.test|', {}).fills).toEqual([{ sheetId: expect.any(String), row: 2, name: 'Child Test', rowName: 'Test Child', fields: ['motherEmail'] }]);
      expect(codes(turned('Test Child|4||2016-01-01|m@example.test|', {}, 'first_last'))).toEqual([[2, 'POSSIBLE_DUPLICATE', 'name', true]]);
      expect(codes(turned('Child Test|4||2016-01-01|m@example.test|', {}))).toEqual([[2, 'POSSIBLE_DUPLICATE', 'name', true]]); // read as Test Child
      expect(turned('Test, Child|4|||m@example.test|', {}).fills).toHaveLength(1); // a comma says it by itself
      expect(turned('El Haddad Sara Amina|4||||', {}).students.create[0].values.name).toBe('Sara Amina El Haddad');
    });

    // An outside judge: it reads names and compares children by itself.
    describe('for any children', () => {
      let seed = 20261229;
      const rnd = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
      const pick = (from) => from[Math.floor(rnd() * from.length)];
      const [OENS, DAYS] = [[null, null, '111111111', '222222222'], [null, null, '2016-01-01', '2016-02-02']];
      const write = (name) => pick([name.join(' '), name.join(' ').toUpperCase(), ` ${name.join('  ')}`, `${name[name.length - 1]}, ${name.slice(0, -1).join(' ')}`]);
      const readBack = (text) => { const [last, first] = text.split(','); return (first ? `${first} ${last}` : text).trim().toLowerCase().split(/\s+/).join(' '); };
      const against = (a, b) => (a && b ? a !== b : false);
      const certain = (row, here) => readBack(row.name) === readBack(here.name) && !against(row.oen, here.oen) && !against(row.born, here.date_of_birth);
      const wordsOf = (text) => readBack(text).split(' ').sort().join(' ');
      /** An OEN that is on a student here goes to nobody else, and a name that is nobody's here is never dropped for it. */
      const fair = (p, here, rows) => {
        for (const { values } of p.students.create) expect(here.some((s) => values.oen && s.oen === values.oen)).toBe(false);
        for (const { studentId, fill } of p.students.already) expect(here.some((s) => fill.oen && s.oen === fill.oen && s.student_id !== studentId)).toBe(false);
        const came = new Set([...p.students.create.map((r) => r.row), ...p.problems.filter((x) => x.code === 'DUPLICATE_IN_FILE').map((x) => x.row)]);
        rows.forEach((row, i) => { if (!here.some((s) => wordsOf(s.name) === wordsOf(row.name))) expect({ here, rows, row, came: came.has(i + 2) }).toEqual({ here, rows, row, came: true }); });
      };
      const line = (row) => `${row.name}|4|${row.oen || ''}|${row.born || ''}||${row.note || 'Epilepsy'}`;

      it('one and one: a blank is filled in when the rule is met, and never otherwise', () => {
        const words = () => Array.from({ length: 2 + Math.floor(rnd() * 2) }, () => pick(['Omar', 'Ali', 'Sara', 'Amina', 'Test', 'Sample']));
        let [filled, close] = [0, 0];
        for (let i = 0; i < 6000; i += 1) {
          const name = words();
          const here = { student_id: '1', name: write(name), grade: '4', oen: pick(OENS), date_of_birth: pick(DAYS), medical_notes: '' };
          const theirs = pick([name, name, [...name].reverse(), [name[1], name[0], ...name.slice(2)], [pick(['Omar', 'Zayd']), ...name.slice(1)], words()]);
          const row = { name: write(theirs), oen: pick(OENS), born: pick(DAYS) };
          const p = plan(list(line(row)), { students: [here] });
          expect({ here, row, filled: p.fills.length }).toEqual({ here, row, filled: certain(row, here) ? 1 : 0 });
          fair(p, [here], [row]);
          if (certain(row, here)) filled += 1;
          else {
            if ([...theirs].sort().join() === [...name].sort().join() || (row.oen && row.oen === here.oen)) close += 1;
            expect(p.students.already.every((r) => r.studentId === null && !Object.keys(r.fill).length)).toBe(true);
          }
          expect(p.counts.students.create + p.counts.students.already + p.counts.students.problems).toBe(1); // nobody disappears
        }
        expect(filled).toBeGreaterThan(500);
        expect(close).toBeGreaterThan(500);
      });

      it('three rows and two students: the same, nobody is filled in twice, and the order of the rows changes nothing', () => {
        const words = () => pick([['Omar', 'Ali'], ['Ali', 'Omar'], ['Sara', 'Ali'], ['Hana', 'Test']]);
        const student = (id) => ({ student_id: id, name: write(words()), grade: '4', oen: pick(OENS), date_of_birth: pick(DAYS), medical_notes: '' });
        let filled = 0;
        for (let i = 0; i < 4000; i += 1) {
          const here = [student('1'), student('2')];
          const rows = ['a', 'b', 'c'].map((note) => ({ name: write(words()), oen: pick(OENS), born: pick(DAYS), note }));
          const read = (some) => {
            const p = plan(list(...some.map(line)), { students: here });
            fair(p, here, some);
            expect(p.counts.students.create + p.counts.students.already + p.counts.students.problems).toBe(3);
            return p.students.already.filter((r) => Object.keys(r.fill).length).map((r) => ({ id: r.studentId, note: r.values.medicalNotes }));
          };
          const fills = read(rows);
          for (const { id, note } of fills) expect({ here, rows, note, fair: certain(rows.find((r) => r.note === note), here.find((s) => s.student_id === id)) }).toMatchObject({ fair: true });
          expect(new Set(fills.map((f) => f.id)).size).toBe(fills.length);
          filled += fills.length;
          const who = (some) => some.map((f) => f.id).sort();
          expect({ here, rows, filled: who(read([...rows].reverse())) }).toEqual({ here, rows, filled: who(fills) });
        }
        expect(filled).toBeGreaterThan(500);
      });
    });
  });

  describe('what would be filled in', () => {
    const here = [{ student_id: '1', name: 'Child Test', grade: '4', mother_name: 'Kept Name', mother_email: '', father_name: null }];
    const list = sheet('students', 'Student Name|Grade|Mother Name|Mother Email|Mother Phone|Father Name|DOB|Student Email\nChild Test|4|New Name|m@example.test|55|Sami Test|someday|child@example.test');
    it('is said before it happens, field by field, and what cannot be read is said for these rows too', () => {
      const p = plan([list], { students: here });
      expect(p.fills).toEqual([{ sheetId: list.sheetId, row: 2, name: 'Child Test', fields: ['studentEmail', 'motherEmail', 'fatherName'] }]);
      expect(codes(p)).toEqual([[2, 'BAD_DATE', 'dateOfBirth', true], [2, 'BAD_PHONE', 'motherPhone', true]]);
    });
    it("leaves out a student's address the student form would refuse", () => {
      const p = plan([list], { students: here, blockedEmails: new Map([['child@example.test', 'Already used by another SchoolMule account.']]) });
      expect(p.fills[0].fields).toEqual(['motherEmail', 'fatherName']);
      expect(p.problems.find((x) => x.code === 'STUDENT_EMAIL_NOT_ALLOWED')).toMatchObject({ row: 2, field: 'studentEmail', rowComesIn: true, message: 'Already used by another SchoolMule account.' });
      const parents = sheet('students', 'Student Name|Grade|Mother Email|Student Email\nChild Test|4|m@example.test|M@example.test');
      expect(plan([parents], { students: here }).fills[0].fields).toEqual(['motherEmail']);
    });

    it('an address refused for one row is refused for every row that has it, in any order', () => {
      const blockedEmails = new Map([['kids@example.test', 'Already used by another SchoolMule account.']]);
      const both = (rows, more) => plan([sheet('students', ['Student Name|Grade|Mother Email|Student Email', ...rows].join('\n'))], { students: here, ...more });
      for (const rows of [['Child Test|4||kids@example.test', 'New Test|4||kids@example.test'], ['New Test|4||kids@example.test', 'Child Test|4||kids@example.test']]) {
        for (const more of [{ blockedEmails }, {}]) { // in use elsewhere, or only by the two of them
          const p = both(rows, more);
          expect(codes(p)).toEqual([[2, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true], [3, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true]]);
          expect([p.fills, p.students.create[0].values.studentEmail]).toEqual([[], undefined]);
        }
      }
      const parents = both(['Child Test|4|m@example.test|m@example.test', 'New Test|4||m@example.test']);
      expect(codes(parents)).toEqual([[2, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true], [3, 'STUDENT_EMAIL_NOT_ALLOWED', 'studentEmail', true]]);
    });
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
