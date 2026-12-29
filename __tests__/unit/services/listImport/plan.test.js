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
    ];
    const p = plan([sheet('students', 'Student Name|Grade\nAmina Test|4\nJose Test|5\nمريم اختبار|1\nSara Test|3\nعلي اختبار|1')], { students: here });
    expect(p.students.already.map((s) => s.studentId)).toEqual(['1', '2', '3']);
    expect(p.students.create.map((s) => s.values.name)).toEqual(['Sara Test', 'علي اختبار']);
    expect(p.counts.students).toEqual({ create: 2, already: 3, problems: 0 });
  });

  it('the same child twice in the lists comes in once; two children who share a name both do', () => {
    const p = plan([sheet('students', 'Student Name|Grade|DOB|OEN\nAmina Test|4|2016-05-01|\nAmina Test|4||\nOmar Test|4|2016-05-01|\nOmar Test|4|2016-09-09|\nZayd Test|4||111\nZayd Test|4||222'), sheet('students', 'Student Name|Grade\nAmina Test|Grade 4')]);
    expect(p.students.create.map((s) => s.values.name)).toEqual(['Amina Test', 'Omar Test', 'Omar Test', 'Zayd Test', 'Zayd Test']);
    expect(codes(p)).toEqual([[3, 'DUPLICATE_IN_FILE', 'name', false], [2, 'DUPLICATE_IN_FILE', 'name', false]]);
  });

  it('a student who is here twice is already here, and which one is meant is settled by OEN or birth date', () => {
    const here = [{ student_id: '1', name: 'Omar Test', grade: '4', oen: '1' }, { student_id: '2', name: 'Omar Test', grade: '4', oen: '2' }];
    const p = plan([sheet('students', 'Student Name|Grade|OEN\nOmar Test|4|2\nOmar Test|4|')], { students: here });
    expect(p.students.already.map((s) => s.studentId)).toEqual(['2', null]);
  });
});

describe('staff', () => {
  const holders = new Map([['here@example.test', { school: 'MINE', userId: 'u1' }], ['away@example.test', { school: null }], ['owner@example.test', { owner: true }]]);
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

  it('names everyone who would become an administrator', () => {
    expect(plan([list], { holders }).admins).toEqual([{ sheetId: list.sheetId, row: 3, name: 'Yusuf Test', email: 'yusuf@example.test' }]);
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
    const p = plan([sheet('classes', 'Subject|Grade|Teacher\nMath|4|Mina H. Test'), staff], { people, holders: new Map([['a@example.test', { school: 'MINE', userId: 'a' }]]) });
    expect(p.classes.create.map((c) => c.teacher.id)).toEqual(['a']);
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
