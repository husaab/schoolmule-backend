// Unit: why nothing fits, from the solver's core, in plain words with names
// (services/timetable/causes.js).

const { usableCore, describeCore, nothingWorded } = require('../../../../services/timetable/causes');
const { compileSetup } = require('../../../../services/timetable/compile');
const { naming } = require('../../../../services/timetable/naming');
const { k8Setup, birchSetup, at } = require('./setupFixtures');

const say = (setup, core, { pins } = {}) => {
  const { input, idMap } = compileSetup(setup);
  if (pins) input.pins = pins;
  return describeCore(core, { input, n: naming({ input, idMap, setup }) });
};

describe('usableCore', () => {
  it('treats an explain error, an unknown, an empty core and unknown items as no explanation', () => {
    expect(usableCore({ core: [], minimal: false, error: 'EXPLAIN_MODEL_INVALID' })).toBeNull();
    expect(usableCore({ core: [], minimal: false, unknown: true })).toBeNull();
    expect(usableCore({ core: [], minimal: true })).toBeNull();
    expect(usableCore({ core: [{ type: 'something_new' }] })).toBeNull();
    expect(usableCore(null)).toBeNull();
    expect(usableCore({ core: [{ type: 'teacher_days', teacherId: 'x' }, { type: 'something_new' }] })).toEqual([{ type: 'teacher_days', teacherId: 'x' }]);
  });
});

describe('describeCore', () => {
  it("puts a person's lessons against the periods they're in, with the numbers", () => {
    const setup = k8Setup();
    setup.rules.push({
      id: 'chen-mornings', kind: 'availability', strength: 'must', target: { peopleIds: ['ms-chen'] },
      params: { mode: 'only', windows: ['mon', 'tue', 'thu'].map((dayId) => ({ dayId, startMin: at(8, 30), endMin: at(12, 5) })) },
      source: { quote: 'x' }, text: 'Ms. Chen only comes Monday, Tuesday and Thursday mornings',
    });
    const core = [{ type: 'teacher_windows', teacherId: 'ms-chen' }, ...[1, 2, 3, 4, 5, 6, 7, 8].map((g) => ({ type: 'course_demand', courseId: `g${g}-french` }))];
    expect(say(setup, core)).toEqual([{
      text: "Ms. Chen teaches French to 8 classes, 3 times a week. That's 24 lessons, but Ms. Chen is in for only 15 periods. That comes from \"Ms. Chen only comes Monday, Tuesday and Thursday mornings\".",
      numbers: { needed: 24, available: 15, neededLabel: 'French lessons needed', availableLabel: 'Periods Ms. Chen is in' },
    }]);
  });

  it("names a day off by the rule's own words", () => {
    expect(say(birchSetup(), [{ type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }])).toEqual([
      { text: 'Mr. Patel isn\'t free when Gym for Grade 4 can happen. That comes from "Mr. Patel doesn\'t teach on Wednesdays".' },
    ]);
  });

  it("says a person's most a day against their lessons", () => {
    const setup = birchSetup();
    setup.people[0].maxPerDay = 1;
    setup.activities[0].perWeek = 3;
    expect(say(setup, [{ type: 'rule', ruleId: 'limits:mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }])).toEqual([{
      text: 'Mr. Patel takes at most 1 a day on 2 days, so 2 a week, but has 3 lessons.',
      numbers: { needed: 3, available: 2, neededLabel: 'Lessons Mr. Patel teaches', availableLabel: 'Most Mr. Patel takes' },
    }]);
  });

  it('quotes a rule, names a break, and a fixed block with no name by its time', () => {
    expect(say(k8Setup(), [{ type: 'rule', ruleId: 'quran-morning' }, { type: 'fixed_block', label: 'Lunch' }, { type: 'course_demand', courseId: 'g1-quran' }])).toEqual([
      { text: 'Your rule "Quran is before lunch, for every class" can\'t be kept with everything else.' },
      { text: 'Lunch takes time that Quran for Grade 1 needs.' },
    ]);
    expect(say(k8Setup(), [{ type: 'fixed_block', label: null, index: 0 }, { type: 'course_demand', courseId: 'g1-math' }])).toEqual([
      { text: 'A fixed block on Monday, 9:50 to 10:05, takes time that Math for Grade 1 needs.' },
    ]);
  });

  it('says a moved lesson that cannot stay', () => {
    const pins = [{ courseId: 'g4-gym', sessionIndex: 0, day: 3, startMin: at(8, 30), teacherId: 'mr-patel', roomId: 'gym' }];
    expect(say(birchSetup(), [{ type: 'pin', courseId: 'g4-gym', sessionIndex: 0 }], { pins })).toEqual([
      { text: "The Gym lesson you moved to Wednesday at 8:30 can't stay there." },
    ]);
  });

  it('falls back to the lessons that do not fit together', () => {
    expect(say(k8Setup(), [{ type: 'course_demand', courseId: 'g1-math' }, { type: 'course_demand', courseId: 'g1-english' }])).toEqual([
      { text: "Math for Grade 1 and English for Grade 1 don't fit together in the week." },
    ]);
  });

  it('never names a stand-in, and words nothing it does not know', () => {
    expect(say(birchSetup(), [{ type: 'teacher_days', teacherId: 'nobody:x' }, { type: 'mystery' }])).toEqual([]);
    const text = JSON.stringify(say(k8Setup(), [{ type: 'course_demand', courseId: 'g1-math' }]));
    expect(text).not.toMatch(/No one|\u2014|nobody:/);
  });

  it('keeps to 4 causes', () => {
    const core = [1, 2, 3, 4, 5, 6].map((g) => ({ type: 'rule', ruleId: 'quran-morning' }))
      .concat(['Lunch', 'Recess'].map((label) => ({ type: 'fixed_block', label })))
      .concat([{ type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g1-gym' }, { type: 'course_demand', courseId: 'g1-french' }]);
    const out = say(k8Setup(), core);
    expect(out.length).toBeLessThanOrEqual(4);
    expect(new Set(out.map((c) => c.text)).size).toBe(out.length);
  });
});

describe('describeCore for the planner (a solver input with names)', () => {
  const input = {
    config: { snapMinutes: 5, defaultCourseDurationMinutes: 40 },
    days: [1, 2].map((day) => ({ day, fillableRanges: [{ startMin: 480, endMin: 600 }] })),
    fixedBlocks: [], rooms: [],
    teachers: [{ teacherId: 't-1', name: 'Test Teacher', maxMinutesPerWeek: 60 }],
    classGroups: [{ classGroupId: 'g-1', name: 'Grade 1' }],
    courses: [{ courseId: 'c-1', classGroupId: 'g-1', name: 'Math', sessionsPerWeek: 2, teacherId: 't-1', maxPerDay: 2 }],
    pins: [],
    periodRules: [{ teacherId: 't-1', classGroupId: 'g-1', kind: 'free', startMin: 480, endMin: 520, minPerWeek: 1 }],
  };
  const n = naming({ input });

  it("puts a teacher's weekly minutes against their lessons", () => {
    expect(describeCore([{ type: 'teacher_cap', teacherId: 't-1' }, { type: 'course_demand', courseId: 'c-1' }], { input, n })).toEqual([{
      text: 'Test Teacher teaches at most 1 hour a week, but has 1 hour 20 minutes of lessons.',
      numbers: { needed: 80, available: 60, neededLabel: 'Minutes Test Teacher teaches', availableLabel: 'Most minutes for Test Teacher' },
    }]);
  });

  it('says a period rule by its place, and one lesson that does not fit', () => {
    expect(describeCore([{ type: 'period_rule', ruleId: null, index: 0 }, { type: 'course_demand', courseId: 'c-1' }], { input, n })).toEqual([
      { text: "Test Teacher has to keep 1 period free from 8:00 to 8:40 each week, and that can't fit with everything else." },
      { text: "Math for Grade 1 doesn't fit in the week." },
    ]);
  });
});

describe('nothingWorded', () => {
  it("says it in the template's words", () => {
    const { input, idMap } = compileSetup(birchSetup());
    expect(nothingWorded(naming({ input, idMap, setup: birchSetup() }))).toBe("These lessons don't fit in the week as set up. Try fewer lessons or more open time.");
  });
});
