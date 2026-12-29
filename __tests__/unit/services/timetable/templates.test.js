// Unit: the four templates: their words, examples, day mode and default rules.

const { TEMPLATES, TEMPLATE_ORDER, wordsFor } = require('../../../../services/timetable/templates');
const { validateSetup } = require('../../../../services/timetable/setupSchema');
const { takenIds } = require('../../../../services/timetable/names');
const { k8Setup, mapleSetup, leagueSetup } = require('./setupFixtures');

describe('TEMPLATES', () => {
  // The web shows these as card headings, so they match its TEMPLATE_COPY.labels word for word.
  it('has the same short card headings as the web', () => {
    expect(TEMPLATE_ORDER).toEqual(['school', 'camp', 'event', 'league']);
    expect(TEMPLATES.school.labels).toEqual({ groups: 'Classes', people: 'Teachers', activities: 'Subjects', places: 'Rooms', days: 'Days' });
    expect(TEMPLATES.camp.labels).toEqual({ groups: 'Groups', people: 'Leaders', activities: 'Activities', places: 'Places', days: 'Days' });
    expect(TEMPLATES.event.labels).toEqual({ groups: 'Tracks', people: 'Speakers', activities: 'Sessions', places: 'Rooms', days: 'Days' });
    expect(TEMPLATES.league.labels).toEqual({ groups: 'Teams', people: 'Officials', activities: 'Games', places: 'Fields', days: 'Dates' });
  });

  it("describes each template for the picker in the design's longer words", () => {
    expect(TEMPLATES.school.description).toBe('Classes, teachers, subjects');
    expect(TEMPLATES.camp.description).toBe('Groups or cabins, leaders or counsellors, activities or stations');
    expect(TEMPLATES.event.description).toBe('Tracks or audiences, speakers or hosts, sessions or talks');
    expect(TEMPLATES.league.description).toBe('Teams, referees or officials, games (two teams each)');
    expect(JSON.parse(JSON.stringify(TEMPLATES)).camp.description).toBe(TEMPLATES.camp.description);
  });

  it('uses weekdays for a school and labelled days for the rest', () => {
    expect(TEMPLATES.school.dayMode).toBe('weekday');
    for (const id of ['camp', 'event', 'league']) expect(TEMPLATES[id].dayMode).toBe('labelled');
  });

  it('carries example text, with the K-8 paragraph first for a school', () => {
    for (const id of TEMPLATE_ORDER) {
      expect(TEMPLATES[id].id).toBe(id);
      expect(TEMPLATES[id].examples.length).toBeGreaterThan(0);
      for (const ex of TEMPLATES[id].examples) {
        expect(ex.text.length).toBeGreaterThan(100);
        expect(ex.text).not.toMatch(/\u2014/);
      }
    }
    expect(TEMPLATES.school.examples[0].text).toMatch(/^We're a small school, JK to Grade 8/);
  });

  it('serializes to JSON without the rule builders', () => {
    const json = JSON.parse(JSON.stringify(TEMPLATES));
    expect(json.school.labels.groups).toBe('Classes');
    expect(json.school.defaultRules).toBeUndefined();
  });

  it('gives sentence words per template, with a school fallback', () => {
    expect(wordsFor('league').one.groups).toBe('team');
    expect(wordsFor('school').lesson).toEqual({ one: 'lesson', many: 'lessons' });
    expect(wordsFor('nonsense').one.groups).toBe('class');
  });
});

describe('default rules', () => {
  it('school: a subject at most once a day unless it is needed more, as an assumed Prefer rule', () => {
    const setup = k8Setup();
    const rules = TEMPLATES.school.defaultRules(setup);
    expect(rules).toHaveLength(1);
    const [rule] = rules;
    expect(rule).toMatchObject({ kind: 'spread', strength: 'prefer', params: { maxPerDay: 1 } });
    expect(typeof rule.source.assumed).toBe('string');
    expect(rule.source.assumed.length).toBeGreaterThan(0);
    const picked = new Set(rule.target.activityIds);
    for (const a of setup.activities) expect(picked.has(a.id)).toBe(a.perWeek <= 5);
    expect(rule.text).toBe('A subject comes at most once a day, except Play-based, English and Math');
    expect(takenIds(setup).has(rule.id)).toBe(false);
  });

  it('school: leaves out a subject that sets its own daily limit, and says nothing when no subject fits', () => {
    const setup = mapleSetup();
    setup.activities[0].maxPerDay = 2;
    const [rule] = TEMPLATES.school.defaultRules(setup);
    expect(rule.target.activityIds).toEqual(['pe']);
    expect(rule.text).toBe('A subject comes at most once a day');
    const none = mapleSetup();
    none.activities = [];
    expect(TEMPLATES.school.defaultRules(none)).toEqual([]);
  });

  it('camp: nothing back to back in the same place, on every place', () => {
    const setup = { ...mapleSetup(), template: 'camp', places: [{ id: 'pool', name: 'Pool' }, { id: 'dock', name: 'Dock' }] };
    setup.activities[1].placeId = 'pool';
    expect(TEMPLATES.camp.defaultRules(setup)).toEqual([
      expect.objectContaining({
        kind: 'consecutive', strength: 'prefer', target: { placeIds: ['pool', 'dock'] }, params: { maxInRow: 1 },
        text: 'Nothing back to back in the same place',
      }),
    ]);
    expect(TEMPLATES.camp.defaultRules({ ...setup, places: [] })).toEqual([]);
  });

  it('event: no rules, the solver already keeps speakers and tracks apart', () => {
    expect(TEMPLATES.event.defaultRules({ ...mapleSetup(), template: 'event' })).toEqual([]);
  });

  it('league: a team plays at most once a day, Must', () => {
    const setup = leagueSetup();
    const [rule] = TEMPLATES.league.defaultRules(setup);
    expect(rule).toMatchObject({
      kind: 'load', strength: 'must', params: { maxPerDay: 1 }, text: 'A team plays at most once a day',
      target: { groupIds: setup.groups.map((g) => g.id) },
    });
    expect('assumed' in rule.source).toBe(true);
  });

  it('every default rule passes validateSetup once added', () => {
    const cases = [
      ['school', k8Setup()],
      ['league', leagueSetup()],
      ['camp', { ...mapleSetup(), template: 'camp' }],
    ];
    for (const [id, setup] of cases) {
      setup.rules.push(...TEMPLATES[id].defaultRules(setup));
      expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });
    }
  });
});
