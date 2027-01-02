// Unit: ids from names, and names that appear twice.

const { slugId, takenIds, findDuplicateNames } = require('../../../../services/timetable/names');
const { mapleSetup, k8Setup } = require('./setupFixtures');

describe('slugId', () => {
  // The same cases as the web's src/lib/timetable/edits.test.ts, so both sides make the same ids.
  it('turns a name into an id, and counts up past ids that are taken', () => {
    expect(slugId("Mr. O'Neil", new Set())).toBe('mr-o-neil');
    expect(slugId("Mr. O'Neil", new Set(['mr-o-neil']))).toBe('mr-o-neil-2');
    expect(slugId("Mr. O'Neil", new Set(['mr-o-neil', 'mr-o-neil-2']))).toBe('mr-o-neil-3');
    expect(slugId('Élodie Brûlé', new Set())).toBe('elodie-brule');
    expect(slugId('!!!', new Set())).toBe('item');
    expect(slugId('', new Set(['rule']), 'rule')).toBe('rule-2');
  });

  it('is stable and does not add to the taken set', () => {
    const taken = new Set(['mr-o-neil']);
    const first = slugId("Mr. O'Neil", taken);
    const second = slugId("Mr. O'Neil", taken);
    expect(first).toBe('mr-o-neil-2');
    expect(second).toBe(first);
    expect([...taken]).toEqual(['mr-o-neil']);
  });

  it('keeps ids unique when the caller adds each new one to the set', () => {
    const taken = new Set();
    const ids = ['Ms. Khan', 'Ms Khan', 'ms. khan'].map((name) => {
      const id = slugId(name, taken);
      taken.add(id);
      return id;
    });
    expect(ids).toEqual(['ms-khan', 'ms-khan-2', 'ms-khan-3']);
  });

  it('cuts long names to 40 characters without a trailing dash', () => {
    const id = slugId('The Very Long Name Of A Subject That Goes On And On', new Set());
    expect(id.length).toBeLessThanOrEqual(40);
    expect(id.endsWith('-')).toBe(false);
    expect(id).toBe('the-very-long-name-of-a-subject-that-goe');
  });
});

describe('takenIds', () => {
  it('collects every id in the setup: days, breaks, groups, people, places, activities and rules', () => {
    const setup = mapleSetup();
    setup.rules.push({ id: 'r1', kind: 'same_time', strength: 'must', target: { activityIds: ['math'] }, params: {}, source: { quote: '' }, text: '' });
    const ids = takenIds(setup);
    for (const id of ['mon', 'tue', 'recess', 'lunch', 'pm-recess', 'g4', 'g5', 't1', 't2', 'gym', 'math', 'pe', 'r1']) {
      expect(ids.has(id)).toBe(true);
    }
  });
});

describe('findDuplicateNames', () => {
  it('finds two people called "Ms. Khan", even in different roles', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 'ms-khan', name: 'Ms. Khan', role: 'Math' }, { id: 'ms-khan-2', name: 'Ms. Khan', role: 'Art' });
    expect(findDuplicateNames(setup)).toEqual([{ list: 'people', name: 'Ms. Khan', ids: ['ms-khan', 'ms-khan-2'] }]);
  });

  it('matches names that differ only in case, dots, spaces or accents', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 'a', name: 'Ms. Khan' }, { id: 'b', name: 'ms  khan' }, { id: 'c', name: 'Ms. Khân' });
    expect(findDuplicateNames(setup)).toEqual([{ list: 'people', name: 'Ms. Khan', ids: ['a', 'b', 'c'] }]);
  });

  it('finds two people with the same Arabic name, with or without vowel marks', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 'p1', name: 'محمد' }, { id: 'p2', name: 'مُحَمَّد' }, { id: 'p3', name: 'أحمد' });
    expect(findDuplicateNames(setup)).toEqual([{ list: 'people', name: 'محمد', ids: ['p1', 'p2'] }]);
  });

  it('finds two people with the same Chinese name, and keeps different ones apart', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 'p1', name: '王老师' }, { id: 'p2', name: '李老师' }, { id: 'p3', name: ' 王老师。' });
    expect(findDuplicateNames(setup)).toEqual([{ list: 'people', name: '王老师', ids: ['p1', 'p3'] }]);
  });

  it('still ignores punctuation, so a name made of it is no name', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 'p1', name: '...' }, { id: 'p2', name: '(-)' });
    expect(findDuplicateNames(setup)).toEqual([]);
  });

  it('checks groups and places too', () => {
    const setup = mapleSetup();
    setup.groups.push({ id: 'g4b', name: 'Grade 4' });
    setup.places.push({ id: 'gym-2', name: 'gym' });
    expect(findDuplicateNames(setup)).toEqual([
      { list: 'groups', name: 'Grade 4', ids: ['g4', 'g4b'] },
      { list: 'places', name: 'Gym', ids: ['gym', 'gym-2'] },
    ]);
  });

  it('does not report a subject taught to many classes, or a subject that shares a name with a person', () => {
    const setup = k8Setup();
    setup.people.push({ id: 'art-person', name: 'Math' });
    expect(findDuplicateNames(setup)).toEqual([]);
  });
});
