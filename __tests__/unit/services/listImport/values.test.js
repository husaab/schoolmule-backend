// Reading grades, genders, roles and names as schools write them. Made-up people only.
const { readGrade, readGender, readRole, readPersonName } = require('../../../../services/listImport/values');

describe('readGrade', () => {
  it.each([
    ['4', '4', null], ['Gr. 4', '4', null], ['Gr4', '4', null], ['Grade Four', '4', null], ['fourth grade', '4', null], ['4th', '4', null], ['4th Grade', '4', null], ['04', '4', null], ['4.0', '4', null],
    ['4A', '4', 'A'], ['4-b', '4', 'B'], ['Grade 4 (A)', '4', 'A'], ['Gr. 4 - Section C', '4', 'C'], ['Grade 4 Boys', '4', 'Boys'], ['5 Girls', '5', 'Girls'], ['Year 2', '2', null], ['G8', '8', null],
    ['JK', 'JK', null], ['jk', 'JK', null], ['Junior Kindergarten', 'JK', null], ['Jr. Kindergarten', 'JK', null], ['JK-A', 'JK', 'A'], ['JKA', 'JK', 'A'], ['SKB', 'SK', 'B'], ['KG1', 'JK', null], ['Grade JK', 'JK', null],
    ['SK', 'SK', null], ['Senior K', 'SK', null], ['SK B', 'SK', 'B'], ['KG 2', 'SK', null], ['1re année', '1', null], ['2e', '2', null],
  ])('%s is grade %s, section %s', (raw, grade, section) => expect(readGrade(raw)).toEqual({ grade, section, outside: false }));

  it.each([['9', '9', null], ['Grade 10', '10', null], ['Gr. 12', '12', null], ['11B', '11', 'B'], ['Grade Nine', '9', null]])('%s is a high school grade', (raw, grade, section) => {
    expect(readGrade(raw)).toEqual({ grade, section, outside: false });
  });

  it.each(['Pre-K', 'Preschool', 'Toddler', 'nursery'])('%s is a grade SchoolMule does not cover', (raw) => {
    expect(readGrade(raw)).toMatchObject({ grade: null, outside: true });
  });

  // Never guessed: a split class, a bare Kindergarten, a date, a phone number.
  it.each(['', null, undefined, '4/5', '4-5', 'JK/SK', 'Kindergarten', 'K', '13', '0', '2016', '2016-05-01', '416-555-0100', 'Amina Test', '4 boxes', 'Oneida', 'Teneisha', 'Grade', 'Grade 4/5'])('%s is not read as a grade', (raw) => {
    expect(readGrade(raw)).toEqual({ grade: null, section: null, outside: false });
  });
});

it('readGender', () => {
  for (const v of ['F', 'female', ' Girl ', 'Fille']) expect(readGender(v)).toBe('female');
  for (const v of ['M', 'Male', 'boy', 'Garçon', 'B', 'M.']) expect(readGender(v)).toBe('male');
  for (const v of ['X', '', null, 'n/a', 'Grade 4', 'Mme', 'G']) expect(readGender(v)).toBe(null);
  // Girl beside B, garçon beside F.
  expect(['B', 'G'].map((v, _i, all) => readGender(v, all))).toEqual(['male', 'female']);
  expect(['F', 'G'].map((v, _i, all) => readGender(v, all))).toEqual(['female', 'male']);
  expect(readGender('G', ['F', 'B', 'G'])).toBe(null);
});

it('readRole gives a full admin account only for a title that says so', () => {
  for (const v of ['Admin', 'Administrator', 'Principal', 'Vice Principal', 'Vice-Principal', 'VP', 'Head of School', 'Director', 'Principal / Teacher']) expect(readRole(v)).toBe('ADMIN');
  for (const v of ['Teacher', 'Homeroom Teacher', 'ECE', 'EA', 'Educational Assistant', 'Enseignante']) expect(readRole(v)).toBe('TEACHER');
  for (const v of ['Secretary', 'Office', 'Registrar', 'Custodian', 'Admin Assistant', 'Administrative Assistant', '', 'Board Director of Music Night']) expect(readRole(v)).toBe(null);
});

it('readPersonName', () => {
  for (const comma of [',', '،', '，', '、']) expect(readPersonName(`Test${comma} Amina`)).toEqual({ firstName: 'Amina', lastName: 'Test', name: 'Amina Test' });
  // On a list written last name first, only what has no comma is turned round.
  const read = (raw) => { const { firstName, lastName } = readPersonName(raw, 'last_first'); return [firstName, lastName]; };
  expect(['Khan Amina', 'Test, Amina', 'Al Haddad Sara Lina', 'van der Test Jan', 'Abu Sara', 'Madonna', 'A, B, C'].map(read)).toEqual([
    ['Amina', 'Khan'], ['Amina', 'Test'], ['Sara Lina', 'Al Haddad'], ['Jan', 'van der Test'], ['Sara', 'Abu'], ['Madonna', ''], ['A, B,', 'C'],
  ]);
  expect(readPersonName('  Amina  Layla Test ')).toMatchObject({ firstName: 'Amina Layla', lastName: 'Test', name: 'Amina Layla Test' });
  expect(readPersonName('Amina')).toMatchObject({ firstName: 'Amina', lastName: '', name: 'Amina' });
  expect(readPersonName(null)).toMatchObject({ firstName: '', lastName: '', name: '' });
});
