// Unit: a lesson that can't go where it was moved, said with names
// (services/timetable/messages.js).

const { whyNot, violationReason, cantMove, cantSave } = require('../../../../services/timetable/messages');
const { naming } = require('../../../../services/timetable/naming');
const { compileSetup } = require('../../../../services/timetable/compile');
const { validateCandidate } = require('../../../../services/scheduleSolver/validator');
const { birchSetup, birchWeek, leagueSetup, at } = require('./setupFixtures');

const compiled = (setup = birchSetup()) => {
  const { input, idMap } = compileSetup(setup);
  return { input, idMap, n: naming({ input, idMap, setup }) };
};
const move = (week, k, change) => week.map((s) => (`${s.courseId}:${s.sessionIndex}` === k ? { ...s, ...change } : s));
const find = (week, k) => week.find((s) => `${s.courseId}:${s.sessionIndex}` === k);

describe('whyNot', () => {
  const { input, n } = compiled();

  it("says a person's day off with the weekday, plural", () => {
    const week = move(birchWeek(), 'g4-gym:0', { day: 3, startMin: at(9, 50), endMin: at(10, 30) });
    expect(whyNot(n, input, week, find(week, 'g4-gym:0'))).toBe("Mr. Patel doesn't teach on Wednesdays");
  });

  it('says who already has a lesson then', () => {
    const week = move(birchWeek(), 'g4-english:0', { startMin: at(8, 30), endMin: at(9, 10) });
    expect(whyNot(n, input, week, find(week, 'g4-english:0'))).toBe('Test Teacher already has Math for Grade 4 then');
  });

  it('says the class already has a lesson then when the people differ', () => {
    const week = move(birchWeek(), 'g4-gym:0', { startMin: at(8, 30), endMin: at(9, 10) });
    expect(whyNot(n, input, week, find(week, 'g4-gym:0'))).toBe('Grade 4 already has Math for Grade 4 then');
  });

  it('says a break by its name, and the hours of the day', () => {
    let week = move(birchWeek(), 'g4-math:0', { startMin: at(11, 10), endMin: at(11, 50) });
    expect(whyNot(n, input, week, find(week, 'g4-math:0'))).toBe("that's during Lunch");
    week = move(birchWeek(), 'g4-math:0', { startMin: at(13, 10), endMin: at(13, 50) });
    expect(whyNot(n, input, week, find(week, 'g4-math:0'))).toBe("that's outside Monday's hours");
  });

  it('says how often a subject would come in one day, past its most a day', () => {
    const setup = birchSetup();
    setup.activities[1].maxPerDay = 1;
    const c = compiled(setup);
    const week = move(birchWeek(), 'g4-math:1', { day: 1, startMin: at(10, 30), endMin: at(11, 10) });
    expect(whyNot(c.n, c.input, week, find(week, 'g4-math:1'))).toBe('Math would come twice on Monday');
  });

  it('finds nothing for a lesson that is fine', () => {
    expect(whyNot(n, input, birchWeek(), birchWeek()[0])).toBeNull();
  });

  it('never names a stand-in ("No one")', () => {
    const setup = birchSetup();
    setup.activities[2].peopleIds = [];
    const c = compiled(setup);
    const standIn = c.input.courses.find((x) => x.courseId === 'g4-english').teacherId;
    const week = birchWeek().map((s) => (s.courseId === 'g4-english' ? { ...s, teacherId: standIn } : s));
    const moved = move(week, 'g4-english:0', { startMin: at(8, 30), endMin: at(9, 10) });
    const text = whyNot(c.n, c.input, moved, find(moved, 'g4-english:0'));
    expect(text).toBe('Grade 4 already has Math for Grade 4 then');
    expect(text).not.toMatch(/No one/);
  });

  it("uses the template's words: a league's day is no weekday", () => {
    const setup = leagueSetup();
    const c = compiled(setup);
    // Its days go by their own iso: Saturday is 6, and 1 is none of its days.
    expect(c.n.onDays(6)).toBe('on Saturday');
    expect(c.n.onDays(1)).not.toBe('on Saturday');
  });
});

describe('violationReason and cantMove', () => {
  const { n } = compiled();

  it("quotes a broken rule's own words", () => {
    expect(violationReason(n, { code: 'RULE_WINDOW', ruleId: 'math-after-lunch' })).toBe('it breaks "Math isn\'t right after lunch"');
    expect(violationReason(n, { code: 'RULE_WINDOW', ruleId: 'unknown' })).toBe('it breaks one of your rules');
  });

  it('has plain words for every other kind, and no em dash', () => {
    for (const code of ['SPARE_VIOLATION', 'MAX_DAYS_EXCEEDED', 'TEACHER_OVER_MAX', 'PARALLEL_MISMATCH', 'WRONG_SESSION_COUNT', 'SOMETHING_NEW']) {
      const text = violationReason(n, { code });
      expect(text).toMatch(/^[a-z]/);
      expect(text).not.toMatch(/\u2014|_/);
    }
  });

  it('names the new day, or the new time on the same day', () => {
    const from = birchWeek()[0];
    expect(cantMove(n, { ...from, day: 3 }, from, 'x')).toBe("Can't move Math to Wednesday: x.");
    expect(cantMove(n, { ...from, startMin: at(10, 30) }, from, 'x')).toBe("Can't move Math to 10:30: x.");
  });
});

describe('cantSave', () => {
  it('names the first lesson that breaks the setup', () => {
    const { input, n } = compiled();
    const week = move(birchWeek(), 'g4-gym:1', { day: 3, startMin: at(9, 50), endMin: at(10, 30) });
    const text = cantSave(n, input, week, validateCandidate(input, { sessions: week }));
    expect(text).toBe("This timetable can't be saved: Gym on Wednesday at 9:50, Mr. Patel doesn't teach on Wednesdays.");
  });
});
