// readClosest (services/timetable/closest.js): the solver's closest week,
// checked lesson by lesson and put into words. Made-up names only.
//
// Split lessons are checked the way the solver builds them
// (schedule-solver model.py _build_parallel, _line_up): lesson k of every
// partner is placed with the others' lesson k, at one day and start, or left
// out with them. So the partners place the same lesson numbers, and each of
// those lessons sits side by side.

const { readClosest } = require('../../../../services/timetable/closest');
const { compileSetup } = require('../../../../services/timetable/compile');
const { naming } = require('../../../../services/timetable/naming');
const { birchSetup, birchWeek, leagueSetup, at } = require('./setupFixtures');

const compiled = (setup, pins = []) => {
  const { input, idMap } = compileSetup(setup, { budgetMs: 8000, candidateCount: 3 });
  input.pins = pins;
  return { input, idMap, n: naming({ input, idMap, setup }) };
};

// Birch Lane with French and Spanish as a split lesson, `perWeek` a week each.
const splitSetup = (perWeek) => {
  const setup = birchSetup();
  setup.people.push({ id: 'ms-chen', name: 'Ms. Chen' }, { id: 'other-teacher', name: 'Other Teacher' });
  setup.activities.push(
    { id: 'g4-french', name: 'French', groupIds: ['g4'], peopleIds: ['ms-chen'], perWeek, parallelGroup: 'languages' },
    { id: 'g4-spanish', name: 'Spanish', groupIds: ['g4'], peopleIds: ['other-teacher'], perWeek, parallelGroup: 'languages' },
  );
  return setup;
};
const MON = 1;
const TUE = 2;
const WED = 3;
const lang = (courseId, sessionIndex, day, startMin = at(10, 30)) => ({
  courseId, sessionIndex, courseName: courseId === 'g4-french' ? 'French' : 'Spanish', classGroupId: 'g4',
  teacherId: courseId === 'g4-french' ? 'ms-chen' : 'other-teacher', roomId: null, day, startMin, endMin: startMin + 40,
});
const leftOut = (french, spanish) => [
  ...(french ? [{ courseId: 'g4-french', classGroupId: 'g4', count: french }] : []),
  ...(spanish ? [{ courseId: 'g4-spanish', classGroupId: 'g4', count: spanish }] : []),
];
const answer = (langs, unplaced) => ({
  ok: true,
  mode: 'closest',
  partial: { placedSessions: [...birchWeek(), ...langs], unplaced },
  meta: { optimal: true, timedOut: false },
});
const read = (perWeek, langs, unplaced, pins) => readClosest(answer(langs, unplaced), compiled(splitSetup(perWeek), pins));
const refusedAsSplit = (r) => expect(r).toMatchObject({ ok: false, outcome: 'oracle', codes: expect.arrayContaining(['PARALLEL_MISMATCH']) });

describe('readClosest: split lessons', () => {
  it('shows partners placed together, lesson by lesson', () => {
    const r = read(2, [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON)], leftOut(1, 1));
    expect(r.ok).toBe(true);
    expect(r.closest).toMatchObject({ placedCount: 10, unplacedCount: 2 });
  });

  it('refuses partners whose same lesson runs at different times', () => {
    // Lesson 1 of each, French on Monday and Spanish on Tuesday, one of each left out.
    refusedAsSplit(read(2, [lang('g4-french', 1, MON), lang('g4-spanish', 1, TUE)], leftOut(1, 1)));
    // Lesson 0, the same.
    refusedAsSplit(read(2, [lang('g4-french', 0, MON), lang('g4-spanish', 0, TUE)], leftOut(1, 1)));
  });

  it('refuses a partner placed without its other half', () => {
    // French is whole (Monday and Tuesday); Spanish's one lesson is alone on Wednesday.
    refusedAsSplit(read(2, [lang('g4-french', 0, MON), lang('g4-french', 1, TUE), lang('g4-spanish', 1, WED)], leftOut(0, 1)));
    // ...or at the same time as French's other lesson: still not its own lesson 1's partner.
    refusedAsSplit(read(2, [lang('g4-french', 0, MON), lang('g4-french', 1, TUE), lang('g4-spanish', 1, MON)], leftOut(0, 1)));
  });

  it('refuses partners that place different lessons, even side by side', () => {
    // French's lesson 0 with Spanish's lesson 1: the solver only ever pairs lesson k with lesson k.
    refusedAsSplit(read(2, [lang('g4-french', 0, MON), lang('g4-spanish', 1, MON)], leftOut(1, 1)));
  });

  it('refuses a lesson number the week does not have, or one placed twice', () => {
    const misnumbered = (r) => expect(r).toMatchObject({ ok: false, outcome: 'oracle', codes: expect.arrayContaining(['SESSION_INDEX']) });
    misnumbered(read(2, [lang('g4-french', 2, MON), lang('g4-spanish', 2, MON)], leftOut(1, 1)));
    misnumbered(read(2, [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON), lang('g4-french', 0, TUE), lang('g4-spanish', 0, TUE)], []));
    // Not only in a split lesson: an ordinary activity's lessons are numbered within its week too.
    const placed = answer([lang('g4-french', 0, MON), lang('g4-spanish', 0, MON)], leftOut(1, 1));
    const mathTwice = placed.partial.placedSessions.find((s) => s.courseId === 'g4-math' && s.sessionIndex === 2);
    mathTwice.sessionIndex = 1;
    misnumbered(readClosest(placed, compiled(splitSetup(2))));
  });

  describe('a locked split lesson, which the solver may leave out of order', () => {
    // French's lesson 2 is locked on Wednesday at 10:30. With a pin in the
    // bundle the solver does not place lessons in order, so it may keep 0 and 2.
    const pins = [{ courseId: 'g4-french', sessionIndex: 2, day: WED, startMin: at(10, 30), teacherId: 'ms-chen', roomId: null }];

    it('shows lessons 0 and 2 placed side by side, with lesson 1 of each left out, numbered as the solver sent them', () => {
      const langs = [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON), lang('g4-french', 2, WED), lang('g4-spanish', 2, WED)];
      const r = read(3, langs, leftOut(1, 1), pins);
      expect(r.ok).toBe(true);
      expect(r.closest).toMatchObject({ placedCount: 12, unplacedCount: 2 });
      const indexes = (id) => r.closest.sessions.filter((s) => s.courseId === id).map((s) => s.sessionIndex);
      expect(indexes('g4-french')).toEqual([0, 2]);
      expect(indexes('g4-spanish')).toEqual([0, 2]);
    });

    it('refuses it when lesson 2 of each runs at a different time', () => {
      const langs = [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON), lang('g4-french', 2, WED), lang('g4-spanish', 2, TUE)];
      refusedAsSplit(read(3, langs, leftOut(1, 1), pins));
    });

    it('refuses it when the partners keep different lessons', () => {
      const langs = [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON), lang('g4-french', 2, WED), lang('g4-spanish', 1, WED)];
      refusedAsSplit(read(3, langs, leftOut(1, 1), pins));
    });

    it('still checks the lock itself', () => {
      const langs = [lang('g4-french', 0, MON), lang('g4-spanish', 0, MON), lang('g4-french', 2, TUE), lang('g4-spanish', 2, TUE)];
      expect(read(3, langs, leftOut(1, 1), pins)).toMatchObject({ ok: false, outcome: 'oracle', codes: expect.arrayContaining(['PIN_MOVED']) });
    });
  });
});

describe('readClosest: what is left out, in words', () => {
  it("names a league's game by its own name, never as for its teams", () => {
    const setup = leagueSetup();
    const c = compiled(setup);
    const game = { courseId: 'tigers-vs-wolves', sessionIndex: 0, courseName: 'Tigers vs Wolves', classGroupId: 'tigers', classGroupIds: ['tigers', 'wolves'], teacherId: 'alex', roomId: 'south-field', day: 6, startMin: at(9), endMin: at(10) };
    const unplaced = c.input.courses.filter((x) => x.courseId !== 'tigers-vs-wolves').map((x) => ({ courseId: x.courseId, classGroupId: x.classGroupId, count: x.sessionsPerWeek }));
    const r = readClosest({ ok: true, mode: 'closest', partial: { placedSessions: [game], unplaced }, meta: { optimal: false } }, c);
    expect(r.ok).toBe(true);
    expect(r.closest.unplaced.find((u) => u.activityId === 'lions-vs-bulls')).toEqual({ activityId: 'lions-vs-bulls', groupId: 'lions', count: 1, text: '1 Lions vs Bulls game' });
    expect(r.closest).toMatchObject({ placedCount: 1, unplacedCount: 14, best: false });
  });
});
