// Unit: compileSetup turns a TimetableSetup into the solver's input, and every
// compiled input passes the solver's own strict normalize.

const { compileSetup } = require('../../../../services/timetable/compile');
const { TEMPLATES } = require('../../../../services/timetable/templates');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const { validateAndNormalize } = require('../../../../services/scheduleSolver/normalize');
const { checkRules } = require('../../../../services/scheduleSolver/rules');
const { at, k8Setup, mapleSetup, leagueSetup, campSetup, MATH_IDS, QURAN_IDS } = require('./setupFixtures');
const { validateCandidate } = require('../../../../services/scheduleSolver/validator');

const ruleById = (input, id) => input.rules.find((r) => r.ruleId === id);
const teacher = (input, id) => input.teachers.find((t) => t.teacherId === id);
const course = (input, id) => input.courses.find((c) => c.courseId === id);

function compiled(setup, options) {
  expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });
  const out = compileSetup(setup, options);
  expect(() => validateAndNormalize(out.input)).not.toThrow();
  return out;
}

describe('compileSetup: the K-8 example', () => {
  it('passes validateAndNormalize, with its default rules too', () => {
    const setup = k8Setup();
    setup.rules.push(...TEMPLATES.school.defaultRules(setup));
    const { input } = compiled(setup);
    const model = validateAndNormalize(input);
    expect(model.classGroups).toHaveLength(10);
    expect(model.courses).toHaveLength(setup.activities.length);
  });

  it('has 10 groups, and the Monday to Thursday hours and the short Friday become fillable ranges', () => {
    const { input } = compiled(k8Setup());
    expect(input.classGroups.map((g) => g.name)).toEqual(['JK', 'SK', 'Grade 1', 'Grade 2', 'Grade 3', 'Grade 4', 'Grade 5', 'Grade 6', 'Grade 7', 'Grade 8']);
    expect(input.days).toEqual([
      { day: 1, label: 'Monday', fillableRanges: [{ startMin: at(8, 30), endMin: at(15) }] },
      { day: 2, label: 'Tuesday', fillableRanges: [{ startMin: at(8, 30), endMin: at(15) }] },
      { day: 3, label: 'Wednesday', fillableRanges: [{ startMin: at(8, 30), endMin: at(15) }] },
      { day: 4, label: 'Thursday', fillableRanges: [{ startMin: at(8, 30), endMin: at(15) }] },
      { day: 5, label: 'Friday', fillableRanges: [{ startMin: at(8, 30), endMin: at(12, 5) }] },
    ]);
  });

  it('turns breaks into fixed blocks for everyone, with each day\'s ISO', () => {
    const { input } = compiled(k8Setup());
    expect(input.fixedBlocks).toHaveLength(13);
    expect(input.fixedBlocks.filter((b) => b.day === 5)).toEqual([
      { label: 'Recess', day: 5, startMin: at(9, 50), endMin: at(10, 5), classGroupIds: [] },
    ]);
    expect(input.fixedBlocks.filter((b) => b.label === 'Dhuhr').map((b) => b.day)).toEqual([1, 2, 3, 4]);
  });

  // Lunch (12:05 to 12:45) runs straight into Dhuhr (12:45 to 13:00), so the
  // first lesson after lunch is at 13:00.
  it('compiles avoid_after lunch to window never from 13:00 to 13:05 on Monday to Thursday, past Dhuhr', () => {
    const { input } = compiled(k8Setup());
    const r = ruleById(input, 'math-after-lunch');
    expect(r).toEqual({
      ruleId: 'math-after-lunch',
      kind: 'window',
      strength: 'prefer',
      weight: 10,
      target: { courseIds: MATH_IDS },
      params: {
        mode: 'never',
        windows: [1, 2, 3, 4].map((day) => ({ day, startMin: at(13), endMin: at(13, 5) })),
      },
    });
  });

  it('maps people to teachers, groups to classes, places to rooms and activities to courses', () => {
    const { input } = compiled(k8Setup());
    expect(input.rooms).toEqual([{ roomId: 'gym', name: 'Gym' }]);
    expect(input.teachers).toHaveLength(14);
    expect(course(input, 'g4-french')).toEqual({
      courseId: 'g4-french',
      classGroupId: 'g4',
      classGroupIds: ['g4'],
      name: 'French',
      sessionsPerWeek: 3,
      durationMinutes: 40,
      maxPerDay: 3,
      teacherId: 'ms-chen',
    });
    const quran = course(input, 'g1-quran');
    expect(quran.teacherCandidateIds).toEqual(['br-yusuf', 'sr-maryam']);
    expect(quran.teacherId).toBeUndefined();
    const gym = course(input, 'g7-g8-gym');
    expect(gym.classGroupId).toBe('g7');
    expect(gym.classGroupIds).toEqual(['g7', 'g8']);
    expect(gym.roomId).toBe('gym');
  });

  it('keeps Must lesson rules as solver rules, with their ids and targets compiled', () => {
    const { input } = compiled(k8Setup());
    expect(ruleById(input, 'quran-morning')).toEqual({
      ruleId: 'quran-morning',
      kind: 'window',
      strength: 'must',
      target: { courseIds: QURAN_IDS },
      params: { mode: 'only', windows: [{ startMin: at(8, 30), endMin: at(12, 5) }] },
    });
    const row = ruleById(input, 'three-in-a-row');
    expect(row.kind).toBe('consecutive');
    expect(row.target).toEqual({ teacherIds: k8Setup().people.map((p) => p.id) });
    expect(row.params).toEqual({ maxInRow: 3 });
  });

  it("folds a Must availability rule on a person into that teacher's days, so the pre-check sees it", () => {
    const { input, idMap } = compiled(k8Setup());
    expect(teacher(input, 'mr-patel')).toEqual({
      teacherId: 'mr-patel',
      name: 'Mr. Patel',
      allowedDays: [1, 2, 4, 5],
      excludedWindows: [],
    });
    expect(ruleById(input, 'patel-wednesdays')).toBeUndefined();
    expect(idMap.setupRules['patel-wednesdays']).toEqual({ solverRuleId: null, solverRuleIds: [], teacherIds: ['mr-patel'] });
    expect(idMap.teachers['mr-patel'].ruleIds).toEqual(['patel-wednesdays']);
  });

  it('builds idMap from solver ids back to setup ids and names', () => {
    const { idMap } = compiled(k8Setup());
    expect(idMap.days).toEqual({
      1: { id: 'mon', label: 'Monday' },
      2: { id: 'tue', label: 'Tuesday' },
      3: { id: 'wed', label: 'Wednesday' },
      4: { id: 'thu', label: 'Thursday' },
      5: { id: 'fri', label: 'Friday' },
    });
    expect(idMap.classGroups.g4).toEqual({ id: 'g4', name: 'Grade 4' });
    expect(idMap.rooms.gym).toEqual({ id: 'gym', name: 'Gym' });
    expect(idMap.teachers['ms-chen']).toEqual({ id: 'ms-chen', name: 'Ms. Chen', ruleIds: [] });
    expect(idMap.courses['g7-g8-gym']).toEqual({ id: 'g7-g8-gym', name: 'Gym', groupIds: ['g7', 'g8'], pairing: false });
    expect(idMap.rules['math-after-lunch']).toEqual({ id: 'math-after-lunch', text: "Math isn't right after lunch" });
    expect(idMap.setupRules['math-after-lunch']).toEqual({ solverRuleId: 'math-after-lunch', solverRuleIds: ['math-after-lunch'], teacherIds: [] });
  });

  it('never changes the setup', () => {
    const setup = k8Setup();
    const before = JSON.stringify(setup);
    compileSetup(setup);
    expect(JSON.stringify(setup)).toBe(before);
  });
});

describe('compileSetup: config and lessons', () => {
  it('sets the lesson length from the setup, leaves the snap alone, and passes the budget and count', () => {
    const { input } = compiled(mapleSetup(), { budgetMs: 20000, candidateCount: 3 });
    expect(input.config).toEqual({ defaultCourseDurationMinutes: 40, timeBudgetMs: 20000, candidateCount: 3 });
    expect(compiled(mapleSetup()).input.config).toEqual({ defaultCourseDurationMinutes: 40 });
  });

  it('uses the activity minutes over the default, and maxPerDay only when it is set', () => {
    const setup = mapleSetup();
    setup.activities[0].minutes = 80;
    setup.activities[1].maxPerDay = 1;
    const { input } = compiled(setup);
    expect(course(input, 'math')).toMatchObject({ durationMinutes: 80, maxPerDay: 2 });
    expect(course(input, 'pe')).toMatchObject({ durationMinutes: 40, maxPerDay: 1, classGroupIds: ['g4', 'g5'] });
  });

  it('gives a lesson with nobody named a stand-in of its own that never clashes', () => {
    const setup = mapleSetup();
    setup.activities.push(
      { id: 'free', name: 'Free play', groupIds: ['g5'], peopleIds: [], perWeek: 2 },
      { id: 'reading', name: 'Reading', groupIds: ['g4'], peopleIds: [], perWeek: 1 }
    );
    const { input, idMap } = compiled(setup);
    const a = course(input, 'free').teacherId;
    const b = course(input, 'reading').teacherId;
    expect(a).not.toBe(b);
    expect(['t1', 't2']).not.toContain(a);
    expect(idMap.teachers[a]).toEqual({ id: null, name: 'No one', standInFor: 'free', ruleIds: [] });
  });

  it('passes split lessons through', () => {
    const setup = mapleSetup();
    setup.activities = [
      { id: 'boys', name: 'Gym (boys)', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 2, parallelGroup: 'split' },
      { id: 'girls', name: 'Gym (girls)', groupIds: ['g4'], peopleIds: ['t2'], perWeek: 2, parallelGroup: 'split' },
    ];
    const { input } = compiled(setup);
    expect(input.courses.map((c) => c.parallelGroup)).toEqual(['split', 'split']);
  });

  it('turns scoped breaks into blocks for those classes only', () => {
    const setup = mapleSetup();
    setup.days[0].breaks[1].groupIds = ['g5'];
    const { input } = compiled(setup);
    const lunch = input.fixedBlocks.filter((b) => b.label === 'Lunch');
    expect(lunch.map((b) => [b.day, b.classGroupIds])).toEqual([[1, ['g5']], [2, []]]);
  });
});

describe('compileSetup: rules', () => {
  const base = (rule) => ({
    strength: 'must',
    source: { quote: 'From the text.' },
    text: '',
    ...rule,
  });

  it('compiles a window narrowed by people and a spread narrowed by places', () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'patel-mornings', kind: 'window', target: { peopleIds: ['t2'] }, params: { mode: 'only', windows: [{ dayId: 'tue', startMin: 510, endMin: 685 }] } }),
      base({ id: 'gym-once', kind: 'spread', strength: 'prefer', weight: 4, target: { placeIds: ['gym'] }, params: { maxPerDay: 1 } }),
    ];
    const { input } = compiled(setup);
    expect(input.rules).toEqual([
      {
        ruleId: 'patel-mornings',
        kind: 'window',
        strength: 'must',
        target: { teacherIds: ['t2'] },
        params: { mode: 'only', windows: [{ day: 2, startMin: 510, endMin: 685 }] },
      },
      { ruleId: 'gym-once', kind: 'spread', strength: 'prefer', weight: 4, target: { roomIds: ['gym'] }, params: { maxPerDay: 1 } },
    ]);
  });

  it('keeps every narrowing list on avoid_after when it becomes window never', () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'no-math-after-lunch', kind: 'avoid_after', target: { activityIds: ['math'], groupIds: ['g4'], peopleIds: ['t1'], placeIds: ['gym'] }, params: { breakId: 'lunch' } }),
    ];
    const { input } = compiled(setup);
    expect(input.rules[0]).toEqual({
      ruleId: 'no-math-after-lunch',
      kind: 'window',
      strength: 'must',
      target: { courseIds: ['math'], teacherIds: ['t1'], classGroupIds: ['g4'], roomIds: ['gym'] },
      params: { mode: 'never', windows: [{ day: 1, startMin: 725, endMin: 730 }, { day: 2, startMin: 725, endMin: 730 }] },
    });
  });

  describe('avoid_after with breaks that touch', () => {
    const afterLunch = (setup) => {
      setup.rules = [base({ id: 'no-math-after-lunch', kind: 'avoid_after', target: { activityIds: ['math'] }, params: { breakId: 'lunch' } })];
      return compiled(setup).input.rules[0].params.windows;
    };
    const withBreaks = (extra, lunchGroups) => {
      const setup = mapleSetup();
      for (const day of setup.days) {
        if (lunchGroups) day.breaks.find((b) => b.id === 'lunch').groupIds = lunchGroups;
        day.breaks.push(...extra.map((b) => ({ ...b })));
      }
      return setup;
    };

    it('skips a prayer break that starts as lunch ends', () => {
      const setup = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740 }]);
      expect(afterLunch(setup)).toEqual([{ day: 1, startMin: 740, endMin: 745 }, { day: 2, startMin: 740, endMin: 745 }]);
    });

    it('follows a chain of touching breaks to its end, in any order in the list', () => {
      const setup = withBreaks([
        { id: 'tidy', label: 'Tidy up', startMin: 740, endMin: 745 },
        { id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740 },
      ]);
      expect(afterLunch(setup)).toEqual([{ day: 1, startMin: 745, endMin: 750 }, { day: 2, startMin: 745, endMin: 750 }]);
    });

    it('stops at a gap: a break five minutes later is not part of lunch', () => {
      const setup = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 730, endMin: 745 }]);
      expect(afterLunch(setup)).toEqual([{ day: 1, startMin: 725, endMin: 730 }, { day: 2, startMin: 725, endMin: 730 }]);
    });

    it('does not chain a break for other classes onto a break for everyone', () => {
      const setup = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740, groupIds: ['g5'] }]);
      expect(afterLunch(setup)).toEqual([{ day: 1, startMin: 725, endMin: 730 }, { day: 2, startMin: 725, endMin: 730 }]);
    });

    it('chains a break for the same classes, and a break for everyone, onto a class lunch', () => {
      const same = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740, groupIds: ['g4'] }], ['g4']);
      expect(afterLunch(same)[0]).toEqual({ day: 1, startMin: 740, endMin: 745 });
      const everyone = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740 }], ['g4']);
      expect(afterLunch(everyone)[0]).toEqual({ day: 1, startMin: 740, endMin: 745 });
      const other = withBreaks([{ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740, groupIds: ['g5'] }], ['g4']);
      expect(afterLunch(other)[0]).toEqual({ day: 1, startMin: 725, endMin: 730 });
    });

    it('chains only on the days where the breaks touch', () => {
      const setup = mapleSetup();
      setup.days[0].breaks.push({ id: 'prayer', label: 'Prayer', startMin: 725, endMin: 740 });
      expect(afterLunch(setup)).toEqual([{ day: 1, startMin: 740, endMin: 745 }, { day: 2, startMin: 725, endMin: 730 }]);
    });
  });

  describe('avoid_after a break for some classes', () => {
    const K3 = ['jk', 'sk', 'g1', 'g2', 'g3'];
    const MON_TO_THU = ['mon', 'tue', 'wed', 'thu'];
    // K-8 with an early lunch, 11:30 to 12:00, for JK to Grade 3 only.
    const earlyLunch = (rule, groupsByDay = {}) => {
      const setup = k8Setup();
      for (const day of setup.days) {
        if (!MON_TO_THU.includes(day.id)) continue;
        const groupIds = groupsByDay[day.id] === undefined ? K3 : groupsByDay[day.id];
        const b = { id: 'early-lunch', label: 'Early lunch', startMin: at(11, 30), endMin: at(12) };
        if (groupIds !== null) b.groupIds = groupIds;
        day.breaks.push(b);
      }
      setup.rules = [base({ id: 'early-math', kind: 'avoid_after', params: { breakId: 'early-lunch' }, ...rule })];
      return setup;
    };
    const mathAtNoon = (input, groupId) => {
      const c = course(input, `${groupId}-math`);
      return { courseId: c.courseId, classGroupId: groupId, teacherId: c.teacherId, day: 1, startMin: at(12), endMin: at(12, 40) };
    };

    it("blocks only those classes: Grade 2's Math at 12:00 breaks the rule, Grade 7's doesn't", () => {
      // Thursday lists the same classes in another order: still one rule.
      const { input, idMap } = compiled(earlyLunch({ target: { activityIds: MATH_IDS } }, { thu: [...K3].reverse() }));
      expect(input.rules.filter((r) => idMap.rules[r.ruleId] && idMap.rules[r.ruleId].id === 'early-math')).toEqual([
        {
          ruleId: 'early-math',
          kind: 'window',
          strength: 'must',
          target: { courseIds: MATH_IDS, classGroupIds: K3 },
          params: { mode: 'never', windows: [1, 2, 3, 4].map((day) => ({ day, startMin: at(12), endMin: at(12, 5) })) },
        },
      ]);
      const ruleOnly = { ...input, rules: input.rules.filter((r) => r.ruleId === 'early-math') };
      expect(checkRules(ruleOnly, [mathAtNoon(input, 'g7')]).violations).toEqual([]);
      expect(checkRules(ruleOnly, [mathAtNoon(input, 'g2')]).violations).toHaveLength(1);
    });

    it("narrows to the classes the rule and the break share, and makes no rule when they share none", () => {
      const shared = compiled(earlyLunch({ target: { groupIds: ['g2', 'g7'] } })).input;
      expect(ruleById(shared, 'early-math').target).toEqual({ classGroupIds: ['g2'] });
      const none = compiled(earlyLunch({ target: { groupIds: ['g7', 'g8'] } }));
      expect(ruleById(none.input, 'early-math')).toBeUndefined();
      expect(none.idMap.setupRules['early-math']).toEqual({ solverRuleId: null, solverRuleIds: [], teacherIds: [] });
    });

    it('makes one rule for each set of classes the break is for, day by day, and skips a day with none in common', () => {
      const setup = earlyLunch(
        { target: { groupIds: ['g1', 'g2', 'g7'] } },
        { mon: K3, tue: null, wed: ['g7', 'g1', 'g2'], thu: ['jk'] }
      );
      const { input, idMap } = compiled(setup);
      const window = (day) => ({ day, startMin: at(12), endMin: at(12, 5) });
      expect(input.rules.filter((r) => r.ruleId.startsWith('early-math'))).toEqual([
        { ruleId: 'early-math', kind: 'window', strength: 'must', target: { classGroupIds: ['g1', 'g2'] }, params: { mode: 'never', windows: [window(1)] } },
        { ruleId: 'early-math-2', kind: 'window', strength: 'must', target: { classGroupIds: ['g1', 'g2', 'g7'] }, params: { mode: 'never', windows: [window(2), window(3)] } },
      ]);
      expect(idMap.setupRules['early-math']).toEqual({ solverRuleId: 'early-math', solverRuleIds: ['early-math', 'early-math-2'], teacherIds: [] });
      expect(idMap.rules['early-math-2']).toEqual({ id: 'early-math', text: '' });
    });

    it('keeps a break for everyone as it was: the rule applies to its own target', () => {
      const { input } = compiled(earlyLunch({ target: { activityIds: MATH_IDS } }, { mon: null, tue: null, wed: null, thu: null }));
      expect(ruleById(input, 'early-math').target).toEqual({ courseIds: MATH_IDS });
    });
  });

  it('reads an empty target as every lesson, or everyone', () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'mornings', kind: 'window', target: {}, params: { mode: 'never', windows: [{ startMin: 820, endMin: 900 }] } }),
      base({ id: 'rows', kind: 'consecutive', target: {}, params: { maxInRow: 2 } }),
    ];
    const { input } = compiled(setup);
    expect(ruleById(input, 'mornings').target).toEqual({ classGroupIds: ['g4', 'g5'] });
    expect(ruleById(input, 'rows').target).toEqual({ teacherIds: ['t1', 't2'], classGroupIds: ['g4', 'g5'] });
  });

  it('folds an "only" availability into excluded windows and days off', () => {
    const setup = k8Setup();
    setup.rules.push(
      base({
        id: 'chen-mornings',
        kind: 'availability',
        target: { peopleIds: ['ms-chen'] },
        params: { mode: 'only', windows: ['mon', 'tue', 'thu'].map((dayId) => ({ dayId, startMin: at(8, 30), endMin: at(12, 5) })) },
      })
    );
    const { input } = compiled(setup);
    expect(teacher(input, 'ms-chen')).toEqual({
      teacherId: 'ms-chen',
      name: 'Ms. Chen',
      allowedDays: [1, 2, 4],
      excludedWindows: [1, 2, 4].map((day) => ({ day, startMin: at(12, 5), endMin: at(15) })),
    });
    expect(ruleById(input, 'chen-mornings')).toBeUndefined();
  });

  it('keeps a Prefer availability as a solver rule, and splits a Must one that names a class too', () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'soft', kind: 'availability', strength: 'prefer', target: { peopleIds: ['t1'] }, params: { mode: 'never', windows: [{ dayId: 'mon', startMin: 510, endMin: 590 }] } }),
      base({ id: 'mixed', kind: 'availability', target: { peopleIds: ['t2'], groupIds: ['g5'] }, params: { mode: 'never', windows: [{ dayId: 'tue', startMin: 820, endMin: 900 }] } }),
    ];
    const { input, idMap } = compiled(setup);
    expect(ruleById(input, 'soft')).toEqual({
      ruleId: 'soft',
      kind: 'availability',
      strength: 'prefer',
      weight: 10,
      target: { teacherIds: ['t1'] },
      params: { mode: 'never', windows: [{ day: 1, startMin: 510, endMin: 590 }] },
    });
    expect(teacher(input, 't1').excludedWindows).toBeUndefined();
    expect(ruleById(input, 'mixed').target).toEqual({ classGroupIds: ['g5'] });
    expect(teacher(input, 't2')).toMatchObject({ allowedDays: [1, 2], excludedWindows: [{ day: 2, startMin: 820, endMin: 900 }] });
    expect(idMap.setupRules.mixed).toEqual({ solverRuleId: 'mixed', solverRuleIds: ['mixed'], teacherIds: ['t2'] });
  });

  // The Check screen locks a rule with spares as "Always kept", so the whole
  // rule is Must, whatever strength it was stored with.
  it("moves a spares limit onto the teacher's own field, and keeps the whole rule as Must", () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'spares', kind: 'load', strength: 'prefer', target: { peopleIds: ['t1'] }, params: { maxSparesPerDay: 1 } }),
      base({ id: 'week', kind: 'load', strength: 'prefer', weight: 30, target: { peopleIds: ['t2'], groupIds: ['g4'] }, params: { maxPerWeek: 6, maxSparesPerDay: 2 } }),
      base({ id: 'day', kind: 'load', strength: 'prefer', target: { peopleIds: ['t2'] }, params: { maxPerDay: 4 } }),
    ];
    expect(validateSetup(setup).ok).toBe(true);
    const { input, idMap } = compiled(setup);
    expect(ruleById(input, 'spares')).toBeUndefined();
    expect(teacher(input, 't1').maxSparesPerDay).toBe(1);
    expect(teacher(input, 't2').maxSparesPerDay).toBe(2);
    expect(ruleById(input, 'week')).toEqual({
      ruleId: 'week',
      kind: 'load',
      strength: 'must',
      target: { teacherIds: ['t2'], classGroupIds: ['g4'] },
      params: { maxPerWeek: 6 },
    });
    // A load rule without spares keeps its own strength.
    expect(ruleById(input, 'day')).toMatchObject({ strength: 'prefer', weight: 10 });
    expect(idMap.setupRules.spares).toEqual({ solverRuleId: null, solverRuleIds: [], teacherIds: ['t1'] });
    expect(idMap.teachers.t2.ruleIds).toEqual(['week']);
  });

  it("compiles a person's own limits: days on the teacher, lessons a day and a week as a Must load rule", () => {
    const setup = mapleSetup();
    Object.assign(setup.people[0], { maxPerDay: 3, maxPerWeek: 5, maxDaysPerWeek: 1 });
    const { input, idMap } = compiled(setup);
    expect(teacher(input, 't1').maxDaysPerWeek).toBe(1);
    const limits = input.rules.filter((r) => r.target.teacherIds && r.target.teacherIds[0] === 't1');
    expect(limits).toHaveLength(1);
    expect(limits[0]).toMatchObject({ kind: 'load', strength: 'must', target: { teacherIds: ['t1'] }, params: { maxPerDay: 3, maxPerWeek: 5 } });
    expect(idMap.rules[limits[0].ruleId]).toEqual({ id: null, personId: 't1', text: 'Test Teacher: at most 3 a day, at most 5 a week' });
  });

  it('compiles order and same_time', () => {
    const setup = mapleSetup();
    setup.rules = [
      base({ id: 'pe-after-math', kind: 'order', target: { activityIds: ['pe'] }, params: { beforeActivityIds: ['math'] } }),
      base({ id: 'math-same', kind: 'same_time', target: { activityIds: ['math'] }, params: {} }),
    ];
    const { input } = compiled(setup);
    expect(ruleById(input, 'pe-after-math')).toMatchObject({ kind: 'order', target: { courseIds: ['pe'] }, params: { beforeActivityIds: ['math'] } });
    expect(ruleById(input, 'math-same')).toMatchObject({ kind: 'same_time', target: { courseIds: ['math'] }, params: {} });
  });

  it('drops a rule only when it has nothing to do, and says so in idMap', () => {
    const setup = mapleSetup();
    setup.days.push({ id: 'wed', label: 'Wednesday', iso: 3, ranges: [], breaks: [{ id: 'assembly', label: 'Assembly', startMin: 510, endMin: 540 }] });
    setup.rules = [base({ id: 'after-assembly', kind: 'avoid_after', target: { activityIds: ['math'] }, params: { breakId: 'assembly' } })];
    const { input, idMap } = compiled(setup);
    expect(input.rules).toEqual([]);
    expect(idMap.setupRules['after-assembly']).toEqual({ solverRuleId: null, solverRuleIds: [], teacherIds: [] });
  });
});

describe('compileSetup: other templates', () => {
  it('numbers every template\'s days by their own iso, the one the web keeps, and carries the labels', () => {
    const setup = leagueSetup();
    setup.days.splice(1, 0, { id: 'rain-day', label: 'Rain day', iso: 3, ranges: [], breaks: [] });
    const { input, idMap } = compiled(setup);
    expect(input.days.map((d) => [d.day, d.label])).toEqual([[6, 'Saturday'], [7, 'Sunday']]);
    expect(idMap.days).toEqual({
      3: { id: 'rain-day', label: 'Rain day' },
      6: { id: 'saturday', label: 'Saturday' },
      7: { id: 'sunday', label: 'Sunday' },
    });
  });

  it('numbers a day by its place in the list only when an older setup gave it no iso', () => {
    const setup = leagueSetup();
    delete setup.days[1].iso;
    const { input, idMap } = compiled(setup);
    expect(input.days.map((d) => [d.day, d.label])).toEqual([[6, 'Saturday'], [2, 'Sunday']]);
    expect(idMap.days[2]).toEqual({ id: 'sunday', label: 'Sunday' });
  });

  it('a camp whose day 3 was deleted: rules, breaks and hours land on Day 4, not on the third day in the list', () => {
    const setup = campSetup();
    setup.rules.push({
      id: 'sam-leaves-early',
      kind: 'availability',
      strength: 'must',
      target: { peopleIds: ['sam'] },
      params: { mode: 'never', windows: [{ dayId: 'day-4', startMin: at(15), endMin: at(16) }] },
      source: { quote: 'Sam leaves at 3 on the last day.' },
      text: 'Sam leaves at 3:00 on Day 4',
    });
    const { input, idMap } = compiled(setup);
    expect(input.days.map((d) => [d.day, d.label])).toEqual([[1, 'Day 1'], [2, 'Day 2'], [4, 'Day 4']]);
    expect(idMap.days).toEqual({ 1: { id: 'day-1', label: 'Day 1' }, 2: { id: 'day-2', label: 'Day 2' }, 4: { id: 'day-4', label: 'Day 4' } });
    expect(ruleById(input, 'no-early-swim').params.windows).toEqual([{ day: 4, startMin: at(9), endMin: at(10) }]);
    expect(input.fixedBlocks).toEqual([{ label: 'Lunch', day: 4, startMin: at(12), endMin: at(13), classGroupIds: [] }]);
    expect(teacher(input, 'sam')).toMatchObject({ allowedDays: [1, 2, 4], excludedWindows: [{ day: 4, startMin: at(15), endMin: at(16) }] });
    // A swim on Day 4 at 9:00 breaks the rule; the same swim on Day 2 doesn't.
    const swim = (day, startMin) => ({ courseId: 'otters-swim', courseName: 'Swimming', classGroupId: 'otters', teacherId: 'sam', roomId: 'pool', day, startMin, endMin: startMin + 60 });
    const codes = (sessions) => validateCandidate(input, { sessions: sessions.map((s, i) => ({ ...s, sessionIndex: i })) }).map((v) => v.code);
    expect(codes([swim(1, at(9)), swim(2, at(9)), swim(4, at(9))])).toContain('RULE_WINDOW');
    expect(codes([swim(1, at(9)), swim(2, at(9)), swim(4, at(10))])).toEqual([]);
  });

  it('expands the round robin into 15 combined games with a pool of officials', () => {
    const setup = leagueSetup();
    setup.rules.push(...TEMPLATES.league.defaultRules(setup));
    const { input, idMap } = compiled(setup);
    expect(input.courses).toHaveLength(15);
    for (const c of input.courses) {
      expect(c.classGroupIds).toHaveLength(2);
      expect(c.classGroupId).toBe(c.classGroupIds[0]);
      expect(c.teacherCandidateIds).toEqual(['alex', 'jordan']);
      expect(c.durationMinutes).toBe(60);
      expect(idMap.courses[c.courseId].pairing).toBe(true);
    }
    const league = input.rules.find((r) => r.kind === 'load' && r.target.classGroupIds);
    expect(league).toMatchObject({ strength: 'must', params: { maxPerDay: 1 } });
    expect(league.target.classGroupIds).toHaveLength(6);
  });

  it('compiles a camp with its default rule', () => {
    const setup = {
      ...mapleSetup(),
      template: 'camp',
      defaultMinutes: 60,
      days: [
        { id: 'day-1', label: 'Day 1', iso: 1, ranges: [{ startMin: 540, endMin: 960 }], breaks: [{ id: 'lunch', label: 'Lunch', startMin: 720, endMin: 780 }] },
      ],
      groups: [{ id: 'otters', name: 'Otters' }, { id: 'foxes', name: 'Foxes' }],
      people: [{ id: 'sam', name: 'Sam' }],
      places: [{ id: 'pool', name: 'Pool' }, { id: 'range', name: 'Range' }],
      activities: [
        { id: 'otters-swim', name: 'Swimming', groupIds: ['otters'], peopleIds: [], placeId: 'pool', perWeek: 1 },
        { id: 'foxes-swim', name: 'Swimming', groupIds: ['foxes'], peopleIds: [], placeId: 'pool', perWeek: 1 },
        { id: 'otters-archery', name: 'Archery', groupIds: ['otters'], peopleIds: ['sam'], placeId: 'range', perWeek: 1 },
      ],
      rules: [],
    };
    setup.rules.push(...TEMPLATES.camp.defaultRules(setup));
    const { input } = compiled(setup);
    expect(input.rules).toEqual([
      expect.objectContaining({ kind: 'consecutive', strength: 'prefer', target: { roomIds: ['pool', 'range'] }, params: { maxInRow: 1 } }),
    ]);
  });
});
