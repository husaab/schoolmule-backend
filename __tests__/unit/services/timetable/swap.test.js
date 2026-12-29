// Unit: checking a hand swap of two lessons (services/timetable/swap.js).
// The web swaps first and asks after, so `sessions` is the week after the swap.

const { checkSwap, checkSwapInput, cleanSessions, swapSessions, SwapError, SWAPPED } = require('../../../../services/timetable/swap');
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
