// The mapping made from headings alone. Made-up people only.
const { describeSheet } = require('../../../../services/listImport/headings');
const { suggestFields, suggestKind, fits } = require('../../../../services/listImport/suggest');

const sheet = (text) => describeSheet(text.split('\n').map((line) => line.split('|').map((c) => c.trim())));
const map = (kind, text) => Object.fromEntries(suggestFields(kind, sheet(text).columns).map((o) => [sheet(text).columns.find((c) => c.index === o.index).heading, o.field]));

describe('students', () => {
  it('each field by its heading', () => {
    expect(map('students', 'First Name|Last Name|Gr|Sex|D.O.B.|OEN|Health Card #|Allergies|Home Address|City|Postal Code|Emergency Contact|Emergency Phone|Student Email|Homeroom Teacher\nAmina|Test|4|F|2016-05-01|123456789|1234-567-890-AB|None|12 Test St|Maple|M5V 2T6|Aunt|416-555-0100|a@example.test|Ms. Test')).toEqual({
      'First Name': 'firstName', 'Last Name': 'lastName', Gr: 'grade', Sex: 'gender', 'D.O.B.': 'dateOfBirth', OEN: 'oen', 'Health Card #': 'healthCardNumber', Allergies: 'medicalNotes',
      'Home Address': 'address', City: 'address', 'Postal Code': 'address', 'Emergency Contact': 'emergencyContact', 'Emergency Phone': 'emergencyContact', 'Student Email': 'studentEmail', 'Homeroom Teacher': 'homeroomTeacher',
    });
  });

  it.each([
    ['Student Name|Grade|Mother Name|Mother Cell|Mother Email|Father Name|Father Cell|Father Email'],
    ['Student|Grade|Parent 1|Phone|Email|Parent 2|Cell Phone|Email Address'],
    ['Name|Grade|Parent/Guardian 1 Name|Parent/Guardian 1 Phone|Parent/Guardian 1 Email|Parent/Guardian 2 Name|Parent/Guardian 2 Phone|Parent/Guardian 2 Email'],
    ['Child|Grade|Guardian|Guardian Phone|Guardian Email|Guardian|Guardian Phone|Guardian Email'],
  ])('two parents: %s', (headings) => {
    const { columns } = sheet(`${headings}\nAmina Test|4|Layla Test|416-555-0100|l@example.test|Sami Test|416-555-0101|s@example.test`);
    expect(suggestFields('students', columns).map((o) => o.field)).toEqual(['name', 'grade', 'motherName', 'motherPhone', 'motherEmail', 'fatherName', 'fatherPhone', 'fatherEmail']);
  });

  it("an email that is nobody's in particular is left to the admin", () => {
    expect(map('students', 'Name|Grade|Email\nAmina Test|4|x@example.test')).toEqual({ Name: 'name', Grade: 'grade' });
  });

  it('a heading is not believed over what the column holds', () => {
    expect(map('students', 'Name|Grade|Mother Email\nAmina Test|1234-567-890|416-555-0100\nYusuf Test|2234-567-890|416-555-0101')).toEqual({ Name: 'name' });
    const grade = { filled: 9, type: 'number' };
    expect(fits('students', 'grade', { ...grade, long: true })).toBe(false);
    expect(fits('students', 'grade', grade)).toBe(true);
    expect(fits('students', 'healthCardNumber', { filled: 9, type: 'phone' })).toBe(true);
    expect(fits('students', 'nothing', { filled: 0, type: 'text' })).toBe(false);
    // Who teaches may be said by their address.
    expect([fits('classes', 'teacher', { filled: 9, type: 'email' }), fits('students', 'homeroomTeacher', { filled: 9, type: 'email' }), fits('classes', 'subject', { filled: 9, type: 'email' })]).toEqual([true, true, false]);
  });
});

it("a student's section, beside the grade", () => {
  const read = (heading, cells, grade = 'Grade|') => map('students', `Student Name|${grade}${heading}\n${cells.map((c, i) => `Test Person${i}|${grade ? '4|' : ''}${c}`).join('\n')}`)[heading];
  for (const heading of ['Section', 'Sec', 'Sec.', 'Class section', 'Class Sec.', 'Homeroom section', 'Student Section']) expect([heading, read(heading, ['A', 'B', 'A'])]).toEqual([heading, 'section']);
  for (const heading of ['Class', 'Classe', 'Division', 'Stream', 'Groupe']) expect([heading, read(heading, ['A', 'B', 'A']), read(heading, ['Blue', 'Red', 'Blue'])]).toEqual([heading, 'section', 'section']);
  expect([read('Class', ['A', 'B', 'A'], ''), read('Section', ['A', 'B', 'A'], '')]).toEqual([undefined, 'section']); // letters of what, without a grade beside them?
  // Words that aren't codes, a grade under the same heading, and no grade beside it.
  expect([read('Division', ['Primary', 'Junior', 'Primary']), read('Stream', ['French', 'English', 'French'])]).toEqual([undefined, undefined]);
  expect([read('Class', ['4A', '5B', '4A'], ''), read('Classe', ['4A', '5B', '4A'], ''), read('Section', ['4A', '5B', '4A'], '')]).toEqual(['grade', 'grade', 'grade']);
  expect([read('Section', ['4A', '4B', '4A']), read('Homeroom', ['4A', '4B', '4A'], ''), read('Homeroom', ['Ms. Khan', 'Mr. Ali', 'Ms. Khan'])]).toEqual(['section', 'grade', 'homeroomTeacher']);
});

it('staff', () => {
  expect(map('staff', 'Title|First Name|Last Name|Work Email|Position\nMs.|Amina|Test|a@example.test|Teacher')).toEqual({ 'First Name': 'firstName', 'Last Name': 'lastName', 'Work Email': 'email', Position: 'role' });
  expect(map('staff', 'Name|Email|Job Title\nAmina Test|a@example.test|Principal')).toEqual({ Name: 'fullName', Email: 'email', 'Job Title': 'role' });
  expect(map('staff', 'Name|Email|Role|Job Title\nAmina Test|a@example.test|Admin|Principal')).toEqual({ Name: 'fullName', Email: 'email', Role: 'role', 'Job Title': 'title' });
});

it('classes', () => {
  expect(map('classes', 'Subject|Grade|Section|Teacher\nMath|4|A|Ms. Test')).toEqual({ Subject: 'subject', Grade: 'grade', Section: 'section', Teacher: 'teacher' });
  expect(map('classes', 'Class|Course|Instructor\n4A|Math|Ms. Test')).toEqual({ Class: 'grade', Course: 'subject', Instructor: 'teacher' });
});

describe('parents', () => {
  it.each([
    ['Parent Name|Email|Phone|Relationship|Child|Grade\nLayla Test|l@example.test|416-555-0100|Mother|Amina Test|4', ['parentName', 'parentEmail', 'parentPhone', 'parentRelation', 'childName', 'grade']],
    ['Student Name|Grade|Mother Name|Mother Cell|Mother Email|Father Name|Father Cell|Father Email\nAmina Test|4|Layla Test|416-555-0100|l@example.test|Sami Test|416-555-0101|s@example.test', ['childName', 'grade', 'parentName', 'parentPhone', 'parentEmail', 'secondName', 'secondPhone', 'secondEmail']],
    ['First Name|Last Name|Email|Child 1|Child 2\nLayla|Test|l@example.test|Amina Test|Omar Test', ['parentFirstName', 'parentLastName', 'parentEmail', 'childName', 'childName']],
    ['Name|Parent 1|Phone|Email|Parent 2|Cell Phone|Email Address\nAmina Test|Layla Test|416-555-0100|l@example.test|Sami Test|416-555-0101|s@example.test', ['childName', 'parentName', 'parentPhone', 'parentEmail', 'secondName', 'secondPhone', 'secondEmail']],
    ['Child first name|Child last name|Father|Father email\nAmina|Test|Sami Test|s@example.test', ['childFirstName', 'childLastName', 'parentName', 'parentEmail']], // only a father: the row's first parent
  ])('%s', (text, fields) => expect(suggestFields('parents', sheet(text).columns).map((o) => o.field)).toEqual(fields));
});

describe('what a sheet is', () => {
  const FAMILIES = 'Student Name|Grade|Mother Name|Mother Email\nAmina Test|4|Layla Test|l@example.test';
  it('what the person said it is, where the headings leave room for it', () => {
    const { columns } = sheet(FAMILIES);
    // The mothers of a list of students are no staff, whatever somebody said.
    expect([undefined, 'parents', 'staff', 'classes'].map((said) => suggestKind(columns, '', said))).toEqual(['students', 'parents', 'students', 'students']);
    const people = sheet('Name|Email\nAmina Test|a@example.test').columns;
    expect([undefined, 'staff', 'parents'].map((said) => suggestKind(people, '', said))).toEqual(['unknown', 'staff', 'unknown']); // parents of whom?
  });

  it.each([
    ['parents', 'Parent Name|Email|Child|Grade\nLayla Test|l@example.test|Amina Test|4', ''],
    ['students', 'Student Name|Grade|Parent Email\nAmina Test|4|x@example.test', ''],
    ['students', 'First Name|Last Name|Grade\nAmina|Test|4', 'export.csv'],
    ['staff', 'Name|Email|Role\nAmina Test|a@example.test|Teacher', ''],
    ['staff', 'First Name|Last Name|Email\nAmina|Test|a@example.test', 'staff list.csv'],
    ['classes', 'Subject|Grade|Teacher\nMath|4|Ms. Test', ''],
    ['unknown', 'Title|Author|ISBN|Copies\nThe Paper Kite|A. Sample|9780000000001|2', 'library.csv'],
    ['unknown', 'Amina Test|4\nYusuf Test|5', ''],
    ['unknown', 'Date|Event|Location\n2026-10-01|Picture Day|Gym', 'calendar.csv'],
  ])('%s: %s', (kind, text, name) => expect(suggestKind(sheet(text).columns, name)).toBe(kind));

  it('an unknown sheet has no fields', () => expect(suggestFields('unknown', sheet('Name|Grade\nAmina|4').columns)).toEqual([]));
});
