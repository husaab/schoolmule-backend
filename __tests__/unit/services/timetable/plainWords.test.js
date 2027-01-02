// Unit: the reader's words with no em dashes (services/timetable/ai/plainWords.js).

const { withoutEmDashes, plainReading } = require('../../../../services/timetable/ai/plainWords');

describe('withoutEmDashes', () => {
  it('ends a sentence before a capital letter, and is a comma otherwise', () => {
    expect(withoutEmDashes('Not a lesson \u2014 Clubs run after school')).toBe('Not a lesson. Clubs run after school');
    expect(withoutEmDashes("Assemblies rotate \u2014 we can't place them yet")).toBe("Assemblies rotate, we can't place them yet");
    expect(withoutEmDashes('Math\u2014twice a week')).toBe('Math, twice a week');
    expect(withoutEmDashes('Done. \u2014 Next one')).toBe('Done. Next one');
    expect(withoutEmDashes('Too many, \u2014 sorry')).toBe('Too many, sorry');
  });

  it('keeps a range a range, and drops one at either end', () => {
    expect(withoutEmDashes('Periods 3\u20145 on Monday')).toBe('Periods 3-5 on Monday');
    expect(withoutEmDashes('\u2014 We kept this as a preference \u2014')).toBe('We kept this as a preference');
  });

  it('leaves words with none, en dashes and anything that is not words alone', () => {
    expect(withoutEmDashes('8:30\u201315:00 on Fridays')).toBe('8:30\u201315:00 on Fridays');
    expect(withoutEmDashes('Plain words.')).toBe('Plain words.');
    expect(withoutEmDashes(undefined)).toBeUndefined();
    expect(withoutEmDashes(42)).toBe(42);
  });
});

describe('plainReading', () => {
  it('makes the questions, their answers, the assumptions, the notes and the summary plain; quotes and the setup stay', () => {
    const setup = { groups: [{ id: 'g', name: 'Grade 4 \u2014 Gold' }] };
    const result = {
      setup,
      questions: [{ id: 'q1', text: 'Is Grade 4 \u2014 Gold the same class as Grade 4 Gold?', options: [{ label: 'Yes \u2014 merge them', patch: [] }] }],
      assumptions: [{ ruleId: 'r1', text: 'We assumed this \u2014 change it if not' }],
      unhandled: [{ quote: 'Assembly \u2014 every other Friday', reason: 'It rotates \u2014 We can\u2019t place it' }],
      quickCheck: { ok: true },
      summary: 'We found 1 class \u2014 and 2 teachers.',
    };
    const out = plainReading(result);
    expect(out.questions).toEqual([{ id: 'q1', text: 'Is Grade 4. Gold the same class as Grade 4 Gold?', options: [{ label: 'Yes, merge them', patch: [] }] }]);
    expect(out.assumptions).toEqual([{ ruleId: 'r1', text: 'We assumed this, change it if not' }]);
    expect(out.unhandled).toEqual([{ quote: 'Assembly \u2014 every other Friday', reason: 'It rotates. We can\u2019t place it' }]);
    expect(out.summary).toBe('We found 1 class, and 2 teachers.');
    expect(out.setup).toBe(setup);
    expect(out.quickCheck).toEqual({ ok: true });
  });
});
