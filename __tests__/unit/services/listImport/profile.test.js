// What a column holds, for the admin's screen, the heading rules and judging
// the model's answer. Made-up people only.
const { profileColumn, typeOf, flat, isDetail } = require('../../../../services/listImport/profile');

const repeated = (n, list) => Array.from({ length: n }, (_, i) => list[i % list.length]);

describe('typeOf', () => {
  it.each([
    ['amina@example.test', 'email'], ['a@example.test; b@example.test', 'email'], ['416-555-0100', 'phone'], ['(416) 555-0100 x12', 'phone'], ['4165550100', 'phone'],
    ['555-0100', 'phone'], ['416-555-0100 / 647-555-0101', 'phone'], ['2016-05-01', 'date'], ['1.5.2016', 'date'], ['10.5.2016', 'date'], ['May 1, 2016', 'date'], ['20160501', 'date'],
    ['M5V 2T6', 'postal_code'], ['m5v2t6', 'postal_code'], ['4', 'number'], ['1234-567-890', 'number'], ['1234-567-890-AB', 'number'], ['123456789', 'number'],
    ['Gr. 4', 'text'], ['12 Test St', 'text'], ['JK', 'text'], ['Amina Test', 'text'], ['May Test', 'text'], ['call 416-555-0100', 'text'],
    ['٤١٦', 'text'], ['４１６-５５５-０１００', 'phone'], ['416\u2011555\u20110100', 'phone'],
  ])('%s is %s', (value, type) => expect(typeOf(value)).toBe(type));
});

describe('a column', () => {
  it('is what most of it is, with how much is filled in', () => {
    expect(profileColumn(['416-555-0100', '416-555-0101', 'none', ''])).toEqual({ type: 'phone', filled: 3, distinct: 3 });
    expect(profileColumn(['', '  ', null, undefined])).toEqual({ type: 'text', filled: 0, distinct: 0 });
    expect(profileColumn(['Amina Test', 'Yusuf Test', 'Amina  Test'])).toEqual({ type: 'text', filled: 3, distinct: 2 });
  });

  it.each([
    ['grade', ['Gr. 4', 'Grade Four', '4A', 'JK', 'Sr. K', '10', '3e année', 'JK/SK', '3/4', 'Kindergarten', 'Grade 4 Boys', 'Nursery']], ['grade', ['1', '2', '3']],
    ['gender', ['M', 'F']], ['gender', ['F', 'G']], ['gender', ['Garçon', 'Fille']], ['salutation', ['Ms.', 'Mr.', 'Dr']],
    ['role', ['Teacher', 'Principal', 'Grade 4 Teacher', 'Office Secretary', 'Custodian', 'Early Childhood Educator (ECE)']],
    ['subject', ['Math', 'Qur’an', 'Islamic Studies', 'Health & Physical Education', 'Math 4A', 'Core French', 'Science 5']],
  ])('holds %s: %s', (holds, list) => expect(profileColumn(repeated(30, list))).toMatchObject({ holds }));

  it('holds nothing in particular', () => {
    expect(profileColumn(repeated(30, ['A', 'B', 'B1', 'Blue'])).holds).toBe('code');
    for (const list of [['Amina Test', 'Yusuf Test'], ['Owls', 'Bears'], ['Ms. Haddad', 'Mr. Khalil'], ['asthma', 'peanuts'], ['12', '85', '90', '77']]) expect(profileColumn(repeated(30, list)).holds).toBeUndefined();
    expect(profileColumn(repeated(30, ['4', '5', 'Owls', 'Bears'])).holds).toBeUndefined(); // half of it
    expect(profileColumn(Array.from({ length: 100 }, (_, i) => `Grade 4 ${'abcdefghij'[i % 10]}${'abcdefghij'[Math.floor(i / 10)]}`)).holds).toBeUndefined();
  });

  it('long numbers are said to be long', () => {
    expect(profileColumn(['1234-567-890', '1234567890', '123 456 789'])).toMatchObject({ type: 'number', long: true });
    expect(profileColumn(['4', '5', '12'])).not.toHaveProperty('long');
  });
});

it('a detail of somebody is told from a word, whatever digits or dashes it is written with', () => {
  for (const text of ['a@example.test', '416-555-0100', '٤١٦٥٥٥٠١٠٠', '４１６-５５５-０１００', '416 . 555 . 0100', '2016-05-01', '3rd of March 2015', 'M5V 2T6', 'x'.repeat(300)]) expect(isDetail(flat(text))).toBe(true);
  for (const text of ['Grade 4', 'Parent 1 Phone', 'Room 12', 'Amina Test', 'March']) expect(isDetail(flat(text))).toBe(false);
});
