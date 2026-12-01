// services/staffDirectory: what a linked directory entry shows.
const { assignmentsOf, homeroomOf, autoRole, toEntry, toAccount } = require('../../../services/staffDirectory');

describe('staff directory shaping', () => {
  it('lists each grade and subject once, kindergarten first, then by grade and subject', () => {
    expect(assignmentsOf([
      { grade: '4', subject: 'Math' }, { grade: 'SK', subject: 'Arabic' }, { grade: '10', subject: 'x' },
      { grade: '4', subject: ' math ' }, { grade: '4', subject: 'Art' }, { grade: 'JK', subject: 'Quran' }, { grade: '3', subject: '' },
    ])).toEqual(['JK Quran', 'SK Arabic', 'Grade 4 Art', 'Grade 4 Math', 'Grade 10 x']);
    expect(assignmentsOf('[{"grade":"2","subject":"Science"}]')).toEqual(['Grade 2 Science']);
    expect(assignmentsOf(null)).toEqual([]);
  });

  it('joins homeroom grades in order, or null for none', () => {
    expect(homeroomOf(['5', 'SK', '5'])).toBe('SK, 5');
    expect(homeroomOf([])).toBeNull();
  });

  it('works out a role: the title, Administrator, a one-homeroom teacher, or Teacher', () => {
    expect(autoRole({ accountRole: 'ADMIN', staffTitle: ' Principal ', homeroomGrades: [] })).toBe('Principal');
    expect(autoRole({ accountRole: 'ADMIN', staffTitle: null, homeroomGrades: [] })).toBe('Administrator');
    expect(autoRole({ accountRole: 'TEACHER', homeroomGrades: ['SK'] })).toBe('SK Teacher');
    expect(autoRole({ accountRole: 'TEACHER', homeroomGrades: ['4'] })).toBe('Grade 4 Teacher');
    expect(autoRole({ accountRole: 'TEACHER', homeroomGrades: ['4', '5'] })).toBe('Teacher');
  });

  it('a linked entry follows the account; a typed-in one shows what was stored', () => {
    const base = {
      staff_id: 's1', school: 'X', full_name: 'Old', staff_role: null, teaching_assignments: ['Old class'], homeroom_grade: '1',
      email: 'old@example.test', phone: '555-0100', created_at: 'now',
    };
    const linked = toEntry({
      ...base, user_id: 'u1', account_name: 'Ms. Test Teacher', account_email: 'teacher@example.test', account_role: 'TEACHER',
      account_classes: [{ grade: '2', subject: 'Math' }], account_homeroom: ['2'], account_inactive: false,
    });
    expect(linked).toMatchObject({
      fullName: 'Ms. Test Teacher', email: 'teacher@example.test', teachingAssignments: ['Grade 2 Math'], homeroomGrade: '2',
      staffRole: 'Grade 2 Teacher', roleIsAuto: true, phone: '555-0100', userId: 'u1', accountInactive: false,
    });
    expect(toEntry({ ...base, staff_role: 'Lead', user_id: 'u1', account_name: 'T', account_role: 'TEACHER' })).toMatchObject({ staffRole: 'Lead', roleIsAuto: false });
    expect(toEntry({ ...base, staff_role: 'Teacher', user_id: null })).toMatchObject({
      fullName: 'Old', teachingAssignments: ['Old class'], userId: null, roleIsAuto: false, accountInactive: false,
    });
  });

  it('offers an email-matched entry only while the account has none linked', () => {
    const row = { user_id: 'u1', account_name: 'T', account_email: 't@example.test', account_role: 'TEACHER', email_staff_id: 's9' };
    expect(toAccount(row)).toMatchObject({ emailStaffId: 's9', linkedStaffId: null });
    expect(toAccount({ ...row, linked_staff_id: 's1' })).toMatchObject({ emailStaffId: null, linkedStaffId: 's1' });
  });
});
