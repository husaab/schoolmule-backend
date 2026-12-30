// The Schedule Planner as a timetable setup and back, without the database:
// rowsToSetup reads planner rows as a setup, planApply works out what saving
// a setup does to them. What comes back is the setup that went in, ids aside.

const { rowsToSetup, planApply, plannerFixes, BridgeError, PLANNER_SOURCE } = require('../../../../services/timetable/plannerBridge');
const { generateSchedules } = require('../../../../services/scheduleSolver');
const logger = require('../../../../logger');
const { inputFromRows } = require('../../../../services/schedulePlanner/solverInput');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const { compileSetup } = require('../../../../services/timetable/compile');
const { applyPatch, PatchError } = require('../../../../services/timetable/patch');
const { verifyFixes } = require('../../../../services/timetable/fixes');
const { withoutIds } = require('../../../helpers/setupIds');
const { k8Setup, mapleSetup, everythingSetup, MATH_IDS } = require('./setupFixtures');
const { FIX_CHECK_BUDGET_MS, SOLVER_GRACE_MS } = require('../../../../config/timetableLimits');

const EMPTY = () => ({ settings: null, teachers: [], rooms: [], groups: [], courses: [], days: [], blocks: [], periodRules: [], rules: [] });
const saved = (setup, rows = EMPTY()) => planApply(rows, setup);
const roundTrip = (setup, rows = EMPTY()) => rowsToSetup(planApply(rows, setup).next);

describe('plannerBridge: a setup saved in the planner reads back the same', () => {
  it('keeps the K-8 example whole', () => {
    const setup = k8Setup();
    const back = roundTrip(setup);
    expect(validateSetup(back)).toEqual({ ok: true, errors: [] });
    expect(withoutIds(back)).toEqual(withoutIds(setup));
  });

  it('keeps every part: days, breaks, combined and split lessons, limits, and every rule kind', () => {
    const setup = everythingSetup();
    expect(validateSetup(setup).ok).toBe(true);
    const back = roundTrip(setup);
    expect(validateSetup(back)).toEqual({ ok: true, errors: [] });
    expect(withoutIds(back)).toEqual(withoutIds(setup));
  });

  it('counts what it makes, and saving the same setup again changes nothing', () => {
    const setup = k8Setup();
    const first = saved(setup);
    // 10 classes, 14 people, a gym, 71 lessons, 4 rules, 5 days, 13 breaks.
    expect(first.counts).toEqual({ created: 10 + 14 + 1 + 71 + 4 + 5 + 13, updated: 0, removed: 0 });
    const again = saved(setup, first.next);
    expect(again.counts).toEqual({ created: 0, updated: 0, removed: 0 });
    const ids = (rows) => ({
      teachers: rows.teachers.map((r) => r.planner_teacher_id),
      groups: rows.groups.map((r) => r.class_group_id),
      courses: rows.courses.map((r) => r.course_id),
      rules: rows.rules.map((r) => r.rule_id),
      blocks: rows.blocks.map((r) => r.fixed_block_id),
    });
    expect(ids(again.next)).toEqual(ids(first.next));
    // And through its own read, with the planner's ids.
    expect(saved(rowsToSetup(first.next), first.next).counts).toEqual({ created: 0, updated: 0, removed: 0 });
  });

  it('keeps ids by id first, then by name: a rename keeps the teacher, a lesson keeps its class', () => {
    const first = saved(k8Setup());
    const read = rowsToSetup(first.next);
    const chen = read.people.find((p) => p.name === 'Ms. Chen');
    chen.name = 'Ms. Chen-Lee';
    // A fresh id with the same name (spaces and capitals aside) is the same class.
    read.groups[2] = { id: 'new-id', name: '  grade 1 ' };
    for (const a of read.activities) a.groupIds = a.groupIds.map((id) => (id === first.ids.groups.get('g1') ? 'new-id' : id));
    for (const d of read.days) for (const b of d.breaks) if (b.groupIds) b.groupIds = b.groupIds.map((id) => (id === first.ids.groups.get('g1') ? 'new-id' : id));
    const plan = saved(read, first.next);
    expect(plan.counts).toEqual({ created: 0, updated: 2, removed: 0 });
    expect(plan.next.teachers.find((t) => t.display_name === 'Ms. Chen-Lee').planner_teacher_id).toBe(chen.id);
    expect(plan.next.groups.find((g) => g.name === '  grade 1 ').class_group_id).toBe(first.ids.groups.get('g1'));
    expect(plan.next.courses.filter((c) => c.class_group_id === first.ids.groups.get('g1'))).toHaveLength(8);
  });

  it("matches a renamed teacher to the account they're linked to, and keeps the link", () => {
    const first = saved(mapleSetup());
    const rows = first.next;
    const linked = rows.teachers.find((t) => t.display_name === 'Test Teacher');
    linked.user_id = 'user-1';
    linked.staff_id = 'staff-1';
    rows.accounts = new Map([['user-1', 'Amina Test']]);
    const setup = mapleSetup();
    setup.people[0] = { id: 'someone-new', name: 'Sr. Amina' };
    setup.activities[0].peopleIds = ['someone-new'];
    const plan = saved(setup, rows);
    const t = plan.next.teachers.find((x) => x.display_name === 'Sr. Amina');
    expect(t).toMatchObject({ planner_teacher_id: linked.planner_teacher_id, user_id: 'user-1', staff_id: 'staff-1' });
    expect(plan.counts).toEqual({ created: 0, updated: 1, removed: 0 });
    // Kept only through the account: said, so the person saving can check it.
    expect(plan.keptByAccount).toEqual([{ id: linked.planner_teacher_id, name: 'Sr. Amina', was: 'Test Teacher' }]);
  });

  it('never gives a new person someone else\'s account because one name is the same', () => {
    const first = saved(mapleSetup());
    const rows = first.next;
    const linked = rows.teachers.find((t) => t.display_name === 'Test Teacher');
    Object.assign(linked, { display_name: 'Sr. Fatima Ahmed', user_id: 'user-1', staff_id: 'staff-1' });
    rows.accounts = new Map([['user-1', 'Fatima Ahmed']]);
    // Fatima Ahmed leaves; Fatima Khan is new.
    const setup = mapleSetup();
    setup.people[0] = { id: 'new-hire', name: 'Ms. Fatima Khan' };
    setup.activities[0].peopleIds = ['new-hire'];
    const plan = saved(setup, rows);
    const hire = plan.next.teachers.find((t) => t.display_name === 'Ms. Fatima Khan');
    expect(hire.planner_teacher_id).not.toBe(linked.planner_teacher_id);
    expect(hire).toMatchObject({ user_id: null, staff_id: null });
    expect(plan.next.teachers.map((t) => t.planner_teacher_id)).not.toContain(linked.planner_teacher_id);
    // The new teacher, Math's teacher, and Fatima Ahmed gone.
    expect(plan.counts).toEqual({ created: 1, updated: 1, removed: 1 });
    expect(plan.keptByAccount).toEqual([]);

    // Every word of the name is hers (titles and initials aside): still her.
    for (const name of ['Fatima', 'Dr. Fatima A. Ahmed', 'ustadha fatima']) {
      const again = mapleSetup();
      again.people[0] = { id: 'same', name };
      again.activities[0].peopleIds = ['same'];
      const kept = saved(again, rows);
      expect(kept.next.teachers.find((t) => t.display_name === name)).toMatchObject({ planner_teacher_id: linked.planner_teacher_id, user_id: 'user-1' });
      expect(kept.keptByAccount).toEqual([{ id: linked.planner_teacher_id, name, was: 'Sr. Fatima Ahmed' }]);
    }
  });

  it('keeps no account when the name could be either of two people', () => {
    const first = saved(mapleSetup());
    const rows = first.next;
    Object.assign(rows.teachers[0], { user_id: 'user-1' });
    Object.assign(rows.teachers[1], { user_id: 'user-2' });
    rows.accounts = new Map([['user-1', 'Amina Test'], ['user-2', 'Amina Other']]);
    const one = mapleSetup();
    one.people = [{ id: 'p', name: 'Sr. Amina' }];
    one.activities = one.activities.map((a) => ({ ...a, peopleIds: ['p'] }));
    const plan = saved(one, rows);
    expect(plan.next.teachers).toHaveLength(1);
    expect(plan.next.teachers[0]).toMatchObject({ display_name: 'Sr. Amina', user_id: null });
    expect(plan.counts).toMatchObject({ created: 1, removed: 2 });
    expect(plan.keptByAccount).toEqual([]);

    // Two new names that are both Amina Test: neither takes her account.
    const solo = { ...rows, teachers: [rows.teachers[0]], accounts: new Map([['user-1', 'Amina Test']]) };
    const two = mapleSetup();
    two.people = [{ id: 'a', name: 'Sr. Amina' }, { id: 'b', name: 'Amina T.' }];
    two.activities = two.activities.map((a) => ({ ...a, peopleIds: ['a'] }));
    const both = saved(two, solo);
    expect(both.next.teachers.map((t) => t.user_id)).toEqual([null, null]);
    expect(both.keptByAccount).toEqual([]);
  });

  it('takes out what the setup leaves out, period rules with their teacher', () => {
    const first = saved(mapleSetup());
    const rows = first.next;
    const t2 = first.ids.people.get('t2');
    rows.periodRules = [
      { rule_id: 'p-1', teacher_id: t2, class_group_id: first.ids.groups.get('g5'), kind: 'teach', start_min: 510, end_min: 550, min_per_week: 1 },
      { rule_id: 'p-2', teacher_id: first.ids.people.get('t1'), class_group_id: null, kind: 'free', start_min: 510, end_min: 550, min_per_week: 1 },
    ];
    const setup = mapleSetup();
    setup.people = setup.people.filter((p) => p.id !== 't2');
    setup.activities = setup.activities.filter((a) => a.id !== 'pe');
    const plan = saved(setup, rows);
    // Other Teacher, PE, and Other Teacher's period rule.
    expect(plan.counts).toEqual({ created: 0, updated: 0, removed: 3 });
    expect(plan.next.periodRules.map((r) => r.rule_id)).toEqual(['p-2']);
  });
});

describe('plannerBridge: what only the planner has, read as rules and saved back', () => {
  function plannerRows() {
    const plan = saved(everythingSetup());
    const rows = plan.next;
    const byName = (name) => rows.teachers.find((t) => t.display_name === name);
    byName('Test Teacher').allowed_days = [1, 6];
    byName('Other Teacher').excluded_windows = [{ day: 2, startMin: 510, endMin: 540 }, { day: 6, startMin: 600, endMin: 660 }];
    byName('Third Teacher').max_spares_per_day = 1;
    rows.courses.find((c) => c.name === 'Science').max_repeat_days = 0;
    return { rows, plan };
  }

  it("says a teacher's days and hours, spares and a lesson's repeat days as Must rules", () => {
    const { rows, plan } = plannerRows();
    const setup = rowsToSetup(rows);
    expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });
    const t1 = plan.ids.people.get('t1');
    const t2 = plan.ids.people.get('t2');
    const t3 = plan.ids.people.get('t3');
    const science = plan.ids.activities.get('science');
    const synthetic = setup.rules.filter((r) => r.id.includes(':'));
    expect(synthetic).toEqual([
      { id: `teacher-days:${t1}`, kind: 'availability', strength: 'must', target: { peopleIds: [t1] }, params: { mode: 'only', windows: [{ dayId: 'monday', startMin: 510, endMin: 900 }] }, source: PLANNER_SOURCE },
      { id: `teacher-times:${t2}`, kind: 'availability', strength: 'must', target: { peopleIds: [t2] }, params: { mode: 'never', windows: [{ dayId: 'tuesday', startMin: 510, endMin: 540 }] }, source: PLANNER_SOURCE },
      { id: `teacher-spares:${t3}`, kind: 'load', strength: 'must', target: { peopleIds: [t3] }, params: { maxSparesPerDay: 1 }, source: PLANNER_SOURCE },
      { id: `course-repeats:${science}`, kind: 'spread', strength: 'must', target: { activityIds: [science] }, params: { maxDaysWithRepeats: 0 }, source: PLANNER_SOURCE },
    ]);
  });

  it('saves those rules back into the fields, changing nothing', () => {
    const { rows } = plannerRows();
    const plan = saved(rowsToSetup(rows), rows);
    expect(plan.counts).toEqual({ created: 0, updated: 0, removed: 0 });
    const t = (rs, name) => rs.teachers.find((x) => x.display_name === name);
    // Saturday isn't a school day here, so what was said about it stays.
    expect(t(plan.next, 'Test Teacher').allowed_days).toEqual([1, 6]);
    expect(t(plan.next, 'Other Teacher').excluded_windows).toEqual([{ day: 2, startMin: 510, endMin: 540 }, { day: 6, startMin: 600, endMin: 660 }]);
    expect(t(plan.next, 'Third Teacher').max_spares_per_day).toBe(1);
    expect(plan.next.courses.find((c) => c.name === 'Science').max_repeat_days).toBe(0);
    expect(plan.next.rules).toHaveLength(rows.rules.length);
  });

  it('takes a widened day into the teacher, and keeps a rule it no longer can be as a rule', () => {
    const { rows, plan } = plannerRows();
    const t1 = plan.ids.people.get('t1');
    const setup = rowsToSetup(rows);
    const days = setup.rules.findIndex((r) => r.id === `teacher-days:${t1}`);
    const widened = applyPatch(setup, [{ op: 'add', path: `/rules/${days}/params/windows/-`, value: { dayId: 'tuesday', startMin: 510, endMin: 900 } }]);
    const one = saved(widened, rows);
    expect(one.next.teachers.find((x) => x.planner_teacher_id === t1).allowed_days).toEqual([1, 2, 6]);
    expect(one.counts).toEqual({ created: 0, updated: 1, removed: 0 });

    const softened = applyPatch(setup, [{ op: 'replace', path: `/rules/${days}/strength`, value: 'prefer' }]);
    const two = saved(softened, rows);
    expect(two.next.teachers.find((x) => x.planner_teacher_id === t1).allowed_days).toEqual([1, 2, 6]);
    const kept = two.next.rules.find((r) => r.kind === 'availability' && r.strength === 'prefer' && r.target.teacherIds && r.target.teacherIds[0] === t1 && r.params.windows.length === 1 && r.params.windows[0].day === 1);
    expect(kept).toBeTruthy();
    expect(two.counts).toEqual({ created: 1, updated: 1, removed: 0 });
  });
});

describe('plannerBridge: what the planner refuses, in plain words', () => {
  const refuses = (setup, message, rows = EMPTY()) => {
    let err = null;
    try {
      planApply(rows, setup);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(BridgeError);
    expect(err.message).toBe(message);
  };

  it('refuses a camp, a round robin, two classes with one name and a weight over 100', () => {
    refuses({ ...mapleSetup(), template: 'camp' }, 'Only a school timetable can go into the Schedule Planner.');
    refuses({ ...mapleSetup(), pairings: { mode: 'round_robin', groupIds: ['g4', 'g5'], perPair: 1, minutes: 40 } }, "The Schedule Planner can't hold a round robin.");
    const twins = mapleSetup();
    twins.groups[1].name = 'grade  4';
    refuses(twins, 'Two classes are called "grade  4". Give each its own name.');
    const heavy = everythingSetup();
    heavy.rules[1].weight = 101;
    refuses(heavy, 'A rule can have a weight of at most 100.');
  });
});

describe('plannerBridge: what generate sends from the saved planner', () => {
  const map = (plan, key) => (id) => plan.ids[key].get(id);

  it("puts 'not right after lunch' after the whole break, as compile does", () => {
    const setup = k8Setup();
    const plan = saved(setup);
    const input = inputFromRows(plan.next, {});
    const ref = compileSetup(setup).input.rules.find((r) => r.ruleId === 'math-after-lunch');
    const got = input.rules.find((r) => r.ruleId === plan.ids.rules.get('math-after-lunch'));
    expect(got).toEqual({ ...ref, ruleId: got.ruleId, target: { courseIds: MATH_IDS.map(map(plan, 'activities')) }, text: "Math isn't right after lunch" });
    expect(got.params).toEqual({ mode: 'never', windows: [1, 2, 3, 4].map((day) => ({ day, startMin: 780, endMin: 785 })) });
  });

  it("keeps a break's own classes, and puts spares and people's limits on the teachers", () => {
    const setup = everythingSetup();
    const plan = saved(setup);
    const input = inputFromRows(plan.next, {});
    const ref = compileSetup(setup).input;
    const quiet = input.rules.find((r) => r.ruleId === plan.ids.rules.get('r-quiet'));
    expect(quiet).toMatchObject({ kind: 'window', strength: 'must', target: { classGroupIds: [map(plan, 'groups')('g4')] } });
    expect(quiet.params).toEqual(ref.rules.find((r) => r.ruleId === 'r-quiet').params);

    const t2 = input.teachers.find((t) => t.teacherId === map(plan, 'people')('t2'));
    expect(t2.maxSparesPerDay).toBe(2);
    const spares = input.rules.find((r) => r.ruleId === plan.ids.rules.get('r-spares'));
    expect(spares).toMatchObject({ kind: 'load', strength: 'must', params: { maxPerWeek: 20 } });

    const t1 = map(plan, 'people')('t1');
    expect(input.rules.find((r) => r.ruleId === `limits:${t1}`)).toMatchObject({
      kind: 'load', strength: 'must', target: { teacherIds: [t1] }, params: { maxPerDay: 6, maxPerWeek: 25 },
    });
    expect(input.teachers.find((t) => t.teacherId === t1).maxDaysPerWeek).toBe(4);
  });
});

describe('plannerFixes: what a failed generate offers', () => {
  // Test Teacher works Mondays only; a period rule of theirs is in the core.
  function plannerWithPeriodRule() {
    const setup = mapleSetup();
    setup.activities[1].groupIds = ['g4']; // the in-process scheduler builds no combined lesson
    const first = saved(setup);
    const rows = first.next;
    const t1 = first.ids.people.get('t1');
    rows.teachers.find((t) => t.planner_teacher_id === t1).allowed_days = [1];
    rows.periodRules = [{ rule_id: 'p-1', teacher_id: t1, class_group_id: null, kind: 'free', start_min: 510, end_min: 550, min_per_week: 1 }];
    return { rows, t1, math: first.ids.activities.get('math') };
  }
  const solve = async (input) => generateSchedules(input);

  it("reads a period rule in the core as its teacher's time, by its place in the input", async () => {
    const { rows, t1 } = plannerWithPeriodRule();
    const input = inputFromRows(rows, {});
    const { fixes } = await plannerFixes(rows, input, [{ type: 'period_rule', index: 0 }], { solve });
    expect(fixes.map((f) => f.id)).toEqual([`widen:${t1}:tuesday`, `share:${t1}`]);
    // A period rule that isn't in the input names no one.
    const stray = await plannerFixes(rows, input, [{ type: 'period_rule', index: 5 }], { solve });
    expect(stray.fixes).toEqual([]);
  });

  it('starts no fix check that could not finish by the deadline, and says how many once', async () => {
    const { rows, t1 } = plannerWithPeriodRule();
    const input = inputFromRows(rows, {});
    const core = [{ type: 'period_rule', index: 0 }];
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const asked = jest.fn(solve);
      // One millisecond short of a check's budget plus the client's grace: none starts.
      const late = await plannerFixes(rows, input, core, { solve: asked, deadline: Date.now() + FIX_CHECK_BUDGET_MS + SOLVER_GRACE_MS - 1 });
      expect(asked).not.toHaveBeenCalled();
      expect(late.fixes).toEqual([]);
      expect(validateSetup(late.base).ok).toBe(true);
      const said = info.mock.calls.filter(([fields]) => fields && 'fixChecksSkipped' in fields);
      expect(said).toEqual([[{ reason: 'deadline', fixChecksSkipped: expect.any(Number) }, expect.any(String)]]);
      expect(said[0][0].fixChecksSkipped).toBeGreaterThan(0);

      // With the time, each check goes to the solver as before, and nothing is said.
      info.mockClear();
      const inTime = await plannerFixes(rows, input, core, { solve: asked, deadline: Date.now() + 60000 });
      expect(asked).toHaveBeenCalled();
      expect(inTime.fixes.map((f) => f.id)).toEqual([`widen:${t1}:tuesday`, `share:${t1}`]);
      expect(info.mock.calls.filter(([fields]) => fields && 'fixChecksSkipped' in fields)).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it('offers nothing to fix, and no base, when the planner is not a setup that checks', async () => {
    const { rows, math } = plannerWithPeriodRule();
    rows.settings = { default_duration_minutes: 2, snap_minutes: 5 };
    const input = inputFromRows(rows, {});
    expect(await plannerFixes(rows, input, [{ type: 'course_demand', courseId: math }], { solve })).toBeNull();
  });
});

describe('verifyFixes: building each fix the caller\'s way', () => {
  it('builds with the compile it is given', async () => {
    const setup = mapleSetup();
    const compile = jest.fn((s, options) => compileSetup(s, options));
    const solve = jest.fn(async () => ({ ok: false }));
    const fix = { id: 'lower:math', title: 'One fewer', detail: '', patch: [{ op: 'replace', path: '/activities/0/perWeek', value: 1 }] };
    await verifyFixes(setup, [fix], { solve, compile });
    expect(compile).toHaveBeenCalledWith(expect.objectContaining({ activities: expect.any(Array) }), { budgetMs: 5000, candidateCount: 1 });
    expect(compile.mock.calls[0][0].activities[0].perWeek).toBe(1);
    expect(solve).toHaveBeenCalledTimes(1);
  });

  it("says in the log when building a fix breaks, and doesn't offer it", async () => {
    const warn = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    try {
      const fix = (id) => ({ id, title: id, detail: '', patch: [{ op: 'replace', path: '/activities/0/perWeek', value: 1 }] });
      const compile = jest.fn(() => {
        const call = compile.mock.calls.length;
        if (call === 1) throw new TypeError("Cannot read properties of undefined (reading 'x')");
        if (call === 2) throw new BridgeError('Two classes are called "Grade 4". Give each its own name.');
        throw new PatchError('Bad path "/nowhere"');
      });
      const out = await verifyFixes(mapleSetup(), [fix('lower:math'), fix('share:t1'), fix('widen:t1:monday')], { solve: async () => ({ ok: false }), compile });
      expect(out).toEqual([]);
      expect(compile).toHaveBeenCalledTimes(3);
      // A setup the planner can't hold, or a patch that doesn't fit, is a fix that doesn't work: no noise.
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toEqual({ fixId: 'lower:math', fixKind: 'lower', errName: 'TypeError', errMessage: "Cannot read properties of undefined (reading 'x')" });
      expect(warn.mock.calls[0][1]).toEqual(expect.any(String));
    } finally {
      warn.mockRestore();
    }
  });
});
