// Unit: the quick check, the arithmetic shown on the Check screen. It runs the
// solver's own pre-check on the compiled input and words it with names.

const { quickCheck } = require('../../../../services/timetable/quickCheck');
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
