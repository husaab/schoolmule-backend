const { validateCandidate } = require('../../../../services/scheduleSolver/validator');
const { evaluatePreferences } = require('../../../../services/scheduleSolver/rules');
const { generateSchedules } = require('../../../../services/scheduleSolver');
const { baseInput } = require('./fixtures');
const { at, school, lesson, placed, rule, codes } = require('./ruleFixtures');

const MON = 1;
const TUE = 2;
const WED = 3;

describe('RULE_WINDOW', () => {
  const quran = lesson('quran', { name: 'Quran' });
  const mornings = (strength) =>
    rule('window', {
      strength,
      target: { courseIds: ['quran'] },
      params: { mode: 'only', windows: [{ startMin: at(8), endMin: at(12) }] },
    });

  it('a must-only window on the mornings rejects a session that starts after the window ends', () => {
    const input = school({ courses: [quran], rules: [mornings('must')] });
    const sessions = [placed(quran, 0, MON, at(12, 20))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['RULE_WINDOW']);
  });

  it('accepts a session inside the window', () => {
    const input = school({ courses: [quran], rules: [mornings('must')] });
    expect(validateCandidate(input, { sessions: [placed(quran, 0, MON, at(9))] })).toEqual([]);
  });

  it('as prefer gives no violation and one miss', () => {
    const input = school({ courses: [quran], rules: [mornings('prefer')] });
    const sessions = [placed(quran, 0, MON, at(12, 20))];
    expect(validateCandidate(input, { sessions })).toEqual([]);
    expect(evaluatePreferences(input, sessions)).toEqual({
      kept: 0,
      total: 1,
      missed: [{ ruleId: 'rule-1', count: 1 }],
    });
  });
});

describe('RULE_AVAILABILITY', () => {
  const gym = lesson('gym', { name: 'Gym', teacherId: 't-1', classGroupId: 'g-a', roomId: 'r-1' });
  const notWednesday = (target) =>
    rule('availability', {
      target,
      params: { mode: 'never', windows: [{ day: WED, startMin: at(8), endMin: at(15) }] },
    });

  test.each([
    ['a person', { teacherIds: ['t-1'] }],
    ['a group', { classGroupIds: ['g-a'] }],
    ['a place', { roomIds: ['r-1'] }],
  ])('blocks %s', (_label, target) => {
    const input = school({ courses: [gym], rules: [notWednesday(target)] });
    expect(codes(validateCandidate(input, { sessions: [placed(gym, 0, WED, at(9))] }))).toEqual([
      'RULE_AVAILABILITY',
    ]);
    expect(validateCandidate(input, { sessions: [placed(gym, 0, TUE, at(9))] })).toEqual([]);
  });
});

describe('RULE_SPREAD', () => {
  const science = lesson('sci', { name: 'Science', sessionsPerWeek: 2 });

  it('maxPerDay:1 with 2 on Monday is a violation', () => {
    const input = school({
      courses: [science],
      rules: [rule('spread', { target: { courseIds: ['sci'] }, params: { maxPerDay: 1 } })],
    });
    const sessions = [placed(science, 0, MON, at(8)), placed(science, 1, MON, at(10))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['RULE_SPREAD']);
  });

  it('notConsecutiveDays on Monday and Tuesday is a violation, Monday and Wednesday is fine', () => {
    const input = school({
      courses: [science],
      rules: [rule('spread', { target: { courseIds: ['sci'] }, params: { notConsecutiveDays: true } })],
    });
    const monTue = [placed(science, 0, MON, at(8)), placed(science, 1, TUE, at(8))];
    expect(codes(validateCandidate(input, { sessions: monTue }))).toEqual(['RULE_SPREAD']);
    const monWed = [placed(science, 0, MON, at(8)), placed(science, 1, WED, at(8))];
    expect(validateCandidate(input, { sessions: monWed })).toEqual([]);
  });
});

describe('RULE_CONSECUTIVE', () => {
  // Four different lessons for Grade A, all taught by t-1.
  const four = ['l1', 'l2', 'l3', 'l4'].map((id) => lesson(id));
  const maxThree = rule('consecutive', { target: { teacherIds: ['t-1'] }, params: { maxInRow: 3 } });

  it('maxInRow:3 with 4 lessons back to back is a violation', () => {
    const input = school({ courses: four, rules: [maxThree] });
    const sessions = four.map((c, i) => placed(c, 0, MON, at(8) + i * 40));
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['RULE_CONSECUTIVE']);
  });

  it('4 lessons with a 15-minute gap after the second are fine', () => {
    const input = school({ courses: four, rules: [maxThree] });
    const starts = [at(8), at(8, 40), at(9, 35), at(10, 15)]; // 09:20 + 15 min gap = 09:35
    const sessions = four.map((c, i) => placed(c, 0, MON, starts[i]));
    expect(validateCandidate(input, { sessions })).toEqual([]);
  });

  it('on a place: 4 sessions back to back in one room with maxInRow:3 is a violation', () => {
    // Different teachers and groups, same room.
    const inGym = [
      lesson('p1', { classGroupId: 'g-a', teacherId: 't-1', roomId: 'r-1' }),
      lesson('p2', { classGroupId: 'g-b', teacherId: 't-2', roomId: 'r-1' }),
      lesson('p3', { classGroupId: 'g-c', teacherId: 't-3', roomId: 'r-1' }),
      lesson('p4', { classGroupId: 'g-a', teacherId: 't-2', roomId: 'r-1' }),
    ];
    const input = school({
      courses: inGym,
      rules: [rule('consecutive', { target: { roomIds: ['r-1'] }, params: { maxInRow: 3 } })],
    });
    const sessions = inGym.map((c, i) => placed(c, 0, MON, at(8) + i * 40));
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['RULE_CONSECUTIVE']);
  });
});

describe('RULE_LOAD', () => {
  it('a group with maxPerDay:1 across 2 games is a violation', () => {
    const gameAB = lesson('game-ab', { classGroupId: 'g-a', classGroupIds: ['g-a', 'g-b'], teacherId: 't-1' });
    const gameAC = lesson('game-ac', { classGroupId: 'g-a', classGroupIds: ['g-a', 'g-c'], teacherId: 't-2' });
    const input = school({
      courses: [gameAB, gameAC],
      rules: [rule('load', { target: { classGroupIds: ['g-a'] }, params: { maxPerDay: 1 } })],
    });
    const sessions = [placed(gameAB, 0, MON, at(8)), placed(gameAC, 0, MON, at(10))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['RULE_LOAD']);
    const apart = [placed(gameAB, 0, MON, at(8)), placed(gameAC, 0, TUE, at(10))];
    expect(validateCandidate(input, { sessions: apart })).toEqual([]);
  });
});

describe('RULE_SAME_TIME', () => {
  it('a lesson that starts at a different time on one day is a violation', () => {
    const quran = lesson('quran', { name: 'Quran', sessionsPerWeek: 3 });
    const input = school({
      courses: [quran],
      rules: [rule('same_time', { target: { courseIds: ['quran'] } })],
    });
    const drift = [placed(quran, 0, MON, at(8)), placed(quran, 1, TUE, at(8)), placed(quran, 2, WED, at(8, 40))];
    expect(codes(validateCandidate(input, { sessions: drift }))).toEqual(['RULE_SAME_TIME']);
    const steady = [placed(quran, 0, MON, at(8)), placed(quran, 1, TUE, at(8)), placed(quran, 2, WED, at(8))];
    expect(validateCandidate(input, { sessions: steady })).toEqual([]);
  });
});

describe('RULE_ORDER', () => {
  it('gym before math on the same day for the same group is a violation', () => {
    const math = lesson('math', { name: 'Math', teacherId: 't-1' });
    const gym = lesson('gym', { name: 'Gym', teacherId: 't-2' });
    const input = school({
      courses: [math, gym],
      rules: [rule('order', { target: { courseIds: ['gym'] }, params: { beforeActivityIds: ['math'] } })],
    });
    const wrong = [placed(gym, 0, MON, at(8)), placed(math, 0, MON, at(8, 40))];
    expect(codes(validateCandidate(input, { sessions: wrong }))).toEqual(['RULE_ORDER']);
    const right = [placed(math, 0, MON, at(8)), placed(gym, 0, MON, at(8, 40))];
    expect(validateCandidate(input, { sessions: right })).toEqual([]);
  });
});

describe('COMBINED_GROUP_OVERLAP', () => {
  const combined = lesson('assembly-ab', { name: 'Choir', classGroupId: 'g-a', classGroupIds: ['g-a', 'g-b'], teacherId: 't-1' });
  const forB = lesson('math-b', { name: 'Math', classGroupId: 'g-b', teacherId: 't-2' });

  it('a combined lesson for groups A and B at the same time as a lesson for B is a violation', () => {
    const input = school({ courses: [combined, forB] });
    const sessions = [placed(combined, 0, MON, at(8)), placed(forB, 0, MON, at(8))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['COMBINED_GROUP_OVERLAP']);
  });

  it('is fine when they do not overlap', () => {
    const input = school({ courses: [combined, forB] });
    const sessions = [placed(combined, 0, MON, at(8)), placed(forB, 0, MON, at(8, 40))];
    expect(validateCandidate(input, { sessions })).toEqual([]);
  });

  it('a combined lesson intrudes on a break that only its second group has', () => {
    const input = school({
      courses: [combined],
      fixedBlocks: [{ label: 'Recess', day: MON, startMin: at(8, 20), endMin: at(8, 40), classGroupIds: ['g-b'] }],
    });
    const sessions = [placed(combined, 0, MON, at(8))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['FIXED_BLOCK_INTRUSION']);
  });
});

describe('PARALLEL_MISMATCH', () => {
  const art = lesson('art', { name: 'Art', teacherId: 't-1', parallelGroup: 'split-1' });
  const music = lesson('music', { name: 'Music', teacherId: 't-2', parallelGroup: 'split-1' });

  it('two activities in the same parallelGroup at different times are a violation', () => {
    const input = school({ courses: [art, music] });
    const sessions = [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8, 40))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['PARALLEL_MISMATCH']);
  });

  it('at the same time in the same group, they are not a CLASS_OVERLAP', () => {
    const input = school({ courses: [art, music] });
    const sessions = [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8))];
    expect(validateCandidate(input, { sessions })).toEqual([]);
  });

  describe('sessionIndex must number each member 0 to sessionsPerWeek - 1', () => {
    const art2 = { ...art, sessionsPerWeek: 2 };
    const music2 = { ...music, sessionsPerWeek: 2 };
    const input = () => school({ courses: [art2, music2] });

    it('a member without sessionIndex is a violation, even when its partners are apart', () => {
      const sessions = [
        placed(art2, 0, MON, at(8)),
        placed(art2, 1, TUE, at(8)),
        placed(music2, 0, WED, at(8)),
        placed(music2, 1, 4, at(8)),
      ].map((s) => {
        const copy = { ...s };
        delete copy.sessionIndex;
        return copy;
      });
      expect(codes(validateCandidate(input(), { sessions }))).toEqual(['PARALLEL_MISMATCH', 'PARALLEL_MISMATCH']);
    });

    it('a repeated sessionIndex is a violation', () => {
      const sessions = [
        placed(art2, 0, MON, at(8)),
        placed(art2, 0, TUE, at(8)),
        placed(music2, 0, MON, at(8)),
        placed(music2, 1, 4, at(8)),
      ];
      expect(codes(validateCandidate(input(), { sessions }))).toEqual(['PARALLEL_MISMATCH']);
    });

    it('a full numbering that lines up is clean', () => {
      const sessions = [
        placed(art2, 0, MON, at(8)),
        placed(art2, 1, TUE, at(8)),
        placed(music2, 0, MON, at(8)),
        placed(music2, 1, TUE, at(8)),
      ];
      expect(validateCandidate(input(), { sessions })).toEqual([]);
    });
  });

  it('members still check their own teacher', () => {
    const sameTeacher = { ...music, teacherId: 't-1' };
    const input = school({ courses: [art, sameTeacher] });
    const sessions = [placed(art, 0, MON, at(8)), placed(sameTeacher, 0, MON, at(8))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['TEACHER_OVERLAP']);
  });

  it('a member still clashes with a lesson outside its parallel group', () => {
    const other = lesson('english', { name: 'English', teacherId: 't-3' });
    const input = school({ courses: [art, music, other] });
    const sessions = [placed(art, 0, MON, at(8)), placed(music, 0, MON, at(8)), placed(other, 0, MON, at(8))];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['CLASS_OVERLAP', 'CLASS_OVERLAP']);
  });
});

describe('legacy fixtures', () => {
  it('a hand-built schedule for the base fixture validates clean', () => {
    const input = baseInput();
    const math = input.courses[0];
    const sessions = [placed(math, 0, 1, 480), placed(math, 1, 1, 520)];
    expect(validateCandidate(input, { sessions })).toEqual([]);
  });

  it('every candidate the JS engine builds for the base fixture validates clean', () => {
    const input = baseInput({ config: { snapMinutes: 5, defaultCourseDurationMinutes: 40, seed: 3, candidateCount: 3, timeBudgetMs: 2000 } });
    const result = generateSchedules(input);
    expect(result.ok).toBe(true);
    for (const cand of result.candidates) expect(validateCandidate(input, cand)).toEqual([]);
  });

  it('legacy overlaps keep their old codes', () => {
    const input = baseInput();
    const math = input.courses[0];
    const sessions = [placed(math, 0, 1, 480), placed(math, 1, 1, 500)];
    expect(codes(validateCandidate(input, { sessions }))).toEqual(['TEACHER_OVERLAP', 'CLASS_OVERLAP']);
  });
});
