// The backend's copy of the web's rule sentence (schoolmule
// src/lib/timetable/rules.ts ruleSentence): the cases of the web's own
// rules.test.ts, word for word, on the same made-up school.

const { ruleSentence, ruleCardText } = require('../../../../services/timetable/ruleSentence');

const ranges = [{ startMin: 510, endMin: 900 }];
const breaks = [
  { id: 'recess', label: 'Recess', startMin: 590, endMin: 605 },
  { id: 'lunch', label: 'Lunch', startMin: 685, endMin: 725 },
  { id: 'pm-recess', label: 'Afternoon recess', startMin: 805, endMin: 820 },
];

// The web's mapleSetup (src/test/timetableFixtures.ts) plus its test's two extra subjects.
const setup = () => ({
  version: 1,
  template: 'school',
  defaultMinutes: 40,
  days: [
    { id: 'mon', label: 'Monday', iso: 1, ranges, breaks },
    { id: 'tue', label: 'Tuesday', iso: 2, ranges, breaks },
  ],
  groups: [{ id: 'g4', name: 'Grade 4' }, { id: 'g5', name: 'Grade 5' }],
  people: [{ id: 't1', name: 'Test Teacher' }, { id: 't2', name: 'Other Teacher' }],
  places: [{ id: 'gym', name: 'Gym' }],
  activities: [
    { id: 'math', name: 'Math', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 2 },
    { id: 'pe', name: 'PE', groupIds: ['g4', 'g5'], peopleIds: ['t2'], placeId: 'gym', perWeek: 1 },
    { id: 'math5', name: 'Math', groupIds: ['g5'], peopleIds: ['t1'], perWeek: 2 },
    { id: 'art', name: 'Art', groupIds: ['g5'], peopleIds: ['t2'], perWeek: 1 },
  ],
  rules: [],
});

const rule = (over) => ({ id: 'r1', kind: 'window', strength: 'must', target: {}, params: {}, source: { quote: '' }, text: '', ...over });

describe('ruleSentence', () => {
  it('names the people and places a lesson rule is narrowed to', () => {
    const s = setup();
    const morning = { mode: 'only', windows: [{ startMin: 510, endMin: 685 }] };
    expect(ruleSentence(rule({ target: { activityIds: ['pe'], groupIds: ['g4'], peopleIds: ['t2'], placeIds: ['gym'] }, params: morning }), s))
      .toBe('PE for Grade 4 with Other Teacher in Gym: only from 8:30 to 11:25');
    expect(ruleSentence(rule({ kind: 'avoid_after', target: { placeIds: ['gym'] }, params: { breakId: 'lunch' } }), s))
      .toBe('Lessons in Gym: not right after Lunch');
  });

  it('says when lessons can happen', () => {
    const s = setup();
    expect(ruleSentence(rule({ target: { activityIds: ['math'] }, params: { mode: 'only', windows: [{ startMin: 510, endMin: 685 }] } }), s))
      .toBe('Math: only from 8:30 to 11:25');
    expect(ruleSentence(rule({
      target: { activityIds: ['pe'], groupIds: ['g5'] },
      params: { mode: 'never', windows: [{ dayId: 'tue', startMin: 510, endMin: 900 }] },
    }), s)).toBe('PE for Grade 5: never on Tuesday');
    expect(ruleSentence(rule({ params: { mode: 'only', windows: [] } }), s)).toBe('Every lesson: only at times still to pick');
  });

  it('says when someone is available, naming a whole day as just the day', () => {
    const s = setup();
    expect(ruleSentence(rule({
      kind: 'availability', target: { peopleIds: ['t2'] },
      params: { mode: 'never', windows: [{ dayId: 'mon', startMin: 510, endMin: 900 }] },
    }), s)).toBe('Other Teacher: not available on Monday');
    expect(ruleSentence(rule({
      kind: 'availability', target: { peopleIds: ['t1'] },
      params: { mode: 'only', windows: [{ dayId: 'mon', startMin: 510, endMin: 685 }, { dayId: 'tue', startMin: 510, endMin: 685 }] },
    }), s)).toBe('Test Teacher: only available on Monday from 8:30 to 11:25 or on Tuesday from 8:30 to 11:25');
  });

  it('says how lessons spread over the week', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['math'] }, params: { maxPerDay: 1, notConsecutiveDays: true } }), s))
      .toBe('Math: at most 1 a day, not on days in a row');
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['math'] }, params: { maxDaysWithRepeats: 2 } }), s))
      .toBe('Math: more than 1 a day on at most 2 days');
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['math'] }, params: { maxDaysWithRepeats: 1 } }), s))
      .toBe('Math: more than 1 a day on at most 1 day');
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['math'] }, params: {} }), s)).toBe('Math: spread over the week');
  });

  it('says how many in a row, and who for', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'consecutive', params: { maxInRow: 3 } }), s)).toBe('Everyone: no more than 3 in a row');
    expect(ruleSentence(rule({ kind: 'consecutive', target: { peopleIds: ['t1'], groupIds: ['g4'] }, params: { maxInRow: 3 } }), s))
      .toBe('Test Teacher and Grade 4: no more than 3 in a row');
    expect(ruleSentence(rule({ kind: 'consecutive', target: { peopleIds: ['t1'] }, params: { maxInRow: 2, breakMinutes: 15 } }), s))
      .toBe('Test Teacher: no more than 2 in a row, a 15-minute gap starts a new run');
    expect(ruleSentence(rule({ kind: 'consecutive', target: { peopleIds: ['t1'] }, params: { maxInRow: 2, breakMinutes: 10 } }), s))
      .toBe('Test Teacher: no more than 2 in a row');
  });

  it('says the most per day or week, and spares', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'load', target: { peopleIds: ['t1'] }, params: { maxPerDay: 5, maxPerWeek: 20, maxDaysPerWeek: 4 } }), s))
      .toBe('Test Teacher: at most 5 a day, at most 20 a week, on at most 4 days a week');
    expect(ruleSentence(rule({ kind: 'load', target: { peopleIds: ['t1'] }, params: { maxSparesPerDay: 1 } }), s))
      .toBe('Test Teacher: at most 1 spare a day');
    expect(ruleSentence(rule({ kind: 'load', target: { peopleIds: ['t1'] }, params: { maxSparesPerDay: 2 } }), s))
      .toBe('Test Teacher: at most 2 spares a day');
    expect(ruleSentence(rule({ kind: 'load', target: { peopleIds: ['t1'] }, params: { maxSparesPerDay: 0 } }), s))
      .toBe('Test Teacher: no spares in the day');
    expect(ruleSentence(rule({ kind: 'load', target: { groupIds: ['g4'] }, params: { maxPerDay: 1 } }), s))
      .toBe('Grade 4: at most 1 a day');
    expect(ruleSentence(rule({ kind: 'load', target: { groupIds: ['g4'] }, params: { maxDaysPerWeek: 1 } }), s))
      .toBe('Grade 4: on at most 1 day a week');
  });

  it('says same time, order and after a break', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'same_time', target: { activityIds: ['math'] } }), s)).toBe('Math: at the same time each day');
    expect(ruleSentence(rule({ kind: 'order', target: { activityIds: ['pe'] }, params: { beforeActivityIds: ['math'] } }), s))
      .toBe('PE: after Math on the same day');
    expect(ruleSentence(rule({ kind: 'order', target: { activityIds: ['pe'] }, params: { beforeActivityIds: [] } }), s))
      .toBe('PE: after another lesson on the same day');
    expect(ruleSentence(rule({ kind: 'avoid_after', target: { activityIds: ['math'] }, params: { breakId: 'lunch' } }), s))
      .toBe('Math: not right after Lunch');
  });

  it('names a subject once even when several classes have it, and lists three as "a, b and c"', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'same_time', target: { activityIds: ['math', 'math5'] } }), s)).toBe('Math: at the same time each day');
    expect(ruleSentence(rule({ kind: 'same_time', target: { activityIds: ['math', 'pe', 'art'] } }), s))
      .toBe('Math, PE and Art: at the same time each day');
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['math'], groupIds: ['g4'] }, params: { maxPerDay: 1 } }), s))
      .toBe('Math for Grade 4: at most 1 a day');
  });

  it('skips ids that are gone, and says "Every lesson" when nothing is left', () => {
    const s = setup();
    expect(ruleSentence(rule({ kind: 'spread', target: { activityIds: ['nope'] }, params: { maxPerDay: 1 } }), s))
      .toBe('Every lesson: at most 1 a day');
  });

  it('never writes an em dash', () => {
    const s = setup();
    for (const kind of ['window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order', 'avoid_after']) {
      expect(ruleSentence(rule({ kind }), s)).not.toMatch(/\u2014/);
    }
  });
});

describe('ruleCardText', () => {
  it("uses the rule's own text, and falls back to the sentence", () => {
    const s = setup();
    expect(ruleCardText(rule({ kind: 'same_time', target: { activityIds: ['math'] }, text: 'Quran first thing' }), s)).toBe('Quran first thing');
    expect(ruleCardText(rule({ kind: 'same_time', target: { activityIds: ['math'] }, text: '  ' }), s)).toBe('Math: at the same time each day');
    expect(ruleCardText(rule({ kind: 'same_time', target: { activityIds: ['math'] }, text: null }), s)).toBe('Math: at the same time each day');
  });
});
