// Unit: when a read gives a setup that doesn't validate, the items at fault
// move to `unhandled` and the rest of the read survives. Never widens a rule:
// a rule that loses every lesson it named goes too.

const { repairSetup } = require('../../../../services/timetable/ai/repair');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const { k8Setup } = require('./setupFixtures');

describe('repairSetup', () => {
  it('leaves a valid setup as it is', () => {
    const out = repairSetup(k8Setup());
    expect(out.setup).toEqual(k8Setup());
    expect(out.unhandled).toEqual([]);
  });

  it('drops a rule that names someone not in the list, with the reason', () => {
    const setup = k8Setup();
    setup.rules[1].target = { peopleIds: ['nobody'] };
    const out = repairSetup(setup);
    expect(validateSetup(out.setup)).toEqual({ ok: true, errors: [] });
    expect(out.setup.rules.map((r) => r.id)).toEqual(['quran-morning', 'math-after-lunch', 'three-in-a-row']);
    expect(out.unhandled).toEqual([{ quote: setup.rules[1].source.quote, reason: expect.stringContaining("isn't in your list") }]);
  });

  it('drops a lesson that is not valid and takes it out of the rules that named it', () => {
    const setup = k8Setup();
    const bad = setup.activities.findIndex((a) => a.id === 'jk-quran');
    setup.activities[bad].perWeek = 0;
    const out = repairSetup(setup);
    expect(validateSetup(out.setup).ok).toBe(true);
    expect(out.setup.activities.map((a) => a.id)).not.toContain('jk-quran');
    const quran = out.setup.rules.find((r) => r.id === 'quran-morning');
    expect(quran.target.activityIds).not.toContain('jk-quran');
    expect(quran.target.activityIds.length).toBe(9);
    expect(out.unhandled).toEqual([{ quote: 'Quran', reason: expect.stringContaining('a week') }]);
  });

  it('drops a rule whose every lesson was dropped, rather than leave it for everyone', () => {
    const setup = k8Setup();
    setup.activities.forEach((a) => {
      if (a.name === 'Quran') a.perWeek = 0;
    });
    const out = repairSetup(setup);
    expect(validateSetup(out.setup).ok).toBe(true);
    expect(out.setup.rules.map((r) => r.id)).not.toContain('quran-morning');
  });

  it('does not change its input', () => {
    const setup = k8Setup();
    setup.rules[1].target = { peopleIds: ['nobody'] };
    const copy = JSON.parse(JSON.stringify(setup));
    repairSetup(setup);
    expect(setup).toEqual(copy);
  });

  it('gives null when what is wrong is not one item', () => {
    const setup = k8Setup();
    setup.version = 2;
    expect(repairSetup(setup)).toBeNull();
  });
});
