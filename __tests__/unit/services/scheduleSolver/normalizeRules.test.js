const { validateAndNormalize } = require('../../../../services/scheduleSolver/normalize');
const { at, school, lesson, rule } = require('./ruleFixtures');

function errorCode(input) {
  try {
    validateAndNormalize(input);
  } catch (err) {
    return err.code;
  }
  return null;
}

const math = () => lesson('math', { name: 'Math' });
const withRules = (...rules) => school({ courses: [math()], rules });

describe('new input shapes that normalize accepts', () => {
  it('accepts every rule kind, a combined lesson, a split lesson and day labels', () => {
    const input = school({
      days: [
        { day: 1, label: 'Day one', fillableRanges: [{ startMin: at(8), endMin: at(15) }] },
        { day: 2, label: 'Day two', fillableRanges: [{ startMin: at(8), endMin: at(15) }] },
      ],
      courses: [
        lesson('math', { classGroupIds: ['g-a', 'g-b'] }),
        lesson('art', { teacherId: 't-2', parallelGroup: 'split-1' }),
        lesson('music', { teacherId: 't-3', parallelGroup: 'split-1' }),
      ],
      rules: [
        rule('window', { ruleId: 'w', target: { courseIds: ['math'] }, params: { mode: 'only', windows: [{ startMin: at(8), endMin: at(12) }] } }),
        rule('availability', { ruleId: 'a', target: { teacherIds: ['t-1'], classGroupIds: ['g-a'], roomIds: ['r-1'] }, params: { mode: 'never', windows: [{ day: 2, startMin: at(8), endMin: at(9) }] } }),
        rule('spread', { ruleId: 's', target: { courseIds: ['math'] }, params: { maxPerDay: 1, maxDaysWithRepeats: 0, notConsecutiveDays: true } }),
        rule('consecutive', { ruleId: 'c', target: { classGroupIds: ['g-a'], roomIds: ['r-1'] }, params: { maxInRow: 3, breakMinutes: 15 } }),
        rule('load', { ruleId: 'l', strength: 'prefer', target: { teacherIds: ['t-1'] }, params: { maxPerDay: 4, maxPerWeek: 20, maxDaysPerWeek: 4 } }),
        rule('same_time', { ruleId: 't', target: { courseIds: ['math'] } }),
        rule('order', { ruleId: 'o', weight: null, target: { courseIds: ['art'] }, params: { beforeActivityIds: ['math'] } }),
      ],
    });
    expect(() => validateAndNormalize(input)).not.toThrow();
  });
});

describe('INVALID_RULE', () => {
  test.each([
    ['an unknown kind', rule('teleport', { target: { courseIds: ['math'] } })],
    ['avoid_after, which the compiler turns into a window', rule('avoid_after', { target: { courseIds: ['math'] }, params: { breakId: 'lunch' } })],
    ['an unknown strength', rule('same_time', { strength: 'maybe', target: { courseIds: ['math'] } })],
    ['a weight that is not a positive whole number', rule('same_time', { weight: -1, target: { courseIds: ['math'] } })],
    ['a target that names no one', rule('same_time', { target: {} })],
    ['a target field the solver does not know', rule('same_time', { target: { activityIds: ['math'] } })],
    ['a target list that is not a list', rule('same_time', { target: { courseIds: 'math' } })],
    ['a window rule without windows', rule('window', { target: { courseIds: ['math'] }, params: { mode: 'only', windows: [] } })],
    ['a window rule with an unknown mode', rule('window', { target: { courseIds: ['math'] }, params: { mode: 'sometimes', windows: [{ startMin: 480, endMin: 540 }] } })],
    ['a window that ends before it starts', rule('window', { target: { courseIds: ['math'] }, params: { mode: 'never', windows: [{ startMin: 540, endMin: 480 }] } })],
    ['a window that still uses dayId', rule('window', { target: { courseIds: ['math'] }, params: { mode: 'never', windows: [{ dayId: 'mon', startMin: 480, endMin: 540 }] } })],
    ['a window on day 8', rule('window', { target: { courseIds: ['math'] }, params: { mode: 'never', windows: [{ day: 8, startMin: 480, endMin: 540 }] } })],
    ['a spread rule that sets no limit', rule('spread', { target: { courseIds: ['math'] }, params: { notConsecutiveDays: false } })],
    ['a spread param from another kind', rule('spread', { target: { courseIds: ['math'] }, params: { maxPerWeek: 2 } })],
    ['a consecutive rule without maxInRow', rule('consecutive', { target: { teacherIds: ['t-1'] }, params: {} })],
    ['a consecutive rule on an activity', rule('consecutive', { target: { courseIds: ['math'] }, params: { maxInRow: 2 } })],
    ['a load rule on a place', rule('load', { target: { roomIds: ['r-1'] }, params: { maxPerDay: 2 } })],
    ['a load rule with maxSparesPerDay, which lives on the teacher', rule('load', { target: { teacherIds: ['t-1'] }, params: { maxSparesPerDay: 1 } })],
    ['an availability rule on an activity', rule('availability', { target: { courseIds: ['math'] }, params: { mode: 'never', windows: [{ startMin: 480, endMin: 540 }] } })],
    ['an order rule without beforeActivityIds', rule('order', { target: { courseIds: ['math'] }, params: {} })],
    ['an order rule whose target is also in its before list', rule('order', { target: { courseIds: ['math'] }, params: { beforeActivityIds: ['math'] } })],
  ])('rejects %s', (_label, bad) => {
    expect(errorCode(withRules(bad))).toBe('INVALID_RULE');
  });

  it('rejects a rules value that is not a list', () => {
    expect(errorCode(school({ courses: [math()], rules: { kind: 'window' } }))).toBe('INVALID_RULE');
  });

  it('rejects a missing or duplicate ruleId', () => {
    expect(errorCode(withRules(rule('same_time', { ruleId: '', target: { courseIds: ['math'] } })))).toBe('MISSING_ID');
    expect(
      errorCode(
        withRules(
          rule('same_time', { ruleId: 'x', target: { courseIds: ['math'] } }),
          rule('same_time', { ruleId: 'x', target: { courseIds: ['math'] } })
        )
      )
    ).toBe('DUPLICATE_ID');
  });
});

describe('UNKNOWN_RULE_TARGET', () => {
  test.each([
    ['course', { courseIds: ['nope'] }, 'window'],
    ['teacher', { teacherIds: ['nope'] }, 'availability'],
    ['class group', { classGroupIds: ['nope'] }, 'availability'],
    ['room', { roomIds: ['nope'] }, 'availability'],
  ])('rejects an unknown %s id in a target', (_label, target, kind) => {
    const bad = rule(kind, { target, params: { mode: 'never', windows: [{ startMin: 480, endMin: 540 }] } });
    expect(errorCode(withRules(bad))).toBe('UNKNOWN_RULE_TARGET');
  });

  it('rejects an unknown course in beforeActivityIds', () => {
    const bad = rule('order', { target: { courseIds: ['math'] }, params: { beforeActivityIds: ['nope'] } });
    expect(errorCode(withRules(bad))).toBe('UNKNOWN_RULE_TARGET');
  });
});

describe('INVALID_CLASS_GROUPS', () => {
  it("rejects a classGroupIds whose first element isn't classGroupId", () => {
    expect(errorCode(school({ courses: [lesson('m', { classGroupIds: ['g-b', 'g-a'] })] }))).toBe('INVALID_CLASS_GROUPS');
  });

  it('rejects an empty classGroupIds and a repeated group', () => {
    expect(errorCode(school({ courses: [lesson('m', { classGroupIds: [] })] }))).toBe('INVALID_CLASS_GROUPS');
    expect(errorCode(school({ courses: [lesson('m', { classGroupIds: ['g-a', 'g-a'] })] }))).toBe('INVALID_CLASS_GROUPS');
  });

  it('rejects an unknown group in classGroupIds with UNKNOWN_CLASS_GROUP', () => {
    expect(errorCode(school({ courses: [lesson('m', { classGroupIds: ['g-a', 'g-zz'] })] }))).toBe('UNKNOWN_CLASS_GROUP');
  });
});

describe('INVALID_PARALLEL_GROUP', () => {
  it('rejects members with different sessionsPerWeek', () => {
    const courses = [
      lesson('art', { parallelGroup: 'p', sessionsPerWeek: 2 }),
      lesson('music', { teacherId: 't-2', parallelGroup: 'p', sessionsPerWeek: 1 }),
    ];
    expect(errorCode(school({ courses }))).toBe('INVALID_PARALLEL_GROUP');
  });

  it('rejects members with different durations, the default counting as its value', () => {
    const courses = [
      lesson('art', { parallelGroup: 'p', durationMinutes: 40 }),
      lesson('music', { teacherId: 't-2', parallelGroup: 'p', durationMinutes: 80 }),
    ];
    expect(errorCode(school({ courses }))).toBe('INVALID_PARALLEL_GROUP');
    const defaulted = [
      lesson('art', { parallelGroup: 'p', durationMinutes: null }),
      lesson('music', { teacherId: 't-2', parallelGroup: 'p', durationMinutes: 40 }),
    ];
    expect(errorCode(school({ courses: defaulted }))).toBe(null);
  });

  it('rejects a parallelGroup that is not a non-empty string', () => {
    expect(errorCode(school({ courses: [lesson('art', { parallelGroup: 7 })] }))).toBe('INVALID_PARALLEL_GROUP');
    expect(errorCode(school({ courses: [lesson('art', { parallelGroup: '' })] }))).toBe('INVALID_PARALLEL_GROUP');
  });
});
