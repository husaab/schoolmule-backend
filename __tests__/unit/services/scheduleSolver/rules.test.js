const { checkRules, evaluatePreferences, usesNewFeatures } = require('../../../../services/scheduleSolver/rules');
const { validateCandidate } = require('../../../../services/scheduleSolver/validator');
const { generateSchedules } = require('../../../../services/scheduleSolver');
const { baseInput } = require('./fixtures');
const { at, school, lesson, placed, rule } = require('./ruleFixtures');

const MON = 1;
const TUE = 2;
const WED = 3;
const THU = 4;

const prefer = (kind, overrides) => rule(kind, { strength: 'prefer', ...overrides });
const missCount = (input, sessions) => evaluatePreferences(input, sessions).missed.map((m) => m.count);

describe('usesNewFeatures', () => {
  it('is false for a legacy input', () => {
    expect(usesNewFeatures(baseInput())).toBe(false);
  });

  it('is false for an empty rules list and a one-group classGroupIds', () => {
    const input = baseInput({ rules: [] });
    input.courses[0].classGroupIds = ['cg-1'];
    expect(usesNewFeatures(input)).toBe(false);
  });

  it('is true for rules, a combined lesson or a split lesson', () => {
    expect(usesNewFeatures(school({ rules: [rule('same_time', { target: { courseIds: ['x'] } })] }))).toBe(true);
    expect(usesNewFeatures(school({ courses: [lesson('x', { classGroupIds: ['g-a', 'g-b'] })] }))).toBe(true);
    expect(usesNewFeatures(school({ courses: [lesson('x', { parallelGroup: 'p' })] }))).toBe(true);
  });
});

describe('generateSchedules and new features', () => {
  it('refuses an input with rules with NEEDS_CPSAT', () => {
    const input = baseInput({ rules: [rule('same_time', { target: { courseIds: ['c-1'] } })] });
    const result = generateSchedules(input);
    expect(result.ok).toBe(false);
    expect(result.phase).toBe('input');
    expect(result.diagnostics[0].code).toBe('NEEDS_CPSAT');
  });

  it('refuses a combined lesson and a split lesson', () => {
    const combined = baseInput({
      classGroups: [
        { classGroupId: 'cg-1', name: 'Grade 1' },
        { classGroupId: 'cg-2', name: 'Grade 2' },
      ],
    });
    combined.courses[0].classGroupIds = ['cg-1', 'cg-2'];
    expect(generateSchedules(combined).diagnostics[0].code).toBe('NEEDS_CPSAT');

    const split = baseInput();
    split.courses[0].parallelGroup = 'p';
    expect(generateSchedules(split).diagnostics[0].code).toBe('NEEDS_CPSAT');
  });

  it('reports an invalid rule before NEEDS_CPSAT', () => {
    const input = baseInput({ rules: [rule('teleport', { target: { courseIds: ['c-1'] } })] });
    let thrown = null;
    try {
      generateSchedules(input);
    } catch (err) {
      thrown = err;
    }
    expect(thrown && thrown.code).toBe('INVALID_RULE');
  });
});

describe('checkRules', () => {
  const quran = lesson('quran');
  const afterNoon = { mode: 'never', windows: [{ startMin: at(12), endMin: at(15) }] };

  it('turns Must offences into violations with the rule id, and Prefer offences into misses only', () => {
    const input = school({
      courses: [quran],
      rules: [
        rule('window', { ruleId: 'm', target: { courseIds: ['quran'] }, params: afterNoon }),
        prefer('window', { ruleId: 'p', target: { courseIds: ['quran'] }, params: afterNoon }),
      ],
    });
    const out = checkRules(input, [placed(quran, 0, MON, at(13))]);
    expect(out.violations).toHaveLength(1);
    expect(out.violations[0]).toMatchObject({ code: 'RULE_WINDOW', ruleId: 'm' });
    expect(out.preferences).toEqual({ kept: 0, total: 1, missed: [{ ruleId: 'p', count: 1 }] });
  });

  it('returns nothing for an input without rules', () => {
    expect(checkRules(baseInput(), [])).toEqual({ violations: [], preferences: { kept: 0, total: 0, missed: [] } });
  });

  it('fails closed on a rule kind it does not know', () => {
    const input = school({ courses: [quran], rules: [rule('teleport', { target: { courseIds: ['quran'] } })] });
    expect(checkRules(input, []).violations.map((v) => v.code)).toEqual(['INVALID_RULE']);
  });
});

describe('evaluatePreferences', () => {
  it('counts kept and total over Prefer rules only, and sorts missed by ruleId', () => {
    const quran = lesson('quran');
    const never = (ruleId, startMin, endMin) =>
      prefer('window', { ruleId, target: { courseIds: ['quran'] }, params: { mode: 'never', windows: [{ startMin, endMin }] } });
    const input = school({
      courses: [quran],
      rules: [
        never('zeta', at(8), at(9)),
        rule('window', { ruleId: 'must-1', target: { courseIds: ['quran'] }, params: { mode: 'never', windows: [{ startMin: at(8), endMin: at(9) }] } }),
        never('alpha', at(8), at(9)),
        never('kept-1', at(13), at(14)),
      ],
    });
    expect(evaluatePreferences(input, [placed(quran, 0, MON, at(8))])).toEqual({
      kept: 1,
      total: 3,
      missed: [
        { ruleId: 'alpha', count: 1 },
        { ruleId: 'zeta', count: 1 },
      ],
    });
  });

  describe('miss units', () => {
    it('window: one per offending session; only means inside, never means not touching', () => {
      const quran = lesson('quran', { sessionsPerWeek: 3 });
      const sessions = [placed(quran, 0, MON, at(11, 40)), placed(quran, 1, TUE, at(12, 20)), placed(quran, 2, WED, at(9))];
      const only = school({
        courses: [quran],
        rules: [prefer('window', { target: { courseIds: ['quran'] }, params: { mode: 'only', windows: [{ startMin: at(8), endMin: at(12) }] } })],
      });
      expect(missCount(only, sessions)).toEqual([2]); // 11:40-12:20 sticks out, 12:20 is outside
      const never = school({
        courses: [quran],
        rules: [prefer('window', { target: { courseIds: ['quran'] }, params: { mode: 'never', windows: [{ startMin: at(12), endMin: at(12, 5) }] } })],
      });
      expect(missCount(never, sessions)).toEqual([1]); // only 11:40-12:20 touches 12:00-12:05
    });

    it('window: a window with a day applies on that day only', () => {
      const quran = lesson('quran', { sessionsPerWeek: 2 });
      const input = school({
        courses: [quran],
        rules: [prefer('window', { target: { courseIds: ['quran'] }, params: { mode: 'never', windows: [{ day: MON, startMin: at(8), endMin: at(15) }] } })],
      });
      expect(missCount(input, [placed(quran, 0, MON, at(9)), placed(quran, 1, TUE, at(9))])).toEqual([1]);
    });

    it('window: target fields narrow each other', () => {
      const a = lesson('math-a', { classGroupId: 'g-a', teacherId: 't-1' });
      const b = lesson('math-b', { classGroupId: 'g-b', teacherId: 't-1' });
      const input = school({
        courses: [a, b],
        rules: [prefer('window', { target: { teacherIds: ['t-1'], classGroupIds: ['g-b'] }, params: { mode: 'never', windows: [{ startMin: at(8), endMin: at(15) }] } })],
      });
      expect(missCount(input, [placed(a, 0, MON, at(8)), placed(b, 0, MON, at(9))])).toEqual([1]);
    });

    it('availability: one per listed target per offending session', () => {
      const gym = lesson('gym', { teacherId: 't-1', roomId: 'r-1' });
      const input = school({
        courses: [gym],
        rules: [prefer('availability', { target: { teacherIds: ['t-1'], roomIds: ['r-1'] }, params: { mode: 'never', windows: [{ day: WED, startMin: at(8), endMin: at(15) }] } })],
      });
      expect(missCount(input, [placed(gym, 0, WED, at(9))])).toEqual([2]);
    });

    it('availability: split lessons at the same time count once for their group', () => {
      const art = lesson('art', { teacherId: 't-1', parallelGroup: 's' });
      const music = lesson('music', { teacherId: 't-2', parallelGroup: 's' });
      const input = school({
        courses: [art, music],
        rules: [prefer('availability', { target: { classGroupIds: ['g-a'] }, params: { mode: 'never', windows: [{ day: MON, startMin: at(8), endMin: at(9) }] } })],
      });
      expect(evaluatePreferences(input, [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8))])).toEqual({
        kept: 0,
        total: 1,
        missed: [{ ruleId: 'rule-1', count: 1 }],
      });
    });

    it('window: touching and overlapping windows on a day are merged before checking', () => {
      const q = lesson('q');
      const only = (windows) => school({ courses: [q], rules: [rule('window', { target: { courseIds: ['q'] }, params: { mode: 'only', windows } })] });
      const crossing = { sessions: [placed(q, 0, MON, at(9, 40))] }; // 09:40-10:20
      const touching = only([{ startMin: at(8), endMin: at(10) }, { startMin: at(10), endMin: at(12) }]);
      expect(validateCandidate(touching, crossing)).toEqual([]);
      const overlapping = only([{ startMin: at(8), endMin: at(10) }, { day: MON, startMin: at(9), endMin: at(11) }]);
      expect(validateCandidate(overlapping, crossing)).toEqual([]);
      const gap = only([{ startMin: at(8), endMin: at(10) }, { startMin: at(10, 5), endMin: at(12) }]);
      expect(validateCandidate(gap, crossing).map((v) => v.code)).toEqual(['RULE_WINDOW']);
      // A day-specific window merges only on its own day.
      const mondayOnly = only([{ startMin: at(8), endMin: at(10) }, { day: TUE, startMin: at(10), endMin: at(12) }]);
      expect(validateCandidate(mondayOnly, crossing).map((v) => v.code)).toEqual(['RULE_WINDOW']);
    });

    it('spread maxPerDay: one per activity-day over the cap', () => {
      const sci = lesson('sci', { sessionsPerWeek: 5 });
      const input = school({ courses: [sci], rules: [prefer('spread', { target: { courseIds: ['sci'] }, params: { maxPerDay: 1 } })] });
      const sessions = [
        placed(sci, 0, MON, at(8)),
        placed(sci, 1, MON, at(9)),
        placed(sci, 2, MON, at(10)),
        placed(sci, 3, TUE, at(8)),
        placed(sci, 4, TUE, at(9)),
      ];
      expect(missCount(input, sessions)).toEqual([2]);
    });

    it('spread maxDaysWithRepeats: one per activity with too many repeat days, counted per activity', () => {
      const sciA = lesson('sci-a', { classGroupId: 'g-a', sessionsPerWeek: 4 });
      const sciB = lesson('sci-b', { classGroupId: 'g-b', teacherId: 't-2', sessionsPerWeek: 2 });
      const input = school({
        courses: [sciA, sciB],
        rules: [prefer('spread', { target: { courseIds: ['sci-a', 'sci-b'] }, params: { maxDaysWithRepeats: 1 } })],
      });
      const sessions = [
        placed(sciA, 0, MON, at(8)),
        placed(sciA, 1, MON, at(9)),
        placed(sciA, 2, TUE, at(8)),
        placed(sciA, 3, TUE, at(9)),
        placed(sciB, 0, MON, at(8)),
        placed(sciB, 1, MON, at(9)),
      ];
      expect(missCount(input, sessions)).toEqual([1]); // sci-a repeats on 2 days; sci-b on 1
    });

    it('spread notConsecutiveDays: one per pair of neighbouring days', () => {
      const sci = lesson('sci', { sessionsPerWeek: 3 });
      const input = school({ courses: [sci], rules: [prefer('spread', { target: { courseIds: ['sci'] }, params: { notConsecutiveDays: true } })] });
      const sessions = [placed(sci, 0, MON, at(8)), placed(sci, 1, TUE, at(8)), placed(sci, 2, WED, at(8))];
      expect(missCount(input, sessions)).toEqual([2]);
    });

    it('consecutive: one per run that is too long; a gap of exactly breakMinutes ends a run', () => {
      const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((id) => lesson(id));
      const input = school({ courses: six, rules: [prefer('consecutive', { target: { classGroupIds: ['g-a'] }, params: { maxInRow: 2 } })] });
      // 08:00 08:40 | 10 min | 09:30 10:10 10:50 (3 in a row) || Tuesday: 3 with 5-minute gaps
      const sessions = [
        placed(six[0], 0, MON, at(8)),
        placed(six[1], 0, MON, at(8, 40)),
        placed(six[2], 0, MON, at(9, 30)),
        placed(six[3], 0, MON, at(10, 10)),
        placed(six[4], 0, MON, at(10, 50)),
        placed(six[5], 0, TUE, at(8)),
      ];
      expect(missCount(input, sessions)).toEqual([1]);
      const tuesday = [
        placed(six[0], 0, TUE, at(8)),
        placed(six[1], 0, TUE, at(8, 45)),
        placed(six[2], 0, TUE, at(9, 30)),
      ];
      expect(missCount(input, tuesday)).toEqual([1]);
    });

    it('consecutive: breakMinutes can be set', () => {
      const three = ['a', 'b', 'c'].map((id) => lesson(id));
      const input = school({ courses: three, rules: [prefer('consecutive', { target: { teacherIds: ['t-1'] }, params: { maxInRow: 2, breakMinutes: 5 } })] });
      const sessions = [placed(three[0], 0, MON, at(8)), placed(three[1], 0, MON, at(8, 45)), placed(three[2], 0, MON, at(9, 30))];
      expect(evaluatePreferences(input, sessions).missed).toEqual([]);
    });

    it('consecutive: split lessons at the same time count once for their group', () => {
      const art = lesson('art', { teacherId: 't-1', parallelGroup: 's' });
      const music = lesson('music', { teacherId: 't-2', parallelGroup: 's' });
      const after = lesson('after', { teacherId: 't-3' });
      const input = school({ courses: [art, music, after], rules: [prefer('consecutive', { target: { classGroupIds: ['g-a'] }, params: { maxInRow: 2 } })] });
      const sessions = [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8)), placed(after, 0, MON, at(8, 40))];
      expect(evaluatePreferences(input, sessions).missed).toEqual([]);
    });

    it('load: maxPerDay per target-day, maxPerWeek and maxDaysPerWeek per target', () => {
      const lessons = ['a', 'b', 'c', 'd'].map((id) => lesson(id));
      const sessions = [
        placed(lessons[0], 0, MON, at(8)),
        placed(lessons[1], 0, MON, at(9)),
        placed(lessons[2], 0, TUE, at(8)),
        placed(lessons[3], 0, THU, at(8)),
      ];
      const load = (params) => school({ courses: lessons, rules: [prefer('load', { target: { teacherIds: ['t-1'] }, params })] });
      expect(missCount(load({ maxPerDay: 1 }), sessions)).toEqual([1]);
      expect(missCount(load({ maxPerWeek: 2 }), sessions)).toEqual([1]);
      expect(missCount(load({ maxDaysPerWeek: 2 }), sessions)).toEqual([1]);
      expect(missCount(load({ maxPerDay: 1, maxPerWeek: 2, maxDaysPerWeek: 2 }), sessions)).toEqual([3]);
    });

    it('load: split lessons at the same time count once for their group', () => {
      const art = lesson('art', { teacherId: 't-1', parallelGroup: 's' });
      const music = lesson('music', { teacherId: 't-2', parallelGroup: 's' });
      const input = school({ courses: [art, music], rules: [prefer('load', { target: { classGroupIds: ['g-a'] }, params: { maxPerDay: 1 } })] });
      expect(evaluatePreferences(input, [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8))]).missed).toEqual([]);
    });

    it('same_time: one per activity whose sessions start at more than one time', () => {
      const q = lesson('q', { sessionsPerWeek: 3 });
      const input = school({ courses: [q], rules: [prefer('same_time', { target: { courseIds: ['q'] } })] });
      const sessions = [placed(q, 0, MON, at(8)), placed(q, 1, TUE, at(9)), placed(q, 2, WED, at(10))];
      expect(missCount(input, sessions)).toEqual([1]);
    });

    it('order: one per group-day where a before lesson ends after a target lesson starts', () => {
      const math = lesson('math', { teacherId: 't-1', sessionsPerWeek: 2 });
      const gym = lesson('gym', { teacherId: 't-2', sessionsPerWeek: 3 });
      const input = school({
        courses: [math, gym],
        rules: [prefer('order', { target: { courseIds: ['gym'] }, params: { beforeActivityIds: ['math'] } })],
      });
      const sessions = [
        placed(gym, 0, MON, at(8)),
        placed(math, 0, MON, at(9)),
        placed(gym, 1, TUE, at(8)),
        placed(math, 1, TUE, at(9)),
        placed(gym, 2, WED, at(8)), // no math on Wednesday
      ];
      expect(missCount(input, sessions)).toEqual([2]);
    });

    it('order: a rule narrowed to groups judges only those groups of a combined lesson', () => {
      const mathB = lesson('math-b', { classGroupId: 'g-b', teacherId: 't-2' });
      const peAB = lesson('pe-ab', { classGroupId: 'g-a', classGroupIds: ['g-a', 'g-b'], teacherId: 't-1' });
      const sessions = [placed(peAB, 0, MON, at(8)), placed(mathB, 0, MON, at(9))];
      const order = (target) =>
        school({ courses: [mathB, peAB], rules: [prefer('order', { target, params: { beforeActivityIds: ['math-b'] } })] });
      expect(missCount(order({ courseIds: ['pe-ab'] }), sessions)).toEqual([1]); // Grade B: PE before Math
      expect(missCount(order({ courseIds: ['pe-ab'], classGroupIds: ['g-a'] }), sessions)).toEqual([]);
    });
  });
});
