const db = require('../../../__mocks__/config/database');
const nameCache = require('../../../../services/schools/nameCache');
const { getSchoolName } = require('../../../../utils/schoolUtils');

const rows = (...pairs) => ({ rows: pairs.map(([code, name]) => ({ code, name })) });

describe('school names', () => {
  afterEach(() => nameCache.clear());

  it('come from the cache once the school is in it', () => {
    nameCache.set('MAPLEGROVE', 'Maple Grove Academy');
    expect(nameCache.lookup('MAPLEGROVE')).toBe('Maple Grove Academy');
    expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove Academy');
    nameCache.set('MAPLEGROVE', 'Maple Grove School');
    expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove School');
  });

  it('fall back to the built-in names, then to the code, when the cache is empty', () => {
    expect(nameCache.lookup('PLAYGROUND')).toBeUndefined();
    expect(getSchoolName('PLAYGROUND')).toBe('Playground School');
    expect(getSchoolName('MAPLE_GROVE')).toBe('Maple Grove');
    expect(getSchoolName('MAPLEGROVE')).toBe('Maplegrove');
  });

  it("the school's own name wins over the built-in one", () => {
    nameCache.set('PLAYGROUND', 'Birch Hill School');
    expect(getSchoolName('PLAYGROUND')).toBe('Birch Hill School');
  });

  it('a deleted school is forgotten, even by a refresh that had already read it', async () => {
    let answer;
    nameCache.set('MAPLEGROVE', 'Maple Grove Academy');
    db.query.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
    const reading = nameCache.warm();
    nameCache.remove('MAPLEGROVE');
    answer(rows(['MAPLEGROVE', 'Maple Grove Academy']));
    await reading;
    expect(nameCache.lookup('MAPLEGROVE')).toBeUndefined();
  });

  describe('warm', () => {
    it('loads every school, and forgets one that is gone', async () => {
      nameCache.set('OLDSCHOOL', 'Old School');
      db.query.mockResolvedValueOnce(rows(['MAPLEGROVE', 'Maple Grove Academy'], ['BIRCHHILL', 'Birch Hill School']));
      await nameCache.warm();
      expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove Academy');
      expect(getSchoolName('BIRCHHILL')).toBe('Birch Hill School');
      expect(nameCache.lookup('OLDSCHOOL')).toBeUndefined();
    });

    it('keeps the names it has when the database is away', async () => {
      nameCache.set('MAPLEGROVE', 'Maple Grove Academy');
      db.query.mockRejectedValueOnce(new Error('connection refused'));
      await expect(nameCache.warm()).resolves.toBeUndefined();
      expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove Academy');
    });

    it('never puts back what was read before a school was made or renamed', async () => {
      let answer;
      db.query.mockImplementationOnce(() => new Promise((resolve) => { answer = resolve; }));
      const reading = nameCache.warm();
      nameCache.set('BIRCHHILL', 'Birch Hill School');
      nameCache.set('MAPLEGROVE', 'Maple Grove School');
      answer(rows(['MAPLEGROVE', 'Maple Grove Academy']));
      await reading;
      expect(getSchoolName('BIRCHHILL')).toBe('Birch Hill School');
      expect(getSchoolName('MAPLEGROVE')).toBe('Maple Grove School');
    });
  });

  it('start does nothing under Jest: no query and no timer', () => {
    const timers = jest.spyOn(global, 'setInterval');
    nameCache.start();
    expect(db.query).not.toHaveBeenCalled();
    expect(timers).not.toHaveBeenCalled();
    timers.mockRestore();
  });
});
