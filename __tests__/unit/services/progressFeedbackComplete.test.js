// Progress report feedback with every field filled in
// (services/reportComments/complete.js): a partial entry is refused, a full
// one and a cleared one are not.

const { missingFields, incomplete, incompleteMessage, requiredFields } = require('../../../services/reportComments/complete');
const { validateRequired } = require('../../../services/reportComments/rules');

const full = { coreStandards: 'Meeting Common Core Standards', workHabit: 'G', behavior: 'E', comment: 'A steady term.' };

describe('progress feedback: every field', () => {
  it('asks for the four fields, or a rating and the comment in a goals-and-comment class', () => {
    expect(requiredFields(false)).toEqual(['coreStandards', 'workHabit', 'behavior', 'comment']);
    expect(requiredFields(true)).toEqual(['workHabit', 'comment']);
  });

  it('names the fields an entry leaves blank', () => {
    expect(missingFields(full, false)).toEqual([]);
    expect(missingFields({ ...full, behavior: '' }, false)).toEqual(['behavior']);
    expect(missingFields({ workHabit: 'G' }, false)).toEqual(['coreStandards', 'behavior', 'comment']);
  });

  it('reads blank text, null, a missing field and a comment of only spaces as not filled in', () => {
    expect(missingFields({ ...full, coreStandards: '   ', workHabit: null, behavior: undefined, comment: ' \n ' }, false))
      .toEqual(['coreStandards', 'workHabit', 'behavior', 'comment']);
  });

  it('is incomplete with some fields filled in and some not', () => {
    expect(incomplete({ ...full, comment: '' }, false)).toBe(true);
    expect(incomplete({ coreStandards: full.coreStandards }, false)).toBe(true);
  });

  it('is not incomplete when everything is filled in, or everything is cleared', () => {
    expect(incomplete(full, false)).toBe(false);
    expect(incomplete({ coreStandards: '', workHabit: '', behavior: '', comment: '' }, false)).toBe(false);
    expect(incomplete({}, false)).toBe(false);
  });

  it('ignores the fields a goals-and-comment class does not ask for', () => {
    expect(incomplete({ workHabit: 'E', comment: 'Prays on time.' }, true)).toBe(false);
    expect(incomplete({ workHabit: 'E' }, true)).toBe(true);
    expect(incomplete({ coreStandards: full.coreStandards }, true)).toBe(false);
  });

  it('words the refusal for the class', () => {
    expect(incompleteMessage(false)).toMatch(/Core Standards, Work Habits, Behavior and the comment/);
    expect(incompleteMessage(true)).toMatch(/rating and write the comment/);
  });
});

describe('progress feedback: the setting', () => {
  it('takes true or false for progress reports', () => {
    expect(validateRequired({ progressReport: true })).toEqual({ value: { progressReport: true } });
    expect(validateRequired({ progressReport: false })).toEqual({ value: { progressReport: false } });
  });

  it('refuses anything else', () => {
    for (const bad of [null, [], {}, { progressReport: 'true' }, { progressReport: 1 }]) {
      expect(validateRequired(bad).error).toMatch(/progressReport as true or false/);
    }
  });
});
