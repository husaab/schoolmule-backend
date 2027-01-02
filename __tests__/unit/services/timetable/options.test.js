// Unit: naming a build's options by what each is best at (services/timetable/options.js).

const { nameOptions, preferencesFor, minutesText } = require('../../../../services/timetable/options');
const { compileSetup } = require('../../../../services/timetable/compile');
const { birchSetup, birchWeek, k8Setup, at } = require('./setupFixtures');

const move = (week, k, change) => week.map((s) => (`${s.courseId}:${s.sessionIndex}` === k ? { ...s, ...change } : s));
const setup = birchSetup();
const { input, idMap } = compileSetup(setup);
const name = (weeks) => nameOptions(weeks.map((sessions, i) => ({ candidateIndex: i, sessions, metrics: {} })), idMap, { input, setup });

// A: the fixture week (Wednesday English waits until after lunch: 2 hours of gaps).
// B: Math right after lunch on Wednesday (a preference missed, same gaps).
// C: Wednesday English straight after Math (no gaps).
const A = birchWeek();
const B = move(move(A, 'g4-math:2', { startMin: at(11, 50), endMin: at(12, 30) }), 'g4-english:2', { startMin: at(8, 30), endMin: at(9, 10) });
const C = move(A, 'g4-english:2', { startMin: at(9, 10), endMin: at(9, 50) });

describe('nameOptions', () => {
  it('gives distinct titles, each to the one option best at it', () => {
    const out = name([A, B, C]);
    expect(out.map((o) => o.title)).toEqual(['Option 1', 'Option 2', 'Fewest teacher gaps']);
    expect(new Set(out.map((o) => o.title)).size).toBe(3);
    expect(out.map((o) => o.index)).toEqual([0, 1, 2]);
  });

  it('names the one option that keeps every preference', () => {
    expect(name([A, B]).map((o) => o.title)).toEqual(['Keeps every preference', 'Option 2']);
  });

  it('gives a tie no title at all', () => {
    expect(name([A, A]).map((o) => o.title)).toEqual(['Option 1', 'Option 2']);
  });

  it('says one line of numbers in meta.text, with the numbers beside it', () => {
    const [a, b, c] = name([A, B, C]);
    expect(a.meta.text).toBe('Keeps its 1 preference. 2 hours of teacher gaps a week. Classes have 2 to 3 lessons a day.');
    expect(b.meta.text).toBe('Keeps 0 of 1 preference. 2 hours of teacher gaps a week. Classes have 2 to 3 lessons a day.');
    expect(c.meta).toMatchObject({ preferencesKept: 1, preferencesTotal: 1, teacherGapMinutes: 0, lessonsPerDay: { min: 2, max: 3 } });
    expect(c.meta.text).toContain('No teacher gaps');
    for (const o of [a, b, c]) expect(o.meta.text).not.toMatch(/\u2014/);
  });

  it('calls a lone option by what it keeps, or Option 1', () => {
    expect(name([A])[0].title).toBe('Keeps every preference');
    expect(name([B])[0].title).toBe('Option 1');
  });

  it('leaves a stand-in teacher ("No one") out of the gaps', () => {
    const s = birchSetup();
    s.activities[2].peopleIds = [];
    const c = compileSetup(s);
    const standIn = c.input.courses.find((x) => x.courseId === 'g4-english').teacherId;
    const week = A.map((x) => (x.courseId === 'g4-english' ? { ...x, teacherId: standIn } : x));
    const [o] = nameOptions([{ sessions: week }], c.idMap, { input: c.input, setup: s });
    expect(o.meta.teacherGapMinutes).toBe(0);
  });
});

describe('preferencesFor', () => {
  it("counts by the setup's rules, a rule the compiler split counting once, with its words", () => {
    expect(preferencesFor(input, idMap, setup, A)).toEqual({ kept: 1, total: 1, missed: [] });
    expect(preferencesFor(input, idMap, setup, B)).toEqual({ kept: 0, total: 1, missed: [{ ruleId: 'math-after-lunch', text: "Math isn't right after lunch", count: 1 }] });
    const k8 = k8Setup();
    const c = compileSetup(k8);
    expect(preferencesFor(c.input, c.idMap, k8, []).total).toBe(1);
  });
});

describe('minutesText', () => {
  it('reads like a person would say it', () => {
    expect(minutesText(1)).toBe('1 minute');
    expect(minutesText(45)).toBe('45 minutes');
    expect(minutesText(80)).toBe('1 hour 20 minutes');
    expect(minutesText(120)).toBe('2 hours');
    expect(minutesText(661)).toBe('11 hours');
  });
});
