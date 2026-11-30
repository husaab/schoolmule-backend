// Muley's result shaping: days in words, results over the size cap, what each
// kind of change is called, and who a day's attendance title names.

const { dayLabel, rangeLabel } = require('../../../services/assistant/tools/shape/format');
const { fitToLimit } = require('../../../services/assistant/tools/registry');
const { KINDS, KIND_TITLES } = require('../../../services/assistant/actions/kinds');
const { dailyRoster } = require('../../../services/assistant/tools/staff/dailyRoster');
const { assemble } = require('../../../services/assistant/prompt/assemble');
const { STATIC_PREFIX, STATIC_PREFIX_PARENT } = require('../../../services/assistant/prompt/static');

describe('days in words', () => {
  it('writes a day with its weekday, and the year only when it is not this year', () => {
    expect(dayLabel('2026-11-30', '2026-11-30')).toBe('Mon, Nov 30');
    expect(dayLabel('2025-11-30', '2026-11-30')).toBe('Sun, Nov 30, 2025');
    expect(dayLabel('2026-01-01')).toBe('Thu, Jan 1');
  });

  it('never moves a day across midnight', () => {
    expect(dayLabel('2026-03-08', '2026-11-30')).toBe('Sun, Mar 8'); // a clocks-change day
    expect(dayLabel('2026-12-31', '2026-11-30')).toBe('Thu, Dec 31');
  });

  it('writes a range as two short days, or one day when it starts and ends together', () => {
    expect(rangeLabel('2026-11-23', '2026-11-29', '2026-11-30')).toBe('Nov 23 – Nov 29');
    expect(rangeLabel('2026-12-21', '2027-01-01', '2026-11-30')).toBe('Dec 21 – Jan 1, 2027');
    expect(rangeLabel('2026-11-30', '2026-11-30', '2026-11-30')).toBe('Mon, Nov 30');
  });

  it('gives back anything that is not a day as it came', () => {
    expect(dayLabel('today')).toBe('today');
    expect(dayLabel(null)).toBe(null);
    expect(rangeLabel('soon', null)).toBe('soon');
  });
});

describe('a result over the size cap', () => {
  const classes = Array.from({ length: 80 }, (_, i) => ({ ref: `c${i + 1}`, name: `Subject ${i} · Grade ${i % 9}`, teacher: 'Somebody Teacher', mine: i < 5 }));

  it('is returned as it is when it fits', () => {
    const small = { ok: true, classes: classes.slice(0, 3) };
    expect(fitToLimit(small, 8000)).toBe(small);
  });

  it('keeps the first items of its longest list and says how many were left out', () => {
    const fitted = fitToLimit({ ok: true, scope: 'all', classes }, 2000);
    expect(JSON.stringify(fitted).length).toBeLessThanOrEqual(2000);
    expect(fitted.scope).toBe('all');
    expect(fitted.classes[0]).toEqual(classes[0]); // the person's own come first, and stay
    expect(fitted.classes.length).toBeGreaterThan(5);
    expect(fitted.shortened).toMatchObject({ list: 'classes', shown: fitted.classes.length, of: 80 });
    expect(fitted.shortened.note).toMatch(/Only the first \d+ of 80 classes/);
  });

  it('becomes a note only when there is no list to shorten', () => {
    const fitted = fitToLimit({ ok: true, text: 'x'.repeat(9000) }, 8000);
    expect(fitted).toMatchObject({ ok: true, truncated: true });
  });
});

describe('what each kind of change is called', () => {
  it('names every kind, daily attendance included', () => {
    expect(Object.keys(KIND_TITLES).sort()).toEqual(Object.keys(KINDS).sort());
    expect(KIND_TITLES.general_attendance).toBe('Daily attendance');
    expect(KIND_TITLES.class_attendance).toBe('Class attendance');
    for (const title of Object.values(KIND_TITLES)) expect(title).toMatch(/^[A-Z][a-z ]+$/);
  });
});

describe("a homeroom's daily attendance", () => {
  const ctxWith = (students, userId = 't1') => ({ user: { userId }, read: async () => ({ data: students }) });
  const student = (name, grade, homeroomTeacherId = 't1') => ({ studentId: name, name, grade, homeroomTeacherId });

  it('is "Your homeroom" to the teacher, and names the grade for anyone else', async () => {
    const roll = await dailyRoster(ctxWith([student('Adam', 5), student('Zain', 5), student('Lina', 2, 'other')]), { scope: 'homeroom', grade: null });
    expect(roll.label).toBe('Your homeroom');
    expect(roll.titleLabel).toBe('Grade 5 homeroom');
    expect(roll.students.map((s) => s.name)).toEqual(['Adam', 'Zain']);
  });

  it('says only "Homeroom" for a mixed-grade homeroom, and the grade itself for JK and SK', async () => {
    expect((await dailyRoster(ctxWith([student('Adam', 5), student('Ola', 6)]), { scope: 'homeroom', grade: null })).titleLabel).toBe('Homeroom');
    expect((await dailyRoster(ctxWith([student('Sara', 'SK')]), { scope: 'homeroom', grade: null })).titleLabel).toBe('SK homeroom');
  });

  it('keeps the same words for a grade or the whole school', async () => {
    const ctx = ctxWith([student('Adam', 5), student('Lina', 2)]);
    expect((await dailyRoster(ctx, { scope: 'grade', grade: '2' })).titleLabel).toBe('Grade 2');
    expect((await dailyRoster(ctx, { scope: 'school', grade: null })).titleLabel).toBe('Whole school');
  });
});

describe('what Muley is told', () => {
  const access = { isFullAdmin: false, permissions: new Set() };
  const today = { date: '2026-11-30', weekday: 'Monday' };

  it('uses the class on the page for anything about a class, without looking it up', () => {
    const [, dynamic] = assemble({ firstName: 'Layla', view: 'TEACHER', access, today, page: { label: 'Math · Grade 5', classRef: 'c3' } });
    expect(dynamic).toContain('Its ref is c3');
    expect(dynamic).toContain('"the last assessment"');
    expect(dynamic).toContain('do not look the class up');
  });

  it('spells the product SchoolMule, and asks for real choices, readable dates and percentages', () => {
    for (const prefix of [STATIC_PREFIX, STATIC_PREFIX_PARENT]) {
      expect(prefix).not.toContain('School Mule');
      expect(prefix).toContain('SchoolMule');
      expect(prefix).toContain('never in the year-month-day form the tools use');
      expect(prefix).toMatch(/Never make up options/);
    }
    expect(STATIC_PREFIX).toContain('scope "mine"');
    expect(STATIC_PREFIX).toMatch(/Never use find_feature to answer a question about the school's data/);
    expect(STATIC_PREFIX_PARENT).toMatch(/never ask which child/);
  });
});

describe('asking the person to choose', () => {
  const registry = require('../../../services/assistant/tools');
  const { Refs } = require('../../../services/assistant/refs');
  const refsWith = (...entries) => {
    const refs = new Refs();
    for (const [kind, id, label] of entries) refs.mint(kind, id, label);
    return refs;
  };
  const choose = (options, { view = 'TEACHER', refs = new Refs() } = {}) => registry.run({
    name: 'ask_user_to_choose',
    argsJson: JSON.stringify({ question: 'Which one?', options }),
    view,
    ctx: { refs, access: { view, isStaffView: view !== 'PARENT' } },
  });

  it('offers the candidates a tool returned, each with its ref', async () => {
    const refs = refsWith(['class', 'id-1', 'Math · Grade 5'], ['class', 'id-2', 'Math · Grade 6']);
    const result = await choose([{ label: 'Math · Grade 5', ref: 'c1' }, { label: 'Math · Grade 6', ref: 'c2' }], { refs });
    expect(result.ok).toBe(true);
    expect(result.choices.options.map((o) => o.ref)).toEqual(['c1', 'c2']);
  });

  it('takes plain answers when none of the options is a thing a tool returned', async () => {
    expect((await choose([{ label: 'Today', ref: null }, { label: 'Yesterday', ref: null }])).ok).toBe(true);
  });

  it('refuses a made-up option beside real ones ("Another class"), and the same option twice', async () => {
    const refs = refsWith(['class', 'id-1', 'Math · Grade 5']);
    const filler = await choose([{ label: 'Math · Grade 5', ref: 'c1' }, { label: 'Another class', ref: null }], { refs });
    expect(filler.forModel.error.code).toBe('INVALID_OPTIONS');
    const twice = await choose([{ label: 'Today', ref: null }, { label: 'today ', ref: null }]);
    expect(twice.forModel.error.code).toBe('INVALID_OPTIONS');
  });

  it('never asks a parent with one child which child they mean', async () => {
    const one = refsWith(['student', 'kid-1', 'Adam Haddad']);
    const asked = await choose([{ label: 'Adam Haddad', ref: 's1' }, { label: 'Adam Haddad (again)', ref: 's1' }], { view: 'PARENT', refs: one });
    expect(asked.ok).toBe(false);
    const alone = await choose([{ label: 'This week', ref: null }, { label: 'Last week', ref: null }], { view: 'PARENT', refs: one });
    expect(alone.ok).toBe(true); // a plain question is still fine
    const two = refsWith(['student', 'kid-1', 'Adam Haddad'], ['student', 'kid-2', 'Lina Haddad']);
    expect((await choose([{ label: 'Adam', ref: 's1' }, { label: 'Lina', ref: 's2' }], { view: 'PARENT', refs: two })).ok).toBe(true);
  });

  it('tells a parent with one child that this child is the one', async () => {
    const one = refsWith(['student', 'kid-1', 'Adam Haddad'], ['class', 'cls-1', 'Math']);
    const result = await choose([{ label: 'Adam Haddad', ref: 's1' }, { label: 'Math', ref: 'c1' }], { view: 'PARENT', refs: one });
    expect(result.forModel.error).toMatchObject({ code: 'ONE_CHILD', message: expect.stringContaining('Adam Haddad') });
  });
});

describe('who may need attention', () => {
  const { atRisk } = require('../../../services/assistant/tools/shape/atRisk');

  it('scores like the web (lib/analyticsUtils computeAtRiskScore): grade, attendance and missing work add up', () => {
    expect(atRisk({ gradePercent: 20, attendancePercent: 100, missingWorkCount: 1 })).toEqual({ score: 30, tier: 'moderate', flags: ['grade'] });
    expect(atRisk({ gradePercent: 62.6, attendancePercent: 96.5, missingWorkCount: 5 })).toMatchObject({ score: 39, tier: 'moderate' });
    expect(atRisk({ gradePercent: 45, attendancePercent: 72, missingWorkCount: 6 })).toMatchObject({ score: 70, tier: 'high', flags: ['grade', 'attendance', 'missing'] });
    expect(atRisk({ gradePercent: 79, attendancePercent: 98, missingWorkCount: 3 })).toMatchObject({ score: 18, tier: 'low' }); // 3 missing alone is not enough
    expect(atRisk({ gradePercent: null, attendancePercent: null, missingWorkCount: 0 })).toEqual({ score: 0, tier: 'low', flags: [] });
  });
});

describe('a table shown to the person', () => {
  it('is not read out to them again', async () => {
    const registry = require('../../../services/assistant/tools');
    const { Refs } = require('../../../services/assistant/refs');
    const student = (name) => ({ studentId: name, name, grade: '5', homeroomTeacherId: null });
    const ctx = { refs: new Refs(), today: '2026-11-30', user: { userId: 't1' }, access: { isStaffView: true },
      read: async (route) => (route === 'students' ? { data: ['A', 'B', 'C', 'D', 'E'].map(student) } : { data: ['A', 'B', 'C', 'D'].map((s) => ({ studentId: s, name: s, date: '2026-11-30', status: 'ABSENT' })) }) };
    const result = await registry.run({ name: 'get_attendance_summary', argsJson: JSON.stringify({ class: null, period: 'today', from: null, to: null }), view: 'ADMIN', ctx });
    expect(result.card.rows).toHaveLength(4);
    expect(result.forModel.shownAsTable).toMatch(/already sees these 4 rows/);
  });
});

describe("a teacher's everyday questions", () => {
  const registry = require('../../../services/assistant/tools');
  const { Refs } = require('../../../services/assistant/refs');
  const run = (name, args, ctx, view = 'TEACHER') => registry.run({ name, argsJson: JSON.stringify(args), view, ctx: { today: '2026-11-30', user: { userId: 't1' }, access: { view, isStaffView: view !== 'PARENT' }, ...ctx } });

  it('"who hasn\'t handed in Homework 7": the gradebook says where each Classwork submission stands', async () => {
    const refs = new Refs();
    refs.mint('class', 'cls-1', 'Math · Grade 5');
    const score = (student, name, assessment, title, value = null, status = null) => ({ student_id: student, student_name: name, assessment_id: assessment, assessment_name: title, max_score: 10, is_parent: false, score: value, status });
    const read = async (route) => {
      if (route === 'classScores') {
        return { data: [score('s-a', 'Adam', 'hw7', 'Homework 7'), score('s-b', 'Batool', 'hw7', 'Homework 7'), score('s-c', 'Celine', 'hw7', 'Homework 7', 9), score('s-a', 'Adam', 'quiz', 'Quiz 4', 8)] };
      }
      if (route === 'gridOverlay') {
        return { status: 'success', data: { items: [{ assessmentId: 'hw7', itemId: 'i1', kind: 'assignment' }], cells: [{ studentId: 's-b', assessmentId: 'hw7', state: 'turned_in', isLate: true }] } };
      }
      throw new Error(`unexpected ${route}`);
    };
    const result = await run('get_gradebook', { class: 'c1', assessment: null }, { refs, read });
    const hw7 = result.forModel.assessments.find((a) => a.name === 'Homework 7');
    expect(hw7).toMatchObject({ classwork: true });
    expect(result.forModel.assessments.find((a) => a.name === 'Quiz 4').classwork).toBeUndefined();
    const byName = Object.fromEntries(result.forModel.students.map((s) => [s.name, s]));
    expect(byName.Adam.work).toEqual({ [hw7.ref]: 'not turned in' }); // no mark, nothing turned in: said outright
    expect(byName.Celine.work).toBeUndefined(); // marked: nothing to add
    expect(byName.Batool.work[hw7.ref]).toBe('turned in, not graded yet (late)');
    expect(byName.Celine.marks[hw7.ref]).toBe(9);
  });

  it("a gradebook the person can't read the Classwork side of still answers with its marks", async () => {
    const refs = new Refs();
    refs.mint('class', 'cls-1', 'Math · Grade 5');
    const read = async (route) => {
      if (route === 'gridOverlay') throw Object.assign(new Error('no'), { code: 'FORBIDDEN' });
      return { data: [{ student_id: 's-a', student_name: 'Adam', assessment_id: 'q', assessment_name: 'Quiz', max_score: 10, is_parent: false, score: 7, status: null }] };
    };
    const result = await run('get_gradebook', { class: 'c1', assessment: null }, { refs, read });
    expect(result.ok).toBe(true);
    expect(result.forModel.students[0].marks).toEqual({ a1: 7 });
  });

  it('a teacher reads the school calendar ("when is winter break"), with whether staff work on a closed day', async () => {
    const seen = [];
    const read = async (route, { query }) => {
      seen.push([route, query]);
      return { data: [
        { title: 'Winter break', startDate: '2026-12-21', endDate: '2027-01-01', isSchoolClosed: true, staffDay: 'off' },
        { title: 'PA day', startDate: '2027-01-15', endDate: '2027-01-15', isSchoolClosed: true, staffDay: 'work' },
      ] };
    };
    const result = await run('get_school_calendar', { from: '2026-11-30', to: '2027-02-28' }, { refs: new Refs(), read });
    expect(seen).toEqual([['schoolCalendar', { from: '2026-11-30', to: '2027-02-28' }]]);
    expect(result.forModel.events.map((e) => [e.title, e.staff])).toEqual([['Winter break', 'staff off'], ['PA day', 'staff work']]);
    expect(result.card.columns[0]).toMatchObject({ key: 'when', format: 'daterange' });
  });

  it('a parent still reads it through the parent portal, without the staff line', async () => {
    const seen = [];
    const read = async (route) => { seen.push(route); return { data: [{ title: 'PA day', startDate: '2027-01-15', endDate: '2027-01-15', isSchoolClosed: true, staffDay: 'work' }] }; };
    const result = await run('get_school_calendar', { from: '2026-11-30', to: '2027-02-28' }, { refs: new Refs(), read }, 'PARENT');
    expect(seen).toEqual(['parentCalendar']);
    expect(result.forModel.events[0]).not.toHaveProperty('staff');
  });
});

describe('the button under a guide answer', () => {
  const registry = require('../../../services/assistant/tools');
  const { Refs } = require('../../../services/assistant/refs');
  const ask = async (query, cls = null) => {
    const refs = new Refs();
    if (cls) refs.mint('class', 'cls-1', 'Math · Grade 5');
    const result = await registry.run({ name: 'find_feature', argsJson: JSON.stringify({ query, class: cls }), view: 'TEACHER', ctx: { refs, access: { view: 'TEACHER', isStaffView: true, isFullAdmin: false, permissions: new Set() }, offers: () => false } });
    return result.card;
  };

  it('names the page a task opens, not the task', async () => {
    expect(await ask('add a new assignment')).toMatchObject({ label: 'Open Classes', href: '/classes' });
    expect(await ask('add a new assignment', 'c1')).toMatchObject({ label: 'Open the class', href: '/classes/cls-1' });
    expect(await ask('create an assessment')).toMatchObject({ label: 'Open the gradebook' });
    expect(await ask('change my password')).toMatchObject({ label: 'Open Settings', href: '/settings' });
  });
});
