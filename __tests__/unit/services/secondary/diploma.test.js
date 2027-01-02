const { progress, rulesFor, slotsFor, substitutionProblem } = require('../../../../services/secondary/diploma');
const { describe: read } = require('../../../../services/secondary/ministry');

let n = 0;
const took = (code, more = {}) => {
  const c = read(code);
  n += 1;
  return { attemptId: `a${n}`, code, title: code, grade: c.grade ?? '9', courseType: c.courseType, subjectArea: c.subjectArea, source: 'class', status: 'completed', mark: 75, creditEarned: c.creditValue, online: false, countsAs: null, substitution: false, ...more };
};
const all = (...codes) => codes.map((c) => took(c));
const at = (attempts, more = {}) => progress({ grade9Year: 2024, attempts, hours: 40, requirements: { literacy: { how: 'test' }, online: { how: 'opted_out' } }, ...more });
const slot = (p, id) => p.compulsory.slots.find((s) => s.id === id);

const NEW = ['ENL1W', 'ENG2D', 'ENG3U', 'ENG4U', 'MTH1W', 'MPM2D', 'MCR3U', 'SNC1W', 'SNC2D', 'AVI1O', 'CGC1W', 'CHC2D', 'FSF1D', 'PPL1O', 'GLC2O', 'CHV2O', 'TAS1O', 'ICS3U'];
const OPTIONAL = ['SBI3U', 'SCH3U', 'SPH3U', 'SBI4U', 'SCH4U', 'SPH4U', 'MHF4U', 'MCV4U', 'BAF3M', 'HSB4U', 'CLU3M', 'ICS4U', 'PPL2O'];

describe('which rules a student has', () => {
  it('go by the year they started Grade 9', () => {
    expect(rulesFor(2023).compulsory).toBe(18);
    expect(rulesFor(2024).compulsory).toBe(17);
    expect(rulesFor(2026).compulsory).toBe(17);
    for (const r of [2023, 2024]) expect(rulesFor(r).slots.reduce((t, s) => t + s.units, 0) / 2).toBe(rulesFor(r).compulsory);
  });
  it('are not guessed when the year is not known', () => {
    const p = at(all('ENL1W'), { grade9Year: null });
    expect(p).toMatchObject({ rules: null, ready: false, credits: { earned: 1, left: 29 } });
    expect(slotsFor(null)).toEqual([]);
  });
});

describe('a whole diploma', () => {
  it('is ready with 17 compulsory and 13 optional credits', () => {
    const p = at(all(...NEW, ...OPTIONAL));
    expect(p.credits).toEqual({ needed: 30, earned: 30, left: 0 });
    expect(p.compulsory.slots.filter((s) => s.earned < s.needed)).toEqual([]);
    expect(p).toMatchObject({ ready: true, compulsory: { left: 0 } });
  });
  it('waits for the hours, literacy and, from 2025, financial literacy', () => {
    const done = all(...NEW, ...OPTIONAL);
    expect(at(done, { hours: 39.5 }).ready).toBe(false);
    expect(at(done, { requirements: { online: { how: 'opted_out' } } }).ready).toBe(false);
    expect(at(done, { grade9Year: 2025 }).ready).toBe(false);
    expect(at(done, { grade9Year: 2025, requirements: { literacy: { how: 'test' }, online: { how: 'opted_out' }, financial_literacy: { how: 'modules' } } }).ready).toBe(true);
  });
  it('asks for two online credits from 2020 on', () => {
    const online = [took('ENG4U', { online: true }), took('MHF4U', { online: true })];
    const get = (y, a) => at(a, { grade9Year: y, requirements: {} }).other.find((o) => o.id === 'online');
    expect(get(2024, online)).toMatchObject({ done: 2, met: true });
    expect(get(2024, online.slice(1))).toMatchObject({ done: 1, met: false });
    expect(get(2019, online)).toBeUndefined();
  });
});

describe('which requirement a course fills', () => {
  it('leaves a course for the requirement only it can meet', () => {
    // The Grade 11 math could be the STEM credit too; it has to be the senior math.
    const p = at(all('MCR3U', 'SBI3U', 'SNC1W', 'SNC2D'));
    expect(slot(p, 'math_senior').earned).toBe(1);
    expect(slot(p, 'science').earned).toBe(2);
    expect(slot(p, 'stem').earned).toBe(1);
  });
  it('takes at most three ESL credits as English', () => {
    const p = at(all('ESLAO', 'ESLBO', 'ESLCO', 'ESLDO'));
    expect(p.compulsory.slots.filter((s) => s.id.startsWith('english')).reduce((t, s) => t + s.earned, 0)).toBe(3);
    expect(p.credits.earned).toBe(4);
  });
  it('takes at most two co-op credits as compulsory ones under the older rules', () => {
    const p = at([took('DCO3O', { creditEarned: 3 })], { grade9Year: 2022 });
    expect(['group_1', 'group_2', 'group_3'].reduce((t, id) => t + slot(p, id).earned, 0)).toBe(2);
  });
  it('takes at most two French credits beyond the compulsory one, also when a Native language is that one', () => {
    const french = ['FSF1D', 'FSF2D', 'FSF3U', 'FSF4U'];
    const extras = (p) => ['group_1', 'group_2', 'group_3'].reduce((t, id) => t + slot(p, id).earned, 0);
    const p = at(all(...french), { grade9Year: 2022 });
    expect([slot(p, 'french').earned, extras(p)]).toEqual([1, 2]);
    expect(extras(at([...all(...french), took('LNAAO', { subjectArea: 'native_languages' })], { grade9Year: 2022 }))).toBeLessThanOrEqual(3);
  });
  it('counts a repeated course once, with its better mark', () => {
    const [first, second] = [took('MCR3U', { mark: 55 }), took('MCR3U', { mark: 78 })];
    const p = at([first, second]);
    expect(p.credits.earned).toBe(1);
    expect(p.repeated).toEqual([first.attemptId]);
  });
  it('follows the office when it says what a course counts as', () => {
    const p = at([took('HSB4U', { countsAs: 'arts', substitution: true })]);
    expect(slot(p, 'arts').earned).toBe(1);
    expect(p.substitutions).toEqual({ used: 1, allowed: 3 });
  });
  it('puts a course where it doesn\'t belong only as a substitution, and never past a limit', () => {
    expect(slot(at([took('HSB4U', { countsAs: 'arts' })]), 'arts').earned).toBe(0);
    const [a, b] = ['FSF2D', 'FSF3U'].map((code) => took(code, { countsAs: 'group_1' }));
    const extras = (p) => ['group_1', 'group_2', 'group_3'].reduce((t, id) => t + slot(p, id).earned, 0);
    expect(extras(at([took('FSF1D', { countsAs: 'group_2' }), a, b], { grade9Year: 2022 }))).toBeLessThanOrEqual(2);
  });
  it('still counts a course toward the certificate once the office placed it in the diploma', () => {
    const six = ['ENL1W', 'ENG2D', 'MTH1W', 'SNC1W', 'CGC1W', 'PPL1O', 'AVI1O'];
    const more = ['SBI3U', 'SCH3U', 'SPH3U', 'BAF3M', 'HSB4U', 'CLU3M', 'PPL2O'];
    expect(at(all(...six, ...more)).certificateReady).toBe(true);
    expect(at([took('ENL1W', { countsAs: 'english_9' }), took('MTH1W', { countsAs: 'math_9' }), ...all('ENG2D', 'SNC1W', 'CGC1W', 'PPL1O', 'AVI1O', ...more)]).certificateReady).toBe(true);
  });
  it('adds the halves of one course up to its credit, and no further', () => {
    const half = (mark, more = {}) => took('MCR3U', { mark, creditEarned: 0.5, ...more });
    expect(at([half(70), half(80)]).credits.earned).toBe(1);
    const three = [half(60), half(70), half(80)];
    expect(at(three)).toMatchObject({ credits: { earned: 1 }, repeated: [three[0].attemptId] });
    const whole = took('MCR3U', { mark: 65 });
    const first = half(90);
    expect(at([first, whole])).toMatchObject({ credits: { earned: 1 }, repeated: [first.attemptId] });
    // Civics is half a credit by itself: taken twice, it still counts once.
    expect(at([took('CHV2O', { mark: 60 }), took('CHV2O', { mark: 70 })]).credits.earned).toBe(0.5);
  });
  it("gives a failed course or a school's own course nothing", () => {
    expect(at([took('ENL1W', { creditEarned: 0, mark: 42, status: 'failed' })]).credits.earned).toBe(0);
  });
  it('takes credits granted for learning elsewhere off what is left', () => {
    const p = at([{ attemptId: 'x', source: 'equivalent', code: null, title: 'Equivalent credits', creditEarned: 16, compulsoryCredits: 10, mark: null }]);
    expect(p.credits).toMatchObject({ earned: 16, left: 14 });
    expect(p.compulsory).toMatchObject({ granted: 10, left: 7 });
  });
});

it("refuses the substitutions the Ministry doesn't allow", () => {
  expect(substitutionProblem(took('ESLAO'))).toMatch(/only as English/);
  expect(substitutionProblem(took('DCO3O'))).toMatch(/Co-operative/);
  expect(substitutionProblem(took('MAT1L'))).toMatch(/locally developed/);
  expect(substitutionProblem(took('HSB4U'))).toBeNull();
});

it('sees a certificate at 14 credits and a scholar at 480 of 600', () => {
  expect(at(all('ENL1W', 'ENG2D', 'MTH1W', 'SNC1W', 'CGC1W', 'PPL1O', 'AVI1O', 'BAF3M', 'HSB4U', 'CLU3M', 'SBI3U', 'SCH3U', 'SPH3U', 'ICS3U')).certificateReady).toBe(true);
  expect(at(['ENG4U', 'MHF4U', 'MCV4U', 'SBI4U', 'SCH4U', 'SPH4U'].map((c) => took(c, { mark: 85 }))).scholarTotal).toBe(510);
});

describe('over time', () => {
  // A small generator, so a failure can be repeated.
  const random = (seed) => () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
  const CODES = [...NEW, ...OPTIONAL, 'FSF2D', 'COW3M', 'ADA2O', 'TGJ2O', 'GLE1O', 'NAC1O', 'BBI2O', 'MFM2P'];

  it('a requirement that was met never comes undone as more is earned, under either set of rules', () => {
    for (let seed = 1; seed <= 60; seed += 1) {
      const next = random(seed);
      const taken = Array.from({ length: 26 }, (_, i) => took(CODES[Math.floor(next() * CODES.length)], { completedOn: `20${10 + i}-06-20`, mark: 50 + Math.floor(next() * 50) }));
      for (const grade9Year of [2022, 2024]) {
        let last = null;
        for (let n = 1; n <= taken.length; n += 1) {
          // The order they are read in doesn't matter: the days do.
          const now = at([...taken.slice(0, n)].reverse(), { grade9Year }).compulsory.slots;
          if (last) now.forEach((s, i) => expect(s.earned).toBeGreaterThanOrEqual(last[i].earned));
          last = now;
        }
      }
    }
  });

  it('a third science goes where there was still room', () => {
    const old = [took('SNC1W', { completedOn: '2025-06-20' }), took('SNC2D', { completedOn: '2026-06-20' })];
    const p = at([took('SBI3U', { completedOn: '2027-01-31' }), ...old]);
    expect(slot(p, 'science').courses).toEqual(old.map((a) => a.attemptId));
    expect(slot(p, 'stem').earned).toBe(1);
  });
});
