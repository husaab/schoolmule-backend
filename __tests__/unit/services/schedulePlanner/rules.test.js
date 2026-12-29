// The Schedule Planner's Must and Prefer rules: reading a body, the checks
// (validateSetup's, for one rule), what a delete does to a rule, the solver
// rules generate sends, and the words for a rule with none stored.

const {
  readRule, ruleProblem, pruneRule, compileRules, namesSetup, ruleText, mapRule,
} = require('../../../../services/schedulePlanner/rules');

const known = () => ({
  teacherIds: new Set(['t1', 't2']),
  classGroupIds: new Set(['g4', 'g5']),
  courseIds: new Set(['math', 'pe']),
  roomIds: new Set(['gym']),
});

const problem = (body) => {
  const { rule, problem: early } = readRule(body);
  return early || ruleProblem(rule, known());
};

const availability = (over = {}) => ({
  kind: 'availability',
  strength: 'must',
  target: { teacherIds: ['t1'] },
  params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] },
  ...over,
});

// The planner as the database has it: rows, as the queries return them.
const rows = () => ({
  settings: { defaultDurationMinutes: 40 },
  teachers: [
    { planner_teacher_id: 't1', display_name: 'Test Teacher' },
    { planner_teacher_id: 't2', display_name: 'Other Teacher' },
  ],
  rooms: [{ room_id: 'gym', name: 'Gym' }],
  groups: [{ class_group_id: 'g4', name: 'Grade 4' }, { class_group_id: 'g5', name: 'Grade 5' }],
  courses: [
    { course_id: 'math', class_group_id: 'g4', class_group_ids: ['g4'], name: 'Math', sessions_per_week: 2, assigned_teacher_id: 't1', candidate_teacher_ids: [] },
    { course_id: 'pe', class_group_id: 'g4', class_group_ids: ['g4', 'g5'], name: 'PE', sessions_per_week: 1, assigned_teacher_id: null, candidate_teacher_ids: ['t2'], required_room_id: 'gym' },
  ],
  days: [
    { day_of_week: 3, fillable_ranges: [{ startMin: 510, endMin: 900 }] },
    { day_of_week: 1, fillable_ranges: [{ startMin: 510, endMin: 900 }] },
  ],
  blocks: [{ fixed_block_id: 'lunch', label: 'Lunch', day_of_week: 1, start_min: 685, end_min: 725, class_group_ids: [] }],
});

describe('readRule and ruleProblem', () => {
  it('takes a rule as the web sends it, and stores a window day as an ISO weekday', () => {
    const { rule, problem: early } = readRule(availability({ text: '  Test Teacher: not available on Wednesday ' }));
    expect(early).toBeNull();
    expect(ruleProblem(rule, known())).toBeNull();
    expect(rule).toEqual({
      kind: 'availability',
      strength: 'must',
      weight: null,
      target: { teacherIds: ['t1'] },
      params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] },
      text: 'Test Teacher: not available on Wednesday',
    });
    // A window with no day is every day; a day id of a weekday number reads as that weekday.
    expect(readRule(availability({ params: { mode: 'only', windows: [{ startMin: 510, endMin: 600 }] } })).rule.params.windows)
      .toEqual([{ startMin: 510, endMin: 600 }]);
    expect(readRule(availability({ params: { mode: 'only', windows: [{ dayId: '2', startMin: 510, endMin: 600 }] } })).rule.params.windows)
      .toEqual([{ day: 2, startMin: 510, endMin: 600 }]);
  });

  it('refuses a weight past 100, the most the planner keeps', () => {
    expect(problem(availability({ strength: 'prefer', weight: 100 }))).toBeNull();
    expect(problem(availability({ strength: 'prefer', weight: 101 }))).toBe('A rule can have a weight of at most 100.');
    expect(problem(availability({ strength: 'prefer', weight: 1e9, text: 'No Wednesdays' })))
      .toBe('The rule "No Wednesdays" can have a weight of at most 100.');
    // A Must keeps no weight, so a big one there is simply dropped.
    expect(readRule(availability({ weight: 1e9 })).rule.weight).toBeNull();
  });

  it('keeps a weight only on a Prefer, drops empty and repeated ids, and empty words', () => {
    expect(readRule(availability({ weight: 30 })).rule.weight).toBeNull();
    expect(readRule(availability({ strength: 'prefer' })).rule.weight).toBeNull();
    expect(readRule(availability({ strength: 'prefer', weight: 30 })).rule.weight).toBe(30);
    expect(readRule(availability({ target: { teacherIds: ['t1', 't1'], classGroupIds: [] } })).rule.target).toEqual({ teacherIds: ['t1'] });
    expect(readRule(availability({ text: '   ' })).rule.text).toBeNull();
    expect(readRule({ kind: 'same_time', strength: 'must', target: { courseIds: ['math'] } }).rule.params).toEqual({});
  });

  it("words its problems the way validateSetup does, for a school", () => {
    expect(problem(availability({ kind: 'sometimes' }))).toBe("A rule is of a kind we don't know.");
    expect(problem(availability({ strength: 'maybe', text: 'No Wednesdays' }))).toBe('The rule "No Wednesdays" must be Must or Prefer.');
    expect(problem(availability({ target: { teacherIds: ['t9'] } }))).toBe("A rule names a teacher that isn't in your list.");
    expect(problem(availability({ target: { peopleIds: ['t1'] } }))).toBe("A rule has a target we don't know.");
    expect(problem(availability({ target: 'everyone' }))).toBe('A rule needs a target.');
    expect(problem(availability({ params: { mode: 'never', windows: [{ day: 8, startMin: 510, endMin: 900 }] } })))
      .toBe("A rule names a day that isn't in your list.");
    expect(problem(availability({ params: { mode: 'never', windows: [{ day: '3', startMin: 510, endMin: 900 }] } })))
      .toBe("A rule names a day that isn't in your list.");
    expect(problem(availability({ params: { mode: 'never', windows: [{ dayId: 'wed', startMin: 510, endMin: 900 }] } })))
      .toBe("A rule names a day that isn't in your list.");
    expect(problem(availability({ params: { mode: 'never', windows: [{ day: 3, dayId: '3', startMin: 510, endMin: 900 }] } })))
      .toBe("A rule has a time we can't read.");
    expect(problem({ kind: 'order', strength: 'must', target: { courseIds: ['pe'] }, params: { beforeActivityIds: ['art'] } }))
      .toBe("A rule names a subject that isn't in your list.");
    expect(problem(availability({ params: 'never' }))).toBe("A rule has settings we can't read.");
    expect(problem(null)).toBe("That rule can't be read.");
    expect(problem([availability()])).toBe("That rule can't be read.");
  });

  it('sends spares to the teacher and "right after a break" to a time window', () => {
    expect(problem({ kind: 'load', strength: 'must', target: { teacherIds: ['t1'] }, params: { maxSparesPerDay: 0 } }))
      .toBe('Set spares a day on the teacher, in the Teachers tab.');
    expect(problem({ kind: 'avoid_after', strength: 'must', target: { courseIds: ['math'] }, params: { breakId: 'lunch' } }))
      .toBe('In the planner, say this with "When lessons can happen": pick the time right after the break.');
  });

  it('refuses words that are not words, or too many of them', () => {
    expect(problem(availability({ text: 42 }))).toBe('A rule needs its sentence in words.');
    expect(problem(availability({ text: 'x'.repeat(1001) }))).toBe('A rule can say at most 1000 characters.');
  });
});

describe('pruneRule: a teacher, class, room or course is deleted', () => {
  const rule = (kind, target, params = {}) => ({ kind, strength: 'must', target, params, text: 'Old words' });

  it('takes the id off a rule about several people, groups or places', () => {
    expect(pruneRule(rule('availability', { teacherIds: ['t1', 't2'] }), { teacherIds: ['t1'] }))
      .toEqual({ target: { teacherIds: ['t2'] }, params: {} });
    expect(pruneRule(rule('consecutive', { teacherIds: ['t1'], classGroupIds: ['g4'] }), { teacherIds: ['t1'] }))
      .toEqual({ target: { classGroupIds: ['g4'] }, params: {} });
  });

  it('removes a rule that would be left about no one, rather than about everyone', () => {
    expect(pruneRule(rule('load', { teacherIds: ['t1'] }, { maxPerDay: 3 }), { teacherIds: ['t1'] })).toEqual({ remove: true });
    expect(pruneRule(rule('availability', { roomIds: ['gym'] }), { roomIds: ['gym'] })).toEqual({ remove: true });
  });

  it("removes a lesson rule whose narrowing list empties, since it would then cover more lessons", () => {
    expect(pruneRule(rule('window', { courseIds: ['math'], teacherIds: ['t1'] }), { teacherIds: ['t1'] })).toEqual({ remove: true });
    expect(pruneRule(rule('spread', { classGroupIds: ['g5'] }, { maxPerDay: 1 }), { classGroupIds: ['g5'] })).toEqual({ remove: true });
    expect(pruneRule(rule('same_time', { courseIds: ['math', 'pe'] }), { courseIds: ['math'] }))
      .toEqual({ target: { courseIds: ['pe'] }, params: {} });
  });

  it('takes a course off the lessons an order rule puts first, and removes the rule when none are left', () => {
    expect(pruneRule(rule('order', { courseIds: ['pe'] }, { beforeActivityIds: ['math', 'art'] }), { courseIds: ['math'] }))
      .toEqual({ target: { courseIds: ['pe'] }, params: { beforeActivityIds: ['art'] } });
    expect(pruneRule(rule('order', { courseIds: ['pe'] }, { beforeActivityIds: ['math'] }), { courseIds: ['math'] })).toEqual({ remove: true });
  });

  it('leaves alone a rule that never named it, the "everyone" rules included', () => {
    expect(pruneRule(rule('availability', { teacherIds: ['t2'] }), { teacherIds: ['t1'] })).toBeNull();
    expect(pruneRule(rule('consecutive', {}, { maxInRow: 3 }), { teacherIds: ['t1'], courseIds: ['math'] })).toBeNull();
  });
});

describe('compileRules: the rules generate sends the solver', () => {
  const stored = (over) => ({ rule_id: 'r1', kind: 'window', strength: 'must', weight: null, target: {}, params: {}, text: null, ...over });
  const compile = (list) => compileRules(list, { known: known(), names: namesSetup(rows()), teacherIds: ['t1', 't2'], classGroupIds: ['g4', 'g5'] });

  it('keeps ids and strength, gives a Prefer its weight (10 unless set) and every rule its words', () => {
    const out = compile([
      stored({ rule_id: 'r1', kind: 'window', strength: 'prefer', target: { courseIds: ['math'] }, params: { mode: 'only', windows: [{ startMin: 510, endMin: 590 }] } }),
      stored({ rule_id: 'r2', kind: 'availability', target: { teacherIds: ['t1'] }, params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] }, text: 'No Wednesdays for Test Teacher' }),
      stored({ rule_id: 'r3', kind: 'order', strength: 'prefer', weight: 40, target: { courseIds: ['pe'] }, params: { beforeActivityIds: ['math'] } }),
    ]);
    expect(out).toEqual([
      { ruleId: 'r1', kind: 'window', strength: 'prefer', weight: 10, target: { courseIds: ['math'] }, params: { mode: 'only', windows: [{ startMin: 510, endMin: 590 }] }, text: 'Math: only from 8:30 to 9:50' },
      { ruleId: 'r2', kind: 'availability', strength: 'must', target: { teacherIds: ['t1'] }, params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] }, text: 'No Wednesdays for Test Teacher' },
      { ruleId: 'r3', kind: 'order', strength: 'prefer', weight: 40, target: { courseIds: ['pe'] }, params: { beforeActivityIds: ['math'] }, text: 'PE: after Math on the same day' },
    ]);
  });

  it('fills an empty target with every class (lesson rules) or everyone (people rules)', () => {
    const [lessons, people] = compile([
      stored({ rule_id: 'r1', kind: 'spread', params: { maxPerDay: 1 } }),
      stored({ rule_id: 'r2', kind: 'consecutive', params: { maxInRow: 3 } }),
    ]);
    expect(lessons.target).toEqual({ classGroupIds: ['g4', 'g5'] });
    expect(people.target).toEqual({ teacherIds: ['t1', 't2'], classGroupIds: ['g4', 'g5'] });
    expect(lessons.text).toBe('Every lesson: at most 1 a day');
    expect(people.text).toBe('Everyone: no more than 3 in a row');
  });

  it("drops an id that isn't in the planner, and a rule that would widen without it", () => {
    const out = compile([
      stored({ rule_id: 'r1', kind: 'availability', target: { teacherIds: ['t1', 'gone'] }, params: { mode: 'never', windows: [{ startMin: 510, endMin: 550 }] } }),
      stored({ rule_id: 'r2', kind: 'same_time', target: { courseIds: ['gone'] } }),
      stored({ rule_id: 'r3', kind: 'load', target: { teacherIds: ['gone'] }, params: { maxPerDay: 2 } }),
    ]);
    expect(out.map((r) => r.ruleId)).toEqual(['r1']);
    expect(out[0].target).toEqual({ teacherIds: ['t1'] });
  });

  it('says in the log which rule it leaves out, and why, rather than dropping it quietly', () => {
    const logger = require('../../../../logger');
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const out = compile([
        // No break called lunch in this week.
        stored({ rule_id: 'r1', kind: 'avoid_after', target: { courseIds: ['math'] }, params: { breakId: 'lunch' } }),
        stored({ rule_id: 'r2', kind: 'same_time', target: { courseIds: ['gone'] } }),
        stored({ rule_id: 'r3', kind: 'load', target: { teacherIds: ['t1'] }, params: {} }),
        stored({ rule_id: 'r4', kind: 'same_time', target: { courseIds: ['math'] } }),
      ]);
      expect(out.map((r) => r.ruleId)).toEqual(['r4']);
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn.mock.calls.map(([fields]) => [fields.ruleId, fields.kind])).toEqual([
        ['r1', 'avoid_after'], ['r2', 'same_time'], ['r3', 'load'],
      ]);
      for (const [fields, message] of warn.mock.calls) {
        expect(fields.reason).toEqual(expect.any(String));
        expect(message).toEqual(expect.any(String));
      }
    } finally {
      warn.mockRestore();
    }
  });

  it("puts a saved spares limit on its teachers, the lowest one, and keeps the rest of that rule as a Must", () => {
    const spares = new Map();
    const out = compileRules([
      stored({ rule_id: 'r1', kind: 'load', strength: 'prefer', target: { teacherIds: ['t1', 't2'] }, params: { maxSparesPerDay: 2 } }),
      stored({ rule_id: 'r2', kind: 'load', strength: 'prefer', weight: 30, target: { teacherIds: ['t1'] }, params: { maxSparesPerDay: 1, maxPerWeek: 20 } }),
    ], { known: known(), names: namesSetup(rows()), teacherIds: ['t1', 't2'], classGroupIds: ['g4', 'g5'], spares });
    expect([...spares]).toEqual([['t1', 1], ['t2', 2]]);
    expect(out).toEqual([
      { ruleId: 'r2', kind: 'load', strength: 'must', target: { teacherIds: ['t1'] }, params: { maxPerWeek: 20 }, text: expect.any(String) },
    ]);
  });

  it('puts "not right after a break" just after that break, on its days, for its classes', () => {
    const week = {
      snap: 5,
      days: [
        { iso: 1, breaks: [{ id: 'lunch', startMin: 720, endMin: 760, groupIds: [] }] },
        { iso: 2, breaks: [{ id: 'lunch', startMin: 730, endMin: 770, groupIds: [] }, { id: 'recess', startMin: 600, endMin: 615, groupIds: ['g4'] }] },
      ],
    };
    const out = compileRules([
      stored({ rule_id: 'r1', kind: 'avoid_after', strength: 'prefer', target: { courseIds: ['math'] }, params: { breakId: 'lunch' }, text: "Math isn't right after lunch" }),
      stored({ rule_id: 'r2', kind: 'avoid_after', target: {}, params: { breakId: 'recess' } }),
    ], { known: known(), names: namesSetup(rows()), teacherIds: ['t1', 't2'], classGroupIds: ['g4', 'g5'], week });
    expect(out).toEqual([
      {
        ruleId: 'r1', kind: 'window', strength: 'prefer', weight: 10, target: { courseIds: ['math'] },
        params: { mode: 'never', windows: [{ day: 1, startMin: 760, endMin: 765 }, { day: 2, startMin: 770, endMin: 775 }] },
        text: "Math isn't right after lunch",
      },
      {
        ruleId: 'r2', kind: 'window', strength: 'must', target: { classGroupIds: ['g4'] },
        params: { mode: 'never', windows: [{ day: 2, startMin: 615, endMin: 620 }] },
        text: expect.any(String),
      },
    ]);
  });

  it('passes only the params each kind takes', () => {
    const [spread, load, consecutive] = compile([
      stored({ rule_id: 'r1', kind: 'spread', target: { courseIds: ['math'] }, params: { maxPerDay: 1, maxDaysWithRepeats: 0, notConsecutiveDays: true } }),
      stored({ rule_id: 'r2', kind: 'load', target: { classGroupIds: ['g4'] }, params: { maxPerDay: 5, maxPerWeek: 20, maxDaysPerWeek: 4 } }),
      stored({ rule_id: 'r3', kind: 'consecutive', target: { roomIds: ['gym'] }, params: { maxInRow: 2, breakMinutes: 15 } }),
    ]);
    expect(spread.params).toEqual({ maxPerDay: 1, maxDaysWithRepeats: 0, notConsecutiveDays: true });
    expect(load.params).toEqual({ maxPerDay: 5, maxPerWeek: 20, maxDaysPerWeek: 4 });
    expect(consecutive.params).toEqual({ maxInRow: 2, breakMinutes: 15 });
  });
});

describe('namesSetup and ruleText', () => {
  it("words a rule with no words of its own from the planner's names, the way the web does", () => {
    const names = namesSetup(rows());
    expect(names.days.map((d) => d.id)).toEqual(['1', '2', '3', '4', '5', '6', '7']);
    expect(names.days[2]).toMatchObject({ label: 'Wednesday', ranges: [{ startMin: 510, endMin: 900 }] });
    expect(names.days[0].breaks).toEqual([{ id: 'lunch', label: 'Lunch', startMin: 685, endMin: 725 }]);
    expect(names.activities[1]).toMatchObject({ id: 'pe', name: 'PE', groupIds: ['g4', 'g5'], peopleIds: ['t2'], placeId: 'gym' });
    expect(ruleText({ ...availability(), text: null }, names)).toBe('Test Teacher: not available on Wednesday');
    expect(ruleText({ ...availability(), text: '  Our words ' }, names)).toBe('Our words');
    expect(ruleText({ kind: 'load', target: { classGroupIds: ['g5'] }, params: { maxPerDay: 6 }, text: null }, names)).toBe('Grade 5: at most 6 a day');
  });

  it('names the day of a rule even when that day has no school hours', () => {
    const names = namesSetup({ ...rows(), days: [] });
    expect(names.days.map((d) => d.label)).toEqual(['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday']);
    expect(ruleText({ ...availability({ params: { mode: 'never', windows: [{ day: 6, startMin: 510, endMin: 600 }] } }), text: null }, names))
      .toBe('Test Teacher: not available on Saturday from 8:30 to 10:00');
  });
});

describe('mapRule', () => {
  it('answers a stored row in the shape the web reads', () => {
    expect(mapRule({
      rule_id: 'r1', school: 'X', school_year_id: 'y', kind: 'spread', strength: 'prefer', weight: 12,
      target: { courseIds: ['math'] }, params: { maxPerDay: 1 }, source: null, text: null, created_at: 'c', updated_at: 'u',
    })).toEqual({
      ruleId: 'r1', kind: 'spread', strength: 'prefer', weight: 12, target: { courseIds: ['math'] }, params: { maxPerDay: 1 }, source: null, text: null,
    });
  });
});
