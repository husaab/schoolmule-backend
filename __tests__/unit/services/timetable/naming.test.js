// naming (services/timetable/naming.js): an activity in the template's words.
// Made-up names only.

const { compileSetup } = require('../../../../services/timetable/compile');
const { naming } = require('../../../../services/timetable/naming');
const { birchSetup, leagueSetup } = require('./setupFixtures');

const named = (setup) => {
  const { input, idMap } = compileSetup(setup, { budgetMs: 8000, candidateCount: 3 });
  return naming({ input, idMap, setup });
};

describe('naming: an activity and its lessons', () => {
  it('says an activity for its groups, and how many of its lessons, in the template\'s words', () => {
    const n = named(birchSetup());
    expect(n.courseLabel('g4-math')).toBe('Math for Grade 4');
    expect(n.courseLessons('g4-math', 4)).toBe('4 Math lessons for Grade 4');
    expect(n.courseLessons('g4-math', 1)).toBe('1 Math lesson for Grade 4');
    const camp = birchSetup();
    camp.template = 'camp';
    expect(named(camp).courseLessons('g4-math', 2)).toBe('2 Math activities for Grade 4');
  });

  it("calls a league's game by its own name, never for its teams", () => {
    const n = named(leagueSetup());
    expect(n.courseLabel('lions-vs-bulls')).toBe('Lions vs Bulls');
    expect(n.courseLessons('lions-vs-bulls', 1)).toBe('1 Lions vs Bulls game');
    expect(n.courseLessons('lions-vs-bulls', 2)).toBe('2 Lions vs Bulls games');
  });

  it('knows nothing of an activity that is not there', () => {
    const n = named(birchSetup());
    expect(n.courseLabel('nowhere')).toBeNull();
    expect(n.courseLessons('nowhere', 1)).toBeNull();
  });
});
