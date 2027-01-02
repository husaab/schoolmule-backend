// Unit: the reader's answers compose. A person may answer the questions in
// any order; each answer's patch was made for the setup the read returned, so
// it is rebased (rebasePatch) onto the setup as earlier answers left it. Every
// order of every pair of answers must give a setup that validates, or retire
// the later answer (rebasePatch gives null when what it names is gone).

const { readSchool } = require('../../../../services/timetable/ai/read');
const { applyPatch, rebasePatch } = require('../../../../services/timetable/patch');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const { K8_TEXT, GRADE4_TEXT, k8Reply, grade4Reply, stubModel } = require('./readFixtures');

const week = {
  lessonMinutes: 40,
  days: ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday'],
  breaks: [],
  places: [],
  rules: [],
  cycle: false,
  unhandled: [],
  summary: '',
};

// (a) Two pairs of people with the same name, and a class with periods left.
const twoPairs = () => ({
  ...week,
  dayRanges: [{ start: '08:30', end: '15:00' }],
  groups: [{ name: 'Grade 4' }],
  people: [{ name: 'Ms. Khan' }, { name: 'Mr. Ali' }, { name: 'Ms Khan' }, { name: 'Mr Ali' }, { name: 'Mr. Park' }],
  activities: [
    { name: 'Math', groups: ['Grade 4'], people: ['Ms. Khan'], perWeek: 5 },
    { name: 'Art', groups: ['Grade 4'], people: ['Ms Khan'], perWeek: 2 },
    { name: 'Science', groups: ['Grade 4'], people: ['Mr. Ali'], perWeek: 3 },
    { name: 'Music', groups: ['Grade 4'], people: ['Mr Ali', 'Ms Khan'], perWeek: 2 },
    { name: 'Gym', groups: ['Grade 4'], people: ['Mr. Park'], perWeek: 2 },
  ],
  rules: [{ kind: 'load', strength: 'must', text: 'At most 4 a day', quote: 'Ms. Lee teaches Quran', targets: { people: ['Ms Khan', 'Mr Ali'] }, params: { maxPerDay: 4 } }],
});

// (b) Two classes with subjects that have no counts: both spreads touch the assumed rule.
const SUBJECTS = ['English', 'Math', 'Science', 'Social', 'Art', 'Music', 'Health', 'Drama'];
const twoSpreads = () => ({
  ...week,
  dayRanges: [{ start: '08:30', end: '12:30' }],
  groups: [{ name: 'Grade 3' }, { name: 'Grade 4' }],
  people: [],
  activities: [
    ...SUBJECTS.map((name) => ({ name, groups: ['Grade 3'], people: [], perWeek: null })),
    ...SUBJECTS.map((name) => ({ name, groups: ['Grade 4'], people: [], perWeek: null })),
    { name: 'Gym', groups: ['Grade 3', 'Grade 4'], together: true, people: [], perWeek: 2 },
  ],
});

// (c) The same class twice, and another class with periods left.
const sameClass = () => ({
  ...week,
  dayRanges: [{ start: '08:30', end: '12:30' }],
  groups: [{ name: 'Grade 4' }, { name: 'Grade 5' }, { name: 'Grade-4' }],
  people: [{ name: 'Mr. Park' }],
  activities: [
    { name: 'Math', groups: ['Grade 4'], people: ['Mr. Park'], perWeek: 5 },
    { name: 'Art', groups: ['Grade-4'], people: [], perWeek: 2 },
    { name: 'Math', groups: ['Grade 5'], people: ['Mr. Park'], perWeek: 5 },
    { name: 'Art', groups: ['Grade 5'], people: [], perWeek: 2 },
  ],
});

const read = async (reply, text = GRADE4_TEXT) => {
  stubModel(reply);
  return readSchool({ text, template: 'school' });
};

/** Every answer, then every other question's answer after it, rebased. */
function everyPair(result) {
  const answers = result.questions.flatMap((q, qi) => q.options.map((o, oi) => ({ qi, oi, patch: o.patch })));
  const outcomes = [];
  for (const first of answers) {
    for (const second of answers) {
      if (first.qi === second.qi) continue;
      const after = applyPatch(result.setup, rebasePatch(first.patch, result.setup, result.setup));
      const moved = rebasePatch(second.patch, result.setup, after);
      const final = moved === null ? after : applyPatch(after, moved);
      outcomes.push({ first, second, retired: moved === null, final, valid: validateSetup(final) });
    }
  }
  return outcomes;
}

const realKey = process.env.OPENAI_API_KEY;
const realFetch = global.fetch;
beforeEach(() => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
});
afterEach(() => {
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = realKey;
});

describe('answers compose in any order', () => {
  it.each([
    ['the K-8 school', () => read(k8Reply(), K8_TEXT)],
    ['two pairs of the same person', () => read(twoPairs())],
    ['two classes spread over their subjects', () => read(twoSpreads())],
    ['the same class twice', () => read(sameClass())],
  ])('%s: every order of every pair of answers validates', async (_name, make) => {
    const result = await make();
    expect(result.questions.length).toBeGreaterThanOrEqual(2);
    const outcomes = everyPair(result);
    expect(outcomes.length).toBeGreaterThan(0);
    for (const o of outcomes) expect({ first: [o.first.qi, o.first.oi], second: [o.second.qi, o.second.oi], ...o.valid }).toMatchObject({ ok: true, errors: [] });
  });

  it('never offers answers that, together, pass the cap on lessons a week', async () => {
    const SIX = ['English', 'Math', 'Science', 'Social', 'Art', 'Music', 'Health', 'French'];
    const classes = Array.from({ length: 49 }, (_, i) => `Class ${i + 1}`);
    const result = await read({
      ...week,
      dayRanges: [{ start: '08:30', end: '14:30' }],
      groups: [...classes, 'Grade X'].map((name) => ({ name })),
      people: [],
      activities: [
        ...SIX.map((name) => ({ name, groups: classes, people: [], perWeek: 5 })),
        { name: 'Math', groups: ['Grade X'], people: [], perWeek: 5 },
      ],
    });
    const lessons = result.setup.activities.reduce((n, a) => n + a.perWeek, 0);
    expect(lessons).toBe(1965);
    // Grade X has 40 periods left, more than the 35 lessons still allowed: not asked, left free.
    expect(result.questions.map((q) => q.id)).not.toContain('leftover-grade-x');
    expect(result.assumptions.map((a) => a.text)).toContain('Grade X has 40 periods left. We left them free for now.');
    expect(result.questions.length).toBe(3);
    for (const o of everyPair(result)) expect(o.valid).toEqual({ ok: true, errors: [] });
    const all = result.questions.reduce((s, q) => applyPatch(s, rebasePatch(q.options[0].patch, result.setup, s)), result.setup);
    expect(validateSetup(all).ok).toBe(true);
  });

  it('never offers a Study answer that would pass the cap on activities', async () => {
    const classes = Array.from({ length: 75 }, (_, i) => `Class ${i + 1}`);
    const result = await read({
      ...week,
      dayRanges: [{ start: '08:30', end: '12:30' }],
      groups: classes.map((name) => ({ name })),
      people: [],
      activities: SUBJECTS.map((name) => ({ name, groups: classes, people: [], perWeek: 1 })),
    });
    expect(result.setup.activities).toHaveLength(600);
    expect(result.questions.length).toBeGreaterThan(0);
    for (const q of result.questions) {
      expect(q.options.map((o) => o.label)).not.toContain('Make them study periods');
      for (const o of q.options) expect(validateSetup(applyPatch(result.setup, o.patch)).ok).toBe(true);
    }
    for (const o of everyPair(result)) expect(o.valid).toEqual({ ok: true, errors: [] });
  });

  it('offers Study only while there is room for one more activity per answer', async () => {
    // 74 classes of 8 subjects (592) and one class with 1: 593, so room for 7 more.
    const classes = Array.from({ length: 74 }, (_, i) => `Class ${i + 1}`);
    const result = await read({
      ...week,
      dayRanges: [{ start: '08:30', end: '12:30' }],
      groups: [...classes, 'Grade X'].map((name) => ({ name })),
      people: [],
      activities: [
        ...SUBJECTS.map((name) => ({ name, groups: classes, people: [], perWeek: 1 })),
        { name: 'Math', groups: ['Grade X'], people: [], perWeek: 1 },
      ],
    });
    expect(result.setup.activities).toHaveLength(593);
    // Grade X has only one subject, so Study is its only real answer; it fits.
    const x = result.questions.find((q) => q.id === 'leftover-grade-x');
    expect(x.options[0].label).toBe('Make them study periods');
    const all = result.questions.reduce((acc, q) => applyPatch(acc, rebasePatch(q.options[0].patch, result.setup, acc)), result.setup);
    expect(validateSetup(all).ok).toBe(true);
  });

  it('(a) merges both pairs of people, whichever is answered first', async () => {
    const result = await read(twoPairs());
    const same = result.questions.filter((q) => q.id.startsWith('same-people-'));
    expect(same).toHaveLength(2);
    for (const [x, y] of [[0, 1], [1, 0]]) {
      const first = applyPatch(result.setup, same[x].options[0].patch);
      const final = applyPatch(first, rebasePatch(same[y].options[0].patch, result.setup, first));
      expect(validateSetup(final).ok).toBe(true);
      expect(final.people.map((p) => p.id).sort()).toEqual(['mr-ali', 'mr-park', 'ms-khan']);
      expect(final.activities.map((a) => a.peopleIds.slice().sort())).toEqual([['ms-khan'], ['ms-khan'], ['mr-ali'], ['mr-ali', 'ms-khan'], ['mr-park']]);
      expect(final.rules.find((r) => r.kind === 'load').target.peopleIds.slice().sort()).toEqual(['mr-ali', 'ms-khan']);
    }
  });

  it('(b) keeps both spreads: each class is counted, and the assumed rule gains every subject now once a day', async () => {
    const result = await read(twoSpreads());
    const spreads = result.questions.filter((q) => q.id.startsWith('leftover-')).map((q) => q.options[0]);
    expect(spreads.map((o) => o.label)).toEqual([
      'Spread them over the core subjects: English 4, Math 4, Science 4, Social 4, Art 3, Music 3, Health 3, Drama 3',
      'Spread them over the core subjects: English 4, Math 4, Science 4, Social 4, Art 3, Music 3, Health 3, Drama 3',
    ]);
    // No answer replaces a whole list another answer may change too.
    for (const o of spreads) {
      for (const op of o.patch) expect(Array.isArray(op.value)).toBe(false);
    }
    for (const [x, y] of [[0, 1], [1, 0]]) {
      const first = applyPatch(result.setup, spreads[x].patch);
      const final = applyPatch(first, rebasePatch(spreads[y].patch, result.setup, first));
      expect(validateSetup(final).ok).toBe(true);
      const once = final.rules.find((r) => r.id === 'subject-once-a-day');
      const eligible = final.activities.filter((a) => a.perWeek <= 5 && a.maxPerDay == null).map((a) => a.id);
      expect(eligible).toHaveLength(17);
      expect(once.target.activityIds.slice().sort()).toEqual(eligible.slice().sort());
    }
  });

  it('(c) never asks about the periods of a class that may be the same as another', async () => {
    const result = await read(sameClass());
    const ids = result.questions.map((q) => q.id);
    expect(ids).toContain('same-groups-grade-4');
    expect(ids).toContain('leftover-grade-5');
    expect(ids.filter((id) => id.startsWith('leftover-grade-4'))).toEqual([]);
    expect(result.assumptions.map((a) => a.text)).toContain('Grade 4 has 25 periods left. We left them free for now.');
  });
});
