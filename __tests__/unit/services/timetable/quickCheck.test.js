// Unit: the quick check, the arithmetic shown on the Check screen. It runs the
// solver's own pre-check on the compiled input and words it with names.

const { quickCheck, classLoads } = require('../../../../services/timetable/quickCheck');
const { at, k8Setup, mapleSetup, leagueSetup } = require('./setupFixtures');

const texts = (check) => check.items.map((i) => i.text);
const failing = (check) => check.items.filter((i) => !i.ok).map((i) => i.text);

const chenMornings = {
  id: 'chen-mornings',
  kind: 'availability',
  strength: 'must',
  target: { peopleIds: ['ms-chen'] },
  params: { mode: 'only', windows: ['mon', 'tue', 'thu'].map((dayId) => ({ dayId, startMin: at(8, 30), endMin: at(12, 5) })) },
  source: { quote: 'Ms. Chen only comes in three mornings.' },
  text: 'Ms. Chen only teaches Monday, Tuesday and Thursday mornings',
};

describe('quickCheck', () => {
  it('says the K-8 example fits: every class has 37 lessons for 37 periods', () => {
    const check = quickCheck(k8Setup());
    expect(check.fits).toBe(true);
    expect(check.items[0]).toEqual({ ok: true, text: 'Every class: 37 lessons for 37 periods' });
    expect(check.items.every((i) => i.ok)).toBe(true);
    expect(texts(check)).toContain('Every teacher fits. Busiest: JK teacher, 29 lessons for 37 periods');
    expect(texts(check)).toContain('Every room fits. Busiest: Gym, 18 lessons for 37 periods');
  });

  it('flags 24 lessons against 15 periods for a person, with those numbers', () => {
    const setup = k8Setup();
    setup.rules.push(chenMornings);
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(check.items).toContainEqual({ ok: false, text: 'Ms. Chen: 24 lessons, 15 periods' });
    expect(check.items).toContainEqual({ ok: false, text: 'Not every teacher has time for their lessons' });
    expect(check.items[0]).toEqual({ ok: true, text: 'Every class: 37 lessons for 37 periods' });
  });

  it('names a class with more lessons than periods', () => {
    const setup = k8Setup();
    setup.activities.push({ id: 'g4-art', name: 'Art', groupIds: ['g4'], peopleIds: ['g4-teacher'], perWeek: 1 });
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(check.items[0]).toEqual({ ok: false, text: '1 of 10 classes has more lessons than periods' });
    expect(check.items[1]).toEqual({ ok: false, text: 'Grade 4: 38 lessons, 37 periods' });
  });

  it('counts the periods of a teacher who works fewer days', () => {
    const setup = k8Setup();
    setup.activities = setup.activities.map((a) => (a.peopleIds.includes('mr-patel') ? { ...a, perWeek: 4 } : a));
    // Every class now has 39 lessons; Mr. Patel has 36 gym lessons on his 4 days (29 periods).
    const check = quickCheck(setup);
    expect(check.items).toContainEqual({ ok: false, text: 'Mr. Patel: 36 lessons, 29 periods' });
  });

  it('names teachers who share lessons when together they are short', () => {
    const setup = k8Setup();
    setup.rules.push({
      id: 'maryam-mondays',
      kind: 'availability',
      strength: 'must',
      target: { peopleIds: ['sr-maryam'] },
      params: { mode: 'only', windows: [{ dayId: 'mon', startMin: at(8, 30), endMin: at(15) }] },
      source: { quote: 'Sr. Maryam only comes on Mondays.' },
      text: 'Sr. Maryam only works Mondays',
    });
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(check.items).toContainEqual({ ok: false, text: 'Br. Yusuf and Sr. Maryam: 60 lessons, room for 45' });
  });

  it("checks a person's own weekly and daily limits", () => {
    const setup = k8Setup();
    setup.people.find((p) => p.id === 'ms-chen').maxPerWeek = 20;
    expect(failing(quickCheck(setup))).toContain('Ms. Chen: 24 lessons, at most 20 a week');
    const daily = k8Setup();
    daily.people.find((p) => p.id === 'ms-chen').maxPerDay = 4;
    expect(failing(quickCheck(daily))).toContain('Ms. Chen: 24 lessons, at most 4 a day on 5 days');
  });

  it('names a lesson that needs more days than the week has', () => {
    const setup = mapleSetup();
    setup.activities[0].perWeek = 3;
    setup.activities[0].maxPerDay = 1;
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(failing(check)).toContain('Math for Grade 4: 3 lessons a week, at most 1 a day, on 2 days');
  });

  it('names a lesson too long for any stretch of the day', () => {
    const setup = mapleSetup();
    setup.activities[0].minutes = 120;
    expect(failing(quickCheck(setup))).toContain('Math for Grade 4: 120 minutes is longer than any open stretch of the day');
  });

  it('counts whole lessons between breaks, not just minutes', () => {
    // Two 60-minute stretches hold 120 minutes but only two 40-minute lessons.
    const setup = mapleSetup();
    setup.days = [
      { id: 'mon', label: 'Monday', iso: 1, ranges: [{ startMin: at(8, 30), endMin: at(10, 40) }], breaks: [{ id: 'recess', label: 'Recess', startMin: at(9, 30), endMin: at(9, 40) }] },
    ];
    setup.activities = [{ id: 'math', name: 'Math', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 3 }];
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(failing(check)).toContain('Grade 4: 3 lessons, 2 periods');
    expect(failing(check)).toContain('Test Teacher: 3 lessons, 2 periods');
  });

  describe('all the staff together', () => {
    // Three teachers with 16 periods each, in two overlapping pairs. Each pair
    // has exactly enough time for its 32 lessons, but all three together have
    // 48 periods for 64 lessons. Grade 8's lessons have no one named, so they
    // get stand-ins, which must not count on either side.
    const overlapping = (standIns) => {
      const setup = mapleSetup();
      setup.groups = ['g4', 'g5', 'g6', 'g7', 'g8'].map((id) => ({ id, name: `Grade ${id.slice(1)}` }));
      setup.people = [
        { id: 't1', name: 'Test Teacher' },
        { id: 't2', name: 'Other Teacher' },
        { id: 't3', name: 'Third Teacher' },
      ];
      setup.activities = [
        { id: 'x4', name: 'Reading', groupIds: ['g4'], peopleIds: ['t1', 't2'], perWeek: 16 },
        { id: 'x5', name: 'Reading', groupIds: ['g5'], peopleIds: ['t1', 't2'], perWeek: 16 },
        { id: 'y6', name: 'Writing', groupIds: ['g6'], peopleIds: ['t2', 't3'], perWeek: 16 },
        { id: 'y7', name: 'Writing', groupIds: ['g7'], peopleIds: ['t2', 't3'], perWeek: 16 },
        ...Array.from({ length: standIns }, (_, i) => ({ id: `free-${i + 1}`, name: 'Free play', groupIds: ['g8'], peopleIds: [], perWeek: 1 })),
      ];
      return setup;
    };

    it('counts only real people when the pre-check says the staff is short', () => {
      const check = quickCheck(overlapping(1));
      expect(check.fits).toBe(false);
      expect(failing(check)).toEqual(['Not every teacher has time for their lessons', 'All teachers together: 64 lessons, room for 48']);
    });

    it("finds the shortage even when stand-ins' free time would hide it from the pre-check", () => {
      const check = quickCheck(overlapping(2));
      expect(check.fits).toBe(false);
      expect(failing(check)).toEqual(['Not every teacher has time for their lessons', 'All teachers together: 64 lessons, room for 48']);
    });
  });

  it('still says the week does not fit when the pre-check finds a problem no line explains', () => {
    jest.isolateModules(() => {
      jest.doMock('../../../../services/scheduleSolver/feasibility', () => ({
        // A stand-in short of time: its line is left out, and nothing else fails.
        preSolveCheck: () => ({ feasible: false, errors: [{ code: 'TEACHER_INSUFFICIENT_AVAILABILITY', message: 'x', details: { teacherId: 'nobody:free' } }], warnings: [] }),
      }));
      const { quickCheck: mocked } = require('../../../../services/timetable/quickCheck');
      const setup = mapleSetup();
      setup.activities.push({ id: 'free', name: 'Free play', groupIds: ['g5'], peopleIds: [], perWeek: 1 });
      const check = mocked(setup);
      expect(check.fits).toBe(false);
      expect(failing(check)).toEqual(['Not everything fits in the week yet. Try fewer or shorter lessons.']);
    });
    jest.dontMock('../../../../services/scheduleSolver/feasibility');
  });

  it('says nothing about the stand-in of a lesson with nobody named; the class line covers it', () => {
    const setup = mapleSetup();
    setup.activities.push({ id: 'free', name: 'Free play', groupIds: ['g5'], peopleIds: [], perWeek: 20 });
    const check = quickCheck(setup);
    expect(check.fits).toBe(false);
    expect(failing(check)).toEqual(['1 of 2 classes has more lessons than periods', 'Grade 5: 21 lessons, 16 periods']);
  });

  it('uses the template words: every team, games and slots', () => {
    const check = quickCheck(leagueSetup());
    expect(check.fits).toBe(true);
    expect(check.items[0]).toEqual({ ok: true, text: 'Every team: 5 games for 12 slots' });
  });

  it('shows a range when classes differ', () => {
    const check = quickCheck(mapleSetup());
    expect(check.items[0]).toEqual({ ok: true, text: 'Every class: 1 to 3 lessons for 16 periods' });
  });

  it('asks for the missing parts of an empty setup', () => {
    const setup = { ...mapleSetup(), groups: [], people: [], places: [], activities: [], rules: [] };
    expect(quickCheck(setup)).toEqual({
      fits: false,
      items: [
        { ok: false, text: 'Add at least one class.' },
        { ok: false, text: 'Add at least one lesson.' },
      ],
    });
  });

  it('gives the validation message for a setup that is not valid', () => {
    const setup = mapleSetup();
    setup.groups = Array.from({ length: 81 }, (_, i) => ({ id: `g${i}`, name: `Group ${i}` }));
    setup.activities = [];
    expect(quickCheck(setup)).toEqual({ fits: false, items: [{ ok: false, text: 'Up to 80 classes for now.' }] });
  });

  it('lists at most 5 failing classes, then how many more', () => {
    const setup = k8Setup();
    for (const g of setup.groups) {
      setup.activities.push({ id: `${g.id}-art`, name: 'Art', groupIds: [g.id], peopleIds: [`${g.id}-teacher`], perWeek: 1 });
    }
    const check = quickCheck(setup);
    expect(check.items[0].text).toBe('10 of 10 classes have more lessons than periods');
    expect(check.items.slice(1, 7).map((i) => i.text)).toEqual([
      'JK: 38 lessons, 37 periods',
      'SK: 38 lessons, 37 periods',
      'Grade 1: 38 lessons, 37 periods',
      'Grade 2: 38 lessons, 37 periods',
      'Grade 3: 38 lessons, 37 periods',
      'And 5 more classes',
    ]);
  });

  it('writes no em dashes', () => {
    const setup = k8Setup();
    setup.rules.push(chenMornings);
    for (const text of texts(quickCheck(setup))) expect(text).not.toMatch(/\u2014/);
  });
});

describe('classLoads', () => {
  it('counts the periods of each class and the periods its lessons use, with the quick check\'s arithmetic', () => {
    const loads = classLoads(k8Setup());
    expect(loads).toHaveLength(10);
    expect(loads[0]).toEqual({ groupId: 'jk', name: 'JK', periods: 37, used: 37 });
    expect(loads.every((l) => l.periods === 37 && l.used === 37)).toBe(true);
  });

  it('counts a double as two periods and a combined lesson in each class', () => {
    const setup = mapleSetup();
    setup.activities[0].minutes = 80;
    const loads = classLoads(setup);
    // Maple Grove: 8 periods a day on 2 days. Grade 4: 2 doubles (4) plus PE (1); Grade 5: PE (1).
    expect(loads).toEqual([
      { groupId: 'g4', name: 'Grade 4', periods: 16, used: 5 },
      { groupId: 'g5', name: 'Grade 5', periods: 16, used: 1 },
    ]);
  });

  it('gives nothing for a setup that is not valid or has no week', () => {
    expect(classLoads({})).toEqual([]);
    const setup = mapleSetup();
    setup.days = [];
    expect(classLoads(setup)).toEqual([]);
  });
});
