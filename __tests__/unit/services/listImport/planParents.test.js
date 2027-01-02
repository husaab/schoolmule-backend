// A list of parents, row by row, without a database. Made-up people only.
const { planImport, parentEmails } = require('../../../../services/listImport/plan');
const { relationOf } = require('../../../../services/listImport/planParents');
const { describeSheet } = require('../../../../services/listImport/headings');
const { remapSheet, nameOrderOf } = require('../../../../services/listImport/mapper');

const sheet = (text, kind = 'parents', more = {}) => {
  const rows = text.split('\n').map((line) => line.split('|').map((c) => c.trim()));
  const described = describeSheet(rows);
  const mapped = { ...described, rows, ...remapSheet({ kind, rows, headerRow: described.headerRow }, described.columns) };
  return { sheetId: kind, kind, ...mapped, nameOrder: nameOrderOf({ kind, mapping: mapped.mapping }, described.columns), textUnsure: false, ...more };
};
const student = (id, name, grade, more = {}) => ({ student_id: id, name, grade, oen: null, date_of_birth: null, student_email: null, mother_name: null, mother_email: null, father_name: null, father_email: null, archived: false, ...more });
const KIDS = [student('amina', 'Amina Test', '4'), student('omar', 'Omar Test', '2'), student('sara4', 'Sara Sample', '4'), student('sara5', 'Sara Sample', '5'), student('gone', 'Left School', '3', { archived: true })];
const plan = (sheets, more = {}) => planImport({ sheets: [sheets].flat(), students: KIDS, people: [], classes: [], holders: new Map(), term: null, ...more });
const who = ({ parents }) => parents.people.map((p) => [`${p.first} ${p.last}`.trim(), p.email, p.children.map((c) => `${c.studentId ?? `new ${c.made}`}:${c.relation}`).join(' ')]);
const codes = ({ problems }) => problems.map((p) => [p.row, p.field, p.code, p.rowComesIn]);

it('one row for each parent', () => {
  const got = plan(sheet('Parent Name|Email|Phone|Relationship|Child|Grade\nMrs. Layla Test|L@Example.test|416-555-0100|mom|Amina Test|Grade 4\nSami Test|s@example.test||Dad|Test, Amina|4A'));
  expect(who(got)).toEqual([['Layla Test', 'l@example.test', 'amina:Mother'], ['Sami Test', 's@example.test', 'amina:Father']]);
  expect(got.parents.people[0]).toMatchObject({ phone: '416-555-0100', userId: null });
  expect(got.counts.parents).toEqual({ create: 2, linked: 0, already: 0, problems: 0 });
  expect([got.ready, got.problems]).toEqual([true, []]);
  expect(got.newParents[0]).toEqual({ sheetId: 'parents', row: 2, name: 'Layla Test', email: 'l@example.test', hasAccount: false, children: ['Amina Test'] });
});

it('a mother and a father in one row, and what each is from the headings', () => {
  const got = plan(sheet('Student|Grade|Mother Name|Mother Email|Father Name|Father Email\nAmina Test|4|Layla Test|l@example.test|Sami Test|s@example.test\nOmar Test|2|Layla Test|l@example.test||\nSara Sample|5|Huda Sample||Ali Sample|a@example.test'));
  expect(who(got)).toEqual([['Layla Test', 'l@example.test', 'amina:Mother omar:Mother'], ['Sami Test', 's@example.test', 'amina:Father'], ['Ali Sample', 'a@example.test', 'sara5:Father']]);
  // The row comes in for the father; that the mother has no email is said.
  expect(codes(got)).toEqual([[4, 'parentEmail', 'MISSING_PARENT_EMAIL', true]]);
});

it('a word beside the name says who they are, and is no part of it', () => {
  const got = plan(sheet('Student|Parent 1|Parent 1 Email|Parent 2|Parent 2 Email\nAmina Test|Layla Test (mom)|l@example.test|Sami Test (Dad)|s@example.test'));
  expect(who(got)).toEqual([['Layla Test', 'l@example.test', 'amina:Mother'], ['Sami Test', 's@example.test', 'amina:Father']]);
});

it('several children in one cell, or in columns of their own', () => {
  for (const text of ['Parent|Email|Children\nLayla Test|l@example.test|Amina Test; Omar Test', 'Parent|Email|Children\nLayla Test|l@example.test|Amina Test, Omar Test', 'Parent|Email|Children\nLayla Test|l@example.test|Amina & Omar Test',
    'Parent|Email|Child 1|Child 2\nLayla Test|l@example.test|Amina Test|Omar Test', 'First Name|Last Name|Email|Child 1|Child 2\nLayla|Test|l@example.test|Amina Test|Test, Omar']) {
    expect([text, who(plan(sheet(text)))]).toEqual([text, [['Layla Test', 'l@example.test', 'amina:Guardian omar:Guardian']]]);
  }
  const half = plan(sheet('Parent|Email|Children\nLayla Test|l@example.test|Amina Test; Nobody Known'));
  expect([who(half), codes(half)]).toEqual([[['Layla Test', 'l@example.test', 'amina:Guardian']], [[2, 'childName', 'CHILD_NOT_FOUND', true]]]);
});

it('a child is one student for certain, or the row stays out', () => {
  const out = (child, grade) => { const got = plan(sheet(`Parent|Email|Child|Grade\nLayla Test|l@example.test|${child}|${grade}`)); return got.parents.people.length ? who(got)[0][2] : got.problems[0].code; };
  expect(out('Sara Sample', '')).toBe('CHILD_SEVERAL');
  expect(out('sara  SAMPLE', 'Gr. 5')).toBe('sara5:Guardian');
  expect(out('Amina Test', '5')).toBe('CHILD_OTHER_GRADE');
  expect(out('Amina Test', 'Grade 10')).toBe('CHILD_OTHER_GRADE');
  expect(out('Aminah Test', '4')).toBe('CHILD_NOT_FOUND');
  expect(out('Test Amina', '4')).toBe('CHILD_NOT_FOUND'); // turned round is somebody else, until the admin says how names are written
  expect(out('Amina', '4')).toBe('CHILD_NOT_FOUND');
  expect(out('Left School', '3')).toBe('CHILD_NOT_FOUND');
  expect(out('', '4')).toBe('CHILD_MISSING');
  const turned = plan(sheet('Child (Last First)|Parent|Email\nTest Amina|Test Layla|l@example.test'));
  expect(who(turned)).toEqual([['Layla Test', 'l@example.test', 'amina:Guardian']]);
});

it('a comma in one name is never two children', () => {
  // "Test, Omar Sample" is Omar Sample Test. Omar Sample is somebody else's child.
  const students = [student('other', 'Omar Sample', '2'), student('cousin', 'Test Sample', '2'), student('hers', 'Omar Sample Test', '4'), student('amina', 'Amina Test', '4'), student('sara', 'Sara Test', '1')];
  const out = (child, grade = '') => { const got = plan(sheet(`Parent|Email|Child|Grade\nLayla Test|l@example.test|${child}|${grade}`), { students }); return got.parents.people.length ? who(got)[0][2] : got.problems.map((p) => p.code).join(); };
  expect(out('Test, Omar Sample')).toBe('hers:Guardian');
  expect(out('Test, Omar Sample', '5')).toBe('CHILD_OTHER_GRADE');
  expect(out('Testing, Omar Sample')).toBe('CHILD_NOT_FOUND');
  expect(out('Nobody Known, Omar Sample')).toBe('CHILD_NOT_FOUND'); // one of two: it may be one name
  expect(out('Amina Test, Sara Test')).toBe('amina:Guardian sara:Guardian');
  expect(out('Amina, Sara, Omar Sample Test')).toBe('amina:Guardian sara:Guardian hers:Guardian'); // all three are here
  expect(out('Amina, Sara Test')).toBe('CHILD_NOT_FOUND'); // "Amina, Sara Test" may be Sara Test Amina
});

it("an address on somebody else's account is a mistake, not a link", () => {
  const list = sheet('Parent|Email|Child\nBob Sample|known@example.test|Omar Test\nL. Testman|known@example.test|Amina Test\nBob Sample|hers@example.test|Omar Test');
  const parentHolders = new Map([['known@example.test', { userId: 'u1', name: 'Layla Testman' }], ['hers@example.test', { userId: 'u2', name: 'Huda Other' }]]);
  const got = plan(list, { parentHolders, links: new Set(['omar|u2']) });
  expect(codes(got)).toEqual([[2, 'parentEmail', 'EMAIL_HELD_BY_OTHER', false]]);
  expect(got.problems[0].message).toBe("This email is on “Layla Testman”'s account at your school. If that is who you mean, link them in Parent Relations.");
  // Whose account it is, not what the list calls them; and somebody who has the child already is left as they are.
  expect(got.newParents).toMatchObject([{ name: 'Layla Testman', hasAccount: true, children: ['Amina Test'] }]);
  expect(got.counts.parents).toEqual({ create: 0, linked: 1, already: 1, problems: 1 });
});

it('one address for two families is given to the first only', () => {
  const got = plan(sheet('Parent|Email|Child\nLayla Test|home@example.test|Amina Test\nHuda Sample|home@example.test|Sara Sample 5\nSami Test|home@example.test|Omar Test'), { students: [...KIDS, student('s5', 'Sara Sample 5', '5')] });
  expect([who(got), codes(got)]).toEqual([[['Layla Test', 'home@example.test', 'amina:Guardian omar:Guardian']], [[3, 'parentEmail', 'EMAIL_HELD_BY_OTHER', false], [4, 'parentEmail', 'ONE_EMAIL_TWO_PARENTS', true]]]);
});

it('a parent the office took off a child is not put back by a list', () => {
  const got = plan(sheet('Parent|Email|Children\nSami Test|s@example.test|Amina Test; Omar Test\nHuda Test|h@example.test|Omar Test'), { removed: new Set(['amina|s@example.test', 'omar|h@example.test']) });
  expect(who(got)).toEqual([['Sami Test', 's@example.test', 'omar:Guardian']]);
  expect(codes(got)).toEqual([[3, 'parentEmail', 'PARENT_TAKEN_OFF', false], [2, 'parentEmail', 'PARENT_TAKEN_OFF', true]]);
  expect(got.problems[0]).toMatchObject({ value: 'Huda Test', message: expect.stringMatching(/add them in Parent Relations/) });
});

it('whose address it is', () => {
  const list = sheet(`Parent|Email|Child\n${['free', 'mine', 'known', 'away', 'owner', 'kid', 'closed', 'hired', 'own'].map((who) => `Test Person|${who}@example.test|Omar Test`).join('\n')}`);
  expect(parentEmails([list])).toHaveLength(9);
  const holders = new Map(Object.entries({ mine: { userId: 'u1', name: 'Test Person' }, known: { userId: 'u2', name: 'Test Person' }, away: { elsewhere: true }, owner: { owner: true }, kid: { student: true }, closed: { closed: true }, hired: { newStaff: true } }).map(([k, v]) => [`${k}@example.test`, v]));
  const got = plan(list, { parentHolders: holders, links: new Set(['omar|u2', 'amina|u1']), students: KIDS.map((s) => (s.student_id === 'sara4' ? { ...s, student_email: 'Own@example.test' } : s)) });
  expect(got.parents.people.map((p) => [p.email, p.userId])).toEqual([['free@example.test', null], ['mine@example.test', 'u1']]);
  expect(got.counts.parents).toEqual({ create: 1, linked: 1, already: 1, problems: 6 });
  expect(got.problems.map((p) => p.code).sort()).toEqual(['EMAIL_IS_STUDENTS', 'EMAIL_IS_STUDENTS', 'EMAIL_NOT_ALLOWED', 'EMAIL_OTHER_SCHOOL', 'PARENT_ACCOUNT_CLOSED', 'PARENT_ACCOUNT_CLOSED']);
  expect(got.problems.every((p) => p.message && !p.rowComesIn)).toBe(true);
});

it('a name from the student file when the list has none, and otherwise the row stays out', () => {
  const students = [student('amina', 'Amina Test', '4', { mother_name: 'Layla Test', mother_email: 'L@example.test' })];
  const got = plan(sheet('Child|Parent Email\nAmina Test|l@example.test\nAmina Test|x@example.test'), { students });
  expect([who(got), codes(got)]).toEqual([[['Layla Test', 'l@example.test', 'amina:Guardian']], [[3, 'parentName', 'MISSING_NAME', false]]]);
});

it('one address beside two parents is one account, and is said', () => {
  const got = plan(sheet('Student|Mother|Mother Email|Father|Father Email\nAmina Test|Layla Test|home@example.test|Sami Test|home@example.test'));
  expect([who(got), codes(got)]).toEqual([[['Layla Test', 'home@example.test', 'amina:Mother']], [[2, 'secondEmail', 'ONE_EMAIL_TWO_PARENTS', true]]]);
});

it('bad addresses and phones', () => {
  const got = plan(sheet('Parent|Email|Phone|Child\nLayla Test|not an address|416-555-0100|Amina Test\nSami Test|s@example.test|call me|Amina Test\nHuda Test|n/a|416-555-0101|Omar Test\nNoor Test|n@example.test|416-555-0102|Omar Test\nDina Test|d@example.test|416-555-0103|Omar Test'));
  expect(codes(got)).toEqual([[2, 'parentEmail', 'BAD_EMAIL', false], [4, 'parentEmail', 'MISSING_PARENT_EMAIL', false], [3, 'parentPhone', 'BAD_PHONE', true]]);
  expect(got.counts.parents).toMatchObject({ create: 3, problems: 2 });
});

it('children and staff who come in with the same drop', () => {
  const got = plan([
    sheet('Student Name|Grade\nNew Child|3', 'students'), sheet('Name|Email|Role\nTest Teacher|t@example.test|Teacher', 'staff'),
    sheet('Parent|Email|Child\nLayla Test|l@example.test|New Child\nTest Teacher|t@example.test|New Child'),
  ]);
  expect(who(got)).toEqual([['Layla Test', 'l@example.test', 'new 0:Guardian']]);
  expect(codes(got)).toEqual([[3, 'parentEmail', 'PARENT_ACCOUNT_CLOSED', false]]);
});

it('how they are related, as a school writes it', () => {
  expect(['mom', 'Mère', 'Biological Mother', 'DAD', 'Father (custody)', 'legal guardian', 'Grandmother', 'Step-father', 'Aunt', 'n/a', ''].map(relationOf))
    .toEqual(['Mother', 'Mother', 'Mother', 'Father', 'Father', 'Guardian', 'Grandparent', 'Step-father', 'Aunt', null, null]);
});
