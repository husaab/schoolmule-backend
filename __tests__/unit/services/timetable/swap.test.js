// Unit: checking a hand swap of two lessons (services/timetable/swap.js).
// The web swaps first and asks after, so `sessions` is the week after the swap.

const { checkSwap, checkSwapInput, cleanSessions, swapSessions, fromCourses, SwapError, SWAPPED } = require('../../../../services/timetable/swap');
const { validateCandidate } = require('../../../../services/scheduleSolver/validator');
const { naming } = require('../../../../services/timetable/naming');
const { birchSetup, birchWeek, at } = require('./setupFixtures');

const swapped = (a, b, week = birchWeek()) => swapSessions(week, a, b);
const key = (s) => `${s.courseId}:${s.sessionIndex}`;

describe('checkSwap', () => {
  it('refuses Gym onto Wednesday, naming the teacher, and gives back the week before', () => {
    const out = checkSwap(birchSetup(), swapped('g4-gym:0', 'g4-math:2'), 'g4-gym:0', 'g4-math:2');
    expect(out.tone).toBe('error');
    expect(out.message).toBe("Can't move Gym to Wednesday: Mr. Patel doesn't teach on Wednesdays.");
    expect(out.sessions).toEqual(birchWeek());
  });

  it('allows Math right after lunch with a warning that names the preference', () => {
    const after = swapped('g4-math:2', 'g4-english:2');
    const out = checkSwap(birchSetup(), after, 'g4-math:2', 'g4-english:2');
    expect(out.tone).toBe('warn');
    expect(out.message).toBe('Swapped, but "Math isn\'t right after lunch" isn\'t kept now.');
    expect(out.sessions).toEqual(after);
  });

  it('says everything still fits after a clean swap', () => {
    const after = swapped('g4-math:0', 'g4-english:0');
    const out = checkSwap(birchSetup(), after, 'g4-math:0', 'g4-english:0');
    expect(out).toEqual({ tone: 'ok', message: SWAPPED, sessions: after });
    expect(SWAPPED).toBe('Swapped. Everything still fits.');
  });

  it('counts only what the swap changed: a preference already missed is no warning', () => {
    // Math already sits right after lunch on Wednesday; swapping two other lessons keeps it there.
    const week = swapped('g4-math:2', 'g4-english:2');
    const after = swapped('g4-math:0', 'g4-english:0', week);
    expect(checkSwap(birchSetup(), after, 'g4-math:0', 'g4-english:0').tone).toBe('ok');
  });

  it('names a clash with another lesson in words', () => {
    // Move Gym on top of nothing new: put Monday's Gym into Monday's lunch.
    const week = birchWeek().map((s) => (key(s) === 'g4-math:0' ? { ...s, startMin: at(11, 10), endMin: at(11, 50) } : s));
    const out = checkSwap(birchSetup(), swapped('g4-math:0', 'g4-english:0', week), 'g4-math:0', 'g4-english:0');
    expect(out.tone).toBe('error');
    expect(out.message).toBe("Can't move English to 11:10: that's during Lunch.");
  });

  it('refuses a request that is not two lessons of the week', () => {
    const after = birchWeek();
    expect(() => checkSwap(birchSetup(), after, 'g4-math:0', 'g4-math:0')).toThrow(SwapError);
    expect(() => checkSwap(birchSetup(), after, 'g4-math:0', 'nope:9')).toThrow(/Pick two different lessons/);
    expect(() => checkSwap(birchSetup(), 'not a week', 'g4-math:0', 'g4-english:0')).toThrow(SwapError);
  });
});

describe('cleanSessions', () => {
  it('keeps only the fields a lesson has', () => {
    const [s] = cleanSessions([{ ...birchWeek()[0], extra: '<b>x</b>', setup: { big: true } }]);
    expect(Object.keys(s).sort()).toEqual(['classGroupId', 'courseId', 'courseName', 'day', 'endMin', 'roomId', 'sessionIndex', 'startMin', 'teacherId']);
  });

  it('refuses a lesson that is not one, the same lesson twice, and too many', () => {
    const one = birchWeek()[0];
    for (const bad of [[{ ...one, day: 9 }], [{ ...one, startMin: 'x' }], [{ ...one, endMin: one.startMin }], [one, { ...one }], [], [null]]) {
      expect(() => cleanSessions(bad)).toThrow(SwapError);
    }
    expect(() => cleanSessions(Array.from({ length: 2001 }, (_, i) => ({ ...one, sessionIndex: i })))).toThrow(SwapError);
  });
});

describe('checkSwapInput (the planner)', () => {
  it('works on a solver input alone, with its names', () => {
    const input = {
      config: { snapMinutes: 5, defaultCourseDurationMinutes: 40 },
      days: [1, 2, 3].map((day) => ({ day, fillableRanges: [{ startMin: at(8, 30), endMin: at(13, 10) }] })),
      fixedBlocks: [],
      teachers: [{ teacherId: 't-patel', name: 'Mr. Patel', allowedDays: [1, 2] }, { teacherId: 't-test', name: 'Test Teacher' }],
      rooms: [],
      classGroups: [{ classGroupId: 'g4', name: 'Grade 4' }],
      courses: [
        { courseId: 'gym', classGroupId: 'g4', name: 'Gym', sessionsPerWeek: 1, teacherId: 't-patel', maxPerDay: 1 },
        { courseId: 'math', classGroupId: 'g4', name: 'Math', sessionsPerWeek: 1, teacherId: 't-test', maxPerDay: 1 },
      ],
      pins: [],
      periodRules: [],
    };
    const week = [
      { courseId: 'gym', sessionIndex: 0, classGroupId: 'g4', day: 1, startMin: at(8, 30), endMin: at(9, 10), teacherId: 't-patel', roomId: null },
      { courseId: 'math', sessionIndex: 0, classGroupId: 'g4', day: 3, startMin: at(8, 30), endMin: at(9, 10), teacherId: 't-test', roomId: null },
    ];
    const out = checkSwapInput(input, swapSessions(week, 'gym:0', 'math:0'), 'gym:0', 'math:0', naming({ input }));
    expect(out.tone).toBe('error');
    expect(out.message).toBe("Can't move Gym to Wednesday: Mr. Patel doesn't teach on Wednesdays.");
  });
});

describe('fromCourses: what a lesson is comes from the setup, never the client', () => {
  // Two classes share the gym (the reviewer's case): a forged roomId: null hid the clash.
  const input = {
    config: { snapMinutes: 5, defaultCourseDurationMinutes: 40 },
    days: [{ day: 1, fillableRanges: [{ startMin: 480, endMin: 600 }] }],
    fixedBlocks: [], periodRules: [], pins: [], rules: [],
    teachers: [{ teacherId: 't1', name: 'Test Teacher' }, { teacherId: 't2', name: 'Mr. Patel' }],
    rooms: [{ roomId: 'gym', name: 'Gym' }],
    classGroups: [{ classGroupId: 'g1', name: 'Grade 1' }, { classGroupId: 'g2', name: 'Grade 2' }],
    courses: [
      { courseId: 'c1', classGroupId: 'g1', name: 'Gym', sessionsPerWeek: 1, durationMinutes: 40, maxPerDay: 1, teacherId: 't1', roomId: 'gym' },
      { courseId: 'c2', classGroupId: 'g2', name: 'Gym', sessionsPerWeek: 1, durationMinutes: 40, maxPerDay: 1, teacherId: 't2', roomId: 'gym' },
      { courseId: 'c3', classGroupId: 'g1', classGroupIds: ['g1', 'g2'], name: 'Assembly', sessionsPerWeek: 1, maxPerDay: 1, teacherCandidateIds: ['t1', 't2'] },
    ],
  };
  const lesson = (courseId, startMin, extra = {}) => ({ courseId, sessionIndex: 0, classGroupId: 'g1', day: 1, startMin, endMin: startMin + 40, teacherId: 't1', roomId: null, ...extra });

  it("puts back the course's room, so two lessons in the gym at once still clash", () => {
    const forged = [lesson('c1', 480, { roomId: 'gym' }), lesson('c2', 480, { classGroupId: 'g2', teacherId: 't2', roomId: null })];
    expect(validateCandidate(input, { sessions: cleanSessions(forged) }).map((v) => v.code)).not.toContain('ROOM_OVERLAP');
    const fixed = fromCourses(input, cleanSessions(forged));
    expect(fixed.map((s) => s.roomId)).toEqual(['gym', 'gym']);
    expect(validateCandidate(input, { sessions: fixed }).map((v) => v.code)).toContain('ROOM_OVERLAP');
  });

  it("replaces the class, name, assigned teacher and length; keeps a pool's teacher", () => {
    const [a, b] = fromCourses(input, [
      lesson('c2', 480, { classGroupId: 'g1', courseName: 'Free period', teacherId: 't1', endMin: 600, roomId: 'elsewhere' }),
      lesson('c3', 520, { teacherId: 't2', classGroupIds: ['g9'], courseName: 'x' }),
    ]);
    expect(a).toMatchObject({ classGroupId: 'g2', courseName: 'Gym', teacherId: 't2', roomId: 'gym', startMin: 480, endMin: 520 });
    expect(b).toMatchObject({ classGroupId: 'g1', classGroupIds: ['g1', 'g2'], courseName: 'Assembly', teacherId: 't2', roomId: null, endMin: 560 });
    const [c] = fromCourses(input, [lesson('c1', 480, { classGroupIds: ['g1', 'g2'] })]);
    expect(c).not.toHaveProperty('classGroupIds');
  });

  it('refuses a lesson of a course the setup does not have', () => {
    expect(() => fromCourses(input, [lesson('nope', 480)])).toThrow(SwapError);
  });

  it('check-swap answers with the lessons as the setup says they are', () => {
    const after = swapped('g4-math:0', 'g4-english:0').map((s) => (s.courseId === 'g4-gym' ? { ...s, classGroupId: 'g9', courseName: 'Recess', roomId: null } : s));
    const out = checkSwap(birchSetup(), after, 'g4-math:0', 'g4-english:0');
    expect(out.tone).toBe('ok');
    for (const s of out.sessions.filter((x) => x.courseId === 'g4-gym')) expect(s).toMatchObject({ classGroupId: 'g4', courseName: 'Gym', roomId: 'gym' });
  });
});
