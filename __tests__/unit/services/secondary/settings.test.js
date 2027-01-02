const mockQuery = jest.fn();
jest.mock('../../../../config/database', () => ({ query: (...a) => mockQuery(...a), connect: jest.fn() }));
const s = require('../../../../services/secondary/settings');
const authority = require('../../../../services/secondary/creditAuthority');

const ON = { enabled: true, topGrade: '10' };
const missing = Object.assign(new Error('no table'), { code: '42P01' });
beforeEach(() => mockQuery.mockReset());

describe('secondary settings', () => {
  it('a JK to 8 grade never asks the database', async () => {
    for (const g of ['JK', 'SK', '1', 8, null, undefined]) await s.assertGrade('X', g);
    expect(mockQuery).not.toHaveBeenCalled();
  });
  it('reads as off without the table, so a server ahead of its migration works as before', async () => {
    mockQuery.mockRejectedValue(missing);
    expect(await s.settingsOf('X')).toEqual(s.OFF);
    expect(await authority.sessionView('X')).toBeNull();
    expect(await authority.forObserve()).toBeNull();
    await expect(s.assertGrade('X', '9')).rejects.toMatchObject({ status: 400, code: 'GRADE_NOT_OFFERED' });
  });
  it('knows a school\'s grades', () => {
    expect(s.gradesOf(s.OFF).at(-1)).toBe('8');
    expect(s.gradesOf(ON).slice(-3)).toEqual(['8', '9', '10']);
    expect(s.gradeProblem(ON, '10')).toBeNull();
    expect(s.gradeProblem(ON, 11)).toMatch(/up to Grade 10/);
    expect(s.gradeProblem(s.OFF, '9')).toMatch(/turn them on/);
  });
  it('a period counts on both its end days', () => {
    const p = [{ grantedOn: '2024-09-01', endedOn: '2025-06-30' }];
    expect(['2024-08-31', '2024-09-01', '2025-06-30', '2025-07-01'].map((d) => authority.covers(p, d))).toEqual([false, true, true, false]);
  });
});
