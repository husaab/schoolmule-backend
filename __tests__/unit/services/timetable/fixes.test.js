// Unit: fixes for "nothing fits", each one checked by building it first
// (services/timetable/fixes.js). The solver is a stand-in here.

const { proposeFixes, verifyFixes, placeholderName, MAX_FIXES } = require('../../../../services/timetable/fixes');
const { compileSetup } = require('../../../../services/timetable/compile');
const { applyPatch } = require('../../../../services/timetable/patch');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const validator = require('../../../../services/scheduleSolver/validator');
const { FIX_CHECK_BUDGET_MS } = require('../../../../config/timetableLimits');
const { k8Setup, birchSetup, at } = require('./setupFixtures');
const logger = require('../../../../logger');

// Ms. Chen teaches French to all 8 classes 3 times a week, but only comes
// Monday, Tuesday and Thursday mornings: 15 periods for 24 lessons.
function chenSetup() {
  const setup = k8Setup();
  setup.rules.push({
    id: 'chen-mornings',
    kind: 'availability',
    strength: 'must',
    target: { peopleIds: ['ms-chen'] },
    params: { mode: 'only', windows: ['mon', 'tue', 'thu'].map((dayId) => ({ dayId, startMin: at(8, 30), endMin: at(12, 5) })) },
    source: { quote: 'Ms. Chen is in Monday, Tuesday and Thursday mornings.' },
    text: 'Ms. Chen only comes Monday, Tuesday and Thursday mornings',
  });
  return setup;
}
const frenchCore = () => [
  { type: 'teacher_windows', teacherId: 'ms-chen' },
  ...[1, 2, 3, 4, 5, 6, 7, 8].map((g) => ({ type: 'course_demand', courseId: `g${g}-french` })),
];

describe('proposeFixes', () => {
  const setup = chenSetup();
  const { idMap } = compileSetup(setup);
  const fixes = proposeFixes(setup, frenchCore(), idMap);
  const byId = Object.fromEntries(fixes.map((f) => [f.id, f]));

  it('widens her days and shares her lessons with "Another teacher"', () => {
    expect(byId['widen:ms-chen:wed+fri']).toMatchObject({
      title: 'Ms. Chen is also in on Wednesday and Friday, 8:30 to 12:05',
      detail: '25 periods for 24 lessons, with 1 to spare.',
    });
    expect(byId['share:ms-chen']).toMatchObject({
      title: 'Another teacher takes French for Grade 6, Grade 7 and Grade 8',
      detail: 'Ms. Chen then has 15 lessons for 15 periods, with none to spare. Give the new teacher a name on the cards.',
    });
    expect(byId['share:ms-chen'].patch[0]).toEqual({ op: 'add', path: '/people/-', value: { id: 'another-teacher', name: 'Another teacher' } });
  });

  it('also offers to make her rule a preference and one French lesson fewer', () => {
    expect(byId['soften:chen-mornings'].title).toBe('Make "Ms. Chen only comes Monday, Tuesday and Thursday mornings" a preference');
    expect(byId['soften:chen-mornings'].patch).toEqual([{ op: 'replace', path: '/rules/4/strength', value: 'prefer' }]);
    expect(byId['lower:g1-french'].title).toBe('French for Grade 1: 2 a week instead of 3');
  });

  it('puts one of each kind first, and every patch leaves a valid setup', () => {
    expect(fixes.slice(0, 4).map((f) => f.id.split(':')[0])).toEqual(['widen', 'share', 'soften', 'lower']);
    expect(new Set(fixes.map((f) => f.id)).size).toBe(fixes.length);
    for (const f of fixes) {
      expect(f).toEqual({ id: expect.any(String), title: expect.any(String), detail: expect.any(String), patch: expect.any(Array) });
      expect(validateSetup(applyPatch(setup, f.patch)).ok).toBe(true);
      expect(`${f.title} ${f.detail}`).not.toMatch(/\u2014/);
    }
  });

  it('gives the same ids for the same problem', () => {
    expect(proposeFixes(chenSetup(), frenchCore(), idMap).map((f) => f.id)).toEqual(fixes.map((f) => f.id));
  });

  it('adds a day off back for a "never" rule', () => {
    const birch = birchSetup();
    const c = compileSetup(birch);
    const out = proposeFixes(birch, [{ type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }], c.idMap);
    expect(out.find((f) => f.id === 'widen:mr-patel:wed')).toMatchObject({ title: 'Mr. Patel is also in on Wednesday' });
  });

  it('names nothing for a stand-in, and nothing for a core it does not know', () => {
    expect(proposeFixes(setup, [{ type: 'teacher_windows', teacherId: 'nobody:x' }, { type: 'mystery' }], idMap)).toEqual([]);
    expect(proposeFixes(setup, [], idMap)).toEqual([]);
  });
});

describe('placeholderName', () => {
  it('picks a name nobody has', () => {
    const setup = birchSetup();
    expect(placeholderName(setup)).toBe('Another teacher');
    setup.people.push({ id: 'another-teacher', name: 'Another Teacher' });
    expect(placeholderName(setup)).toBe('Another teacher 2');
  });
});

describe('verifyFixes', () => {
  const setup = chenSetup();
  const { idMap } = compileSetup(setup);
  const fixes = proposeFixes(setup, frenchCore(), idMap);

  // A stand-in solver that can't build Ms. Chen on 5 days (say the rooms are booked).
  const widened = (input) => {
    const chen = input.teachers.find((t) => t.teacherId === 'ms-chen');
    return Boolean(chen.allowedDays && chen.allowedDays.length === 5);
  };

  it('keeps only the fixes that build, at most 3, in their order', async () => {
    const seen = [];
    const solve = jest.fn(async (input, opts) => {
      seen.push({ budget: input.config.timeBudgetMs, count: input.config.candidateCount, opts });
      if (widened(input)) return { ok: false, phase: 'search' };
      return { ok: true, candidates: [{ candidateIndex: 0, sessions: [] }] };
    });
    // An empty week never passes the validator: here every week the stand-in returns is taken as good.
    const screen = jest.spyOn(validator, 'screenCandidates').mockImplementation((_input, candidates) => ({ kept: candidates, dropped: [] }));
    const out = await verifyFixes(setup, fixes, { solve });
    screen.mockRestore();
    expect(out.map((f) => f.id)).toEqual(['share:ms-chen', 'soften:chen-mornings', 'lower:g1-french']);
    expect(out).toHaveLength(MAX_FIXES);
    expect(seen.every((s) => s.budget === FIX_CHECK_BUDGET_MS && s.count === 1 && s.opts.publicTool === true)).toBe(true);
  });

  it('drops a fix whose build fails, throws, or gives a timetable that breaks the setup', async () => {
    const [a, b, c] = fixes;
    const results = [
      { ok: false, phase: 'search' },
      new Error('down'),
      { ok: true, candidates: [{ candidateIndex: 0, sessions: [] }] },
    ];
    const solve = jest.fn(async () => {
      const r = results.shift();
      if (r instanceof Error) throw r;
      return r;
    });
    expect(await verifyFixes(setup, [a, b, c], { solve })).toEqual([]);
    expect(solve).toHaveBeenCalledTimes(3);
  });

  it('runs at most 3 builds at once', async () => {
    let running = 0;
    let most = 0;
    const solve = async () => {
      running += 1;
      most = Math.max(most, running);
      await new Promise((r) => setTimeout(r, 5));
      running -= 1;
      return { ok: false, phase: 'search' };
    };
    await verifyFixes(setup, fixes, { solve });
    expect(most).toBe(3);
  });

  it("checks each fix with the build's pins, and drops one the pins can't stay in", async () => {
    const birch = birchSetup();
    const c = compileSetup(birch);
    const pins = [{ courseId: 'g4-gym', sessionIndex: 1, day: 2, startMin: at(9, 50), teacherId: 'mr-patel', roomId: 'gym' }];
    const birchFixes = proposeFixes(birch, [{ type: 'pin', courseId: 'g4-gym', sessionIndex: 1 }, { type: 'teacher_days', teacherId: 'mr-patel' }, { type: 'course_demand', courseId: 'g4-gym' }], c.idMap);
    const lower = birchFixes.find((f) => f.id === 'lower:g4-gym');
    expect(lower).toBeDefined();
    const seen = [];
    const solve = jest.fn(async (input) => {
      seen.push(input.pins);
      return { ok: false, phase: 'search' };
    });
    await verifyFixes(birch, birchFixes, { solve, pins });
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((p) => JSON.stringify(p) === JSON.stringify(pins))).toBe(true);
    // Gym once a week has no lesson 1 to pin: that fix is dropped without a build.
    expect(seen.length).toBe(birchFixes.length - 1);
  });

  it('says once how many checks the solver was too busy for, with what the caller names', async () => {
    const info = jest.spyOn(logger, 'info').mockImplementation(() => {});
    try {
      const results = [{ ok: false, phase: 'busy' }, { ok: false, phase: 'search' }, { ok: false, phase: 'busy' }, { ok: false, phase: 'busy' }];
      const solve = jest.fn(async () => results.shift() || { ok: false, phase: 'search' });
      expect(await verifyFixes(setup, fixes.slice(0, 4), { solve, logFields: { workspaceId: 'ws-1' } })).toEqual([]);
      const said = info.mock.calls.filter(([fields]) => fields && 'fixChecksBusy' in fields);
      expect(said).toEqual([[{ workspaceId: 'ws-1', reason: 'busy', fixChecksBusy: 3 }, expect.any(String)]]);

      // Nothing said when the solver was never busy.
      info.mockClear();
      await verifyFixes(setup, fixes.slice(0, 2), { solve: async () => ({ ok: false, phase: 'search' }) });
      expect(info.mock.calls.filter(([fields]) => fields && 'fixChecksBusy' in fields)).toEqual([]);
    } finally {
      info.mockRestore();
    }
  });

  it('drops a fix whose patch leaves an invalid setup, without building it', async () => {
    const solve = jest.fn();
    const broken = { id: 'x', title: 'x', detail: 'x', patch: [{ op: 'replace', path: '/days', value: 'nope' }] };
    expect(await verifyFixes(setup, [broken], { solve })).toEqual([]);
    expect(solve).not.toHaveBeenCalled();
  });
});
