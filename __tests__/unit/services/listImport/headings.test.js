// Finding the row that holds the headings, and never taking a person for one.
// Made-up people only.
const { findHeadingRow, headingsOf, describeSheet, describeGently, otherHeadingRows, headingsAreSure, readsLikeHeading } = require('../../../../services/listImport/headings');
const { FIELDS, missingFields } = require('../../../../services/listImport/fields');

const rows = (text) => text.split('\n').map((line) => { const r = line.split('|').map((c) => c.trim()); while (r.length && !r[r.length - 1]) r.pop(); return r; });

describe('findHeadingRow', () => {
  it.each([
    ['the first row', 'Name|Grade|Parent Email\nAmina Test|4|p@example.test', 1],
    ['under a title and a blank row', 'Maple Grove Academy|\nClass lists 2026-2027\n\nStudent|Gr.|DOB\nTest, Amina|Gr. 4|2016-05-01', 4],
    ['under lines about the class', 'Teacher|Ms. Test\nRoom|12\nStudent Name|Grade|Phone\nAmina Test|4|416-555-0100', 3],
    ['the lower of two rows of headings', '||Parent 1|||Parent 2\nStudent|Grade|Name|Phone|Email|Name|Phone|Email\nAmina Test|4|A|416-555-0100|a@example.test|B|416-555-0101|b@example.test', 2],
    ['a year in a heading', 'Student name|Grade (2026-2027)\nAmina Test|4', 1],
    ['an export', 'studentFirstName|student_last_name|gradeLevel\nAmina|Test|4', 1],
    ['French', 'Nom|Prénom|Niveau|Courriel\nTest|Amina|4|a@example.test', 1],
    ['one column', 'Name\nAmina Test\nYusuf Test', 1],
    ['a list of something else', 'Title|Author|ISBN|Copies\nThe Paper Kite|A. Sample|9780000000001|2', 1],
  ])('%s', (_what, text, expected) => expect(findHeadingRow(rows(text))).toBe(expected));

  it.each([
    ['students straight away', 'Amina Test|4|F|2016-05-01|a@example.test\nYusuf Test|5|M|2015-05-01|b@example.test'],
    ['names and grades', 'Amina Test|Grade 4\nYusuf Test|Grade 5\nSara Test|Grade 4'],
    ['staff straight away', 'Amina Test|Teacher|Homeroom\nYusuf Test|Teacher|French\nSara Test|Principal|Office'],
    ['names alone', 'Amina Test\nYusuf Test'],
    ['one person', 'Amina Test|Teacher|amina@example.test'],
    ['classes straight away', 'Math|Grade 4|Ms. Test\nScience|Grade 4|Mr. Sample'],
    ['a contact line', 'Amina Test|call mom 416-555-0100|Room 4\nYusuf Test|home phone 416-555-0101|Room 5'],
  ])('finds none in %s, so nobody is sent as a heading', (_what, text) => {
    const sheet = rows(text);
    expect(findHeadingRow(sheet)).toBe(0);
    const { columns, rowCount } = describeSheet(sheet);
    expect(rowCount).toBe(sheet.length);
    expect(columns.every((c) => c.heading === null)).toBe(true);
    expect(JSON.stringify(columns)).not.toMatch(/Amina|Yusuf|Sara|Test|Sample/);
  });
});

it('the rows the model may choose instead have to read like headings too', () => {
  const sheet = rows('Maple Grove\nStudent|Grade|Phone\nAmina Test|4|416-555-0100\nYusuf Test|5|416-555-0101');
  expect(otherHeadingRows(sheet, 1)).toEqual([2]);
  expect(otherHeadingRows(sheet, 2)).toEqual([]);
});

it('a row is only sure to be headings when half of it is what columns are called', () => {
  expect(headingsAreSure(rows('Name|Grade|Bus route|Lunch'), 1)).toBe(true);
  expect(headingsAreSure(rows('Name|Bus route|Lunch|Locker'), 1)).toBe(false);
  expect(headingsAreSure(rows('Sara Malik|Lives with father|No contact with mother'), 1)).toBe(false);
  expect(headingsAreSure(rows('Name|Grade'), 0)).toBe(false);
});

describe('rows are never skipped without a word', () => {
  // Records under one set of headings, then a fuller set of headings further down.
  const two = rows('Name|Grade|Email\nSara Test|4|a@example.test\nOmar Test|3|b@example.test\nStudent name|Class|Contact|Phone\nLina Test|2|c@example.test|416-555-0100');
  it('neither we nor the model take a lower row past records', () => {
    expect(findHeadingRow(two)).toBe(1);
    expect(otherHeadingRows(two, 1)).toEqual([]);
    expect(otherHeadingRows(rows('Student list|Class\nLearner|Grade|Email\nSara Test|4|a@example.test'), 1)).toEqual([2]);
    // A row with one cell may be somebody too.
    const alone = rows('Student name|Phone number\nSara Test\nOmar Test\nName|Grade\nLina Test|2');
    expect(findHeadingRow(alone)).toBe(1);
    expect(otherHeadingRows(alone, 1)).toEqual([]);
    expect(describeSheet(alone, 4).skippedAbove).toBe(3);
  });
  it('and how many stand above the headings is told', () => {
    expect(describeSheet(rows('Maple Grove\n\nTeacher|Ms. Test\nName|Grade|Email\nSara Test|4|a@example.test'))).toMatchObject({ headerRow: 4, rowCount: 1, skippedAbove: 2 });
    expect(describeSheet(two, 4)).toMatchObject({ rowCount: 1, skippedAbove: 3 });
    expect(describeSheet(two, 0)).toMatchObject({ rowCount: 5, skippedAbove: 0 });
  });
});

it('a column at a time gives the same as all at once, and lets others in', async () => {
  const sheet = [Array.from({ length: 60 }, (_, c) => `Name ${String.fromCharCode(97 + (c % 26))}`), ...Array.from({ length: 1000 }, (_, r) => Array.from({ length: 60 }, (_c, c) => `${'lorem ipsum '.repeat(4)}${r}x${c}`))];
  let last = Date.now();
  let longest = 0;
  const watch = setInterval(() => { longest = Math.max(longest, Date.now() - last); last = Date.now(); }, 1);
  const gently = await describeGently(sheet, 1);
  clearInterval(watch);
  expect(gently).toEqual(describeSheet(sheet, 1));
  expect(longest).toBeLessThan(100);
});

it('20 rows of 100 headings over 20,000 rows are read at once', () => {
  const word = (n) => `name q${n.toString(36).replace(/\d/g, (d) => 'ghijklmnop'[d])}`;
  const wide = [...Array.from({ length: 20 }, (_, r) => Array.from({ length: 100 }, (_c, c) => word(r * 100 + c))), ...Array.from({ length: 19900 }, () => []), Array(100).fill('x')];
  const full = [Array.from({ length: 100 }, (_, c) => word(c)), ...Array.from({ length: 1000 }, (_, r) => Array.from({ length: 100 }, (_c, c) => `${'a'.repeat(30)}${r}x${c}`))];
  for (const sheet of [wide, full]) {
    const started = Date.now();
    findHeadingRow(sheet);
    expect(Date.now() - started).toBeLessThan(1000);
  }
});

it('a group over the headings tells two sets of the same ones apart', () => {
  const sheet = rows('Student||Parent 1|||Parent 2\nName|Grade|Name|Phone|Email|Name|Phone|Email\nAmina Test|4');
  expect(headingsOf(sheet, 2)).toEqual(['Student Name', 'Student Grade', 'Parent 1 Name', 'Parent 1 Phone', 'Parent 1 Email', 'Parent 2 Name', 'Parent 2 Phone', 'Parent 2 Email']);
  // A title above ordinary headings is left alone.
  expect(headingsOf(rows('Student list\nName|Grade\nAmina Test|4'), 2)).toEqual(['Name', 'Grade']);
});

it('describeSheet leaves out empty columns, keeps the places of the others and counts the rows that hold something', () => {
  const { headerRow, columns, rowCount } = describeSheet(rows('Name||Grade|Notes\nAmina Test||4\n\nYusuf Test||5'));
  expect({ headerRow, rowCount }).toEqual({ headerRow: 1, rowCount: 2 });
  expect(columns.map((c) => [c.index, c.heading, c.filled])).toEqual([[0, 'Name', 2], [2, 'Grade', 2], [3, 'Notes', 0]]);
});

it('readsLikeHeading', () => {
  for (const h of ['Student Name', "Mother's Cell #", 'Parent/Guardian 2 Email', 'D.O.B.', 'E-mail', 'Date of Birth (yyyy-mm-dd)', 'Phone 2', '2nd Contact Phone']) expect(readsLikeHeading(h)).toBe(true);
  for (const h of ['Grade 4', 'Room 12', 'Amina Test', 'amina@example.test', '', 'Maple Grove Academy', 'Please bring this form back to the front office']) expect(readsLikeHeading(h)).toBe(false);
});

it('missingFields accepts a name in one column or in two', () => {
  expect(missingFields('students', {})).toEqual(['name', 'grade']);
  expect(missingFields('students', { 0: 'firstName', 1: 'lastName', 2: 'grade' })).toEqual([]);
  expect(missingFields('students', { 0: 'firstName', 2: 'grade' })).toEqual(['name']);
  expect(missingFields('staff', { 0: 'fullName', 1: null })).toEqual(['email']);
  expect(missingFields('staff', { 0: 'firstName', 1: 'email' })).toEqual(['fullName']);
  expect(missingFields('classes', { 0: 'subject', 1: 'grade', 2: 'teacher' })).toEqual([]);
  expect(missingFields('skip', {})).toEqual([]);
  expect(FIELDS.students.map((f) => f.field)).toEqual(expect.arrayContaining(['name', 'firstName', 'lastName', 'homeroomTeacher', 'motherEmail', 'fatherPhone']));
  for (const list of Object.values(FIELDS)) for (const f of list) expect(f.label).not.toMatch(/—/);
});
