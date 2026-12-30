// Unit: validateSetup, the shape and size checks on a TimetableSetup.

const { validateSetup } = require('../../../../services/timetable/setupSchema');
const LIMITS = require('../../../../config/timetableLimits');
const { k8Setup, mapleSetup, leagueSetup, campSetup } = require('./setupFixtures');

const messages = (result) => result.errors.map((e) => e.message);
const paths = (result) => result.errors.map((e) => e.path);

function rule(overrides = {}) {
  return {
    id: 'r1',
    kind: 'spread',
    strength: 'prefer',
    target: { activityIds: ['math'] },
    params: { maxPerDay: 1 },
    source: { quote: 'Math at most once a day.' },
    text: 'Math at most once a day',
    ...overrides,
  };
}

function withRule(r) {
  const setup = mapleSetup();
  setup.rules = [r];
  return validateSetup(setup);
}

describe('validateSetup: good setups', () => {
  it('accepts the fixtures', () => {
    expect(validateSetup(k8Setup())).toEqual({ ok: true, errors: [] });
    expect(validateSetup(mapleSetup())).toEqual({ ok: true, errors: [] });
    expect(validateSetup(leagueSetup())).toEqual({ ok: true, errors: [] });
  });

  it('accepts an empty setup, as a blank form or an empty read leaves it', () => {
    const setup = { ...mapleSetup(), days: [], groups: [], people: [], places: [], activities: [], rules: [] };
    expect(validateSetup(setup).ok).toBe(true);
  });

  it('accepts a lesson with nobody named, and a lesson rule narrowed by people and places', () => {
    const setup = mapleSetup();
    setup.activities.push({ id: 'free', name: 'Free play', groupIds: ['g5'], peopleIds: [], perWeek: 2 });
    setup.rules.push(rule({ id: 'r2', kind: 'window', target: { peopleIds: ['t1'] }, params: { mode: 'only', windows: [{ startMin: 510, endMin: 685 }] } }));
    setup.rules.push(rule({ id: 'r3', target: { placeIds: ['gym'] } }));
    expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });
  });
});

describe('validateSetup: size caps', () => {
  it('rejects 81 groups with a plain message naming the cap', () => {
    const setup = mapleSetup();
    setup.groups = Array.from({ length: 81 }, (_, i) => ({ id: `g${i}`, name: `Group ${i}` }));
    setup.activities = [];
    const result = validateSetup(setup);
    expect(result.ok).toBe(false);
    expect(messages(result)).toEqual(['Up to 80 classes for now.']);
    expect(paths(result)).toEqual(['/groups']);
    expect(LIMITS.MAX_GROUPS).toBe(80);
  });

  it('uses the template words: 81 teams in a league', () => {
    const setup = leagueSetup();
    setup.groups = Array.from({ length: 81 }, (_, i) => ({ id: `t${i}`, name: `Team ${i}` }));
    setup.pairings = undefined;
    delete setup.pairings;
    expect(messages(validateSetup(setup))).toEqual(['Up to 80 teams for now.']);
  });

  it('rejects activities that add up to more than 2000 sessions a week', () => {
    const setup = mapleSetup();
    setup.activities = Array.from({ length: 21 }, (_, i) => ({
      id: `a${i}`, name: `Lesson ${i}`, groupIds: ['g4'], peopleIds: ['t1'], perWeek: 100,
    }));
    const result = validateSetup(setup);
    expect(result.ok).toBe(false);
    expect(messages(result)).toEqual(['Up to 2000 lessons a week for now.']);
  });

  it('counts round robin games towards the sessions cap', () => {
    const setup = leagueSetup();
    setup.pairings.perPair = 134; // 15 pairs x 134 = 2010 games
    expect(messages(validateSetup(setup))).toEqual(['Up to 2000 games a week for now.']);
    setup.pairings.perPair = 133; // 1995
    expect(validateSetup(setup).ok).toBe(true);
  });

  it('caps the people one lesson can choose from at 20, in plain words', () => {
    expect(LIMITS.MAX_PEOPLE_PER_ACTIVITY).toBe(20);
    const setup = mapleSetup();
    setup.people = Array.from({ length: 21 }, (_, i) => ({ id: `p${i + 1}`, name: `Test Teacher ${i + 1}` }));
    setup.activities = [{ ...setup.activities[0], peopleIds: setup.people.map((p) => p.id) }];
    setup.rules = [];
    const result = validateSetup(setup);
    expect(result.errors).toEqual([{ path: '/activities/0/peopleIds', message: `${setup.activities[0].name} can have up to 20 teachers to choose from.` }]);
    setup.activities[0].peopleIds = setup.people.slice(0, 20).map((p) => p.id);
    expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });

    // A round robin's officials too, in the league's words.
    const league = leagueSetup();
    league.people = Array.from({ length: 21 }, (_, i) => ({ id: `o${i + 1}`, name: `Test Official ${i + 1}` }));
    league.pairings.peopleIds = league.people.map((p) => p.id);
    league.activities = league.activities.map((a) => ({ ...a, peopleIds: [] }));
    league.rules = [];
    expect(validateSetup(league).errors).toEqual([{ path: '/pairings/peopleIds', message: 'The round robin can have up to 20 officials to choose from.' }]);
  });

  it('caps people, places, activities, rules and days too', () => {
    const big = (n, make) => Array.from({ length: n }, (_, i) => make(i));
    const cases = [
      ['people', big(LIMITS.MAX_PEOPLE + 1, (i) => ({ id: `p${i}`, name: `Person ${i}` })), 'Up to 150 teachers for now.'],
      ['places', big(LIMITS.MAX_PLACES + 1, (i) => ({ id: `r${i}`, name: `Room ${i}` })), 'Up to 80 rooms for now.'],
      ['activities', big(LIMITS.MAX_ACTIVITIES + 1, (i) => ({ id: `a${i}`, name: 'Math', groupIds: ['g4'], peopleIds: [], perWeek: 1 })), 'Up to 600 subjects for now.'],
      ['rules', big(LIMITS.MAX_RULES + 1, (i) => rule({ id: `r${i}` })), 'Up to 200 rules for now.'],
      ['days', big(8, (i) => ({ id: `d${i}`, label: `Day ${i}`, iso: (i % 7) + 1, ranges: [], breaks: [] })), 'Up to 7 days for now.'],
    ];
    for (const [key, list, message] of cases) {
      const setup = mapleSetup();
      setup[key] = list;
      expect(messages(validateSetup(setup))).toEqual([message]);
    }
  });
});

describe('validateSetup: rules', () => {
  it('rejects a rule that targets an unknown activity id', () => {
    const result = withRule(rule({ target: { activityIds: ['math', 'no-such-lesson'] } }));
    expect(result.ok).toBe(false);
    expect(paths(result)).toEqual(['/rules/0/target/activityIds/1']);
    expect(messages(result)[0]).toBe('The rule "Math at most once a day" names a subject that isn\'t in your list.');
  });

  it('rejects unknown people, groups and places in a target', () => {
    expect(paths(withRule(rule({ target: { peopleIds: ['nobody'] } })))).toEqual(['/rules/0/target/peopleIds/0']);
    expect(paths(withRule(rule({ target: { groupIds: ['g9'] } })))).toEqual(['/rules/0/target/groupIds/0']);
    expect(paths(withRule(rule({ target: { placeIds: ['pool'] } })))).toEqual(['/rules/0/target/placeIds/0']);
  });

  it('rejects an availability, consecutive or load rule that names lessons', () => {
    for (const [kind, params] of [
      ['availability', { mode: 'never', windows: [{ startMin: 510, endMin: 600 }] }],
      ['consecutive', { maxInRow: 2 }],
      ['load', { maxPerDay: 3 }],
    ]) {
      const result = withRule(rule({ kind, params, target: { activityIds: ['math'], peopleIds: ['t1'] } }));
      expect(result.ok).toBe(false);
      expect(paths(result)).toEqual(['/rules/0/target/activityIds']);
      expect(messages(result)[0]).toMatch(/is about teachers, classes or rooms, so it can't name subjects/);
    }
  });

  it('rejects a load rule on places, and a spares limit that names no person', () => {
    expect(paths(withRule(rule({ kind: 'load', params: { maxPerDay: 3 }, target: { placeIds: ['gym'] } })))).toEqual(['/rules/0/target/placeIds']);
    const spares = withRule(rule({ kind: 'load', strength: 'must', params: { maxSparesPerDay: 1 }, target: { groupIds: ['g4'] } }));
    expect(paths(spares)).toEqual(['/rules/0/params/maxSparesPerDay']);
  });

  it('checks params per kind', () => {
    const bad = [
      [{ kind: 'window', params: { mode: 'sometimes', windows: [{ startMin: 510, endMin: 600 }] } }, '/rules/0/params/mode'],
      [{ kind: 'window', params: { mode: 'only', windows: [] } }, '/rules/0/params/windows'],
      [{ kind: 'window', params: { mode: 'only', windows: [{ startMin: 600, endMin: 500 }] } }, '/rules/0/params/windows/0'],
      [{ kind: 'window', params: { mode: 'only', windows: [{ dayId: 'sun', startMin: 500, endMin: 600 }] } }, '/rules/0/params/windows/0/dayId'],
      [{ kind: 'spread', params: {} }, '/rules/0/params'],
      [{ kind: 'spread', params: { maxPerDay: 0 } }, '/rules/0/params/maxPerDay'],
      [{ kind: 'spread', params: { maxPerDay: 1, extra: true } }, '/rules/0/params/extra'],
      [{ kind: 'consecutive', target: { peopleIds: ['t1'] }, params: {} }, '/rules/0/params/maxInRow'],
      [{ kind: 'consecutive', target: { peopleIds: ['t1'] }, params: { maxInRow: 2, breakMinutes: 0 } }, '/rules/0/params/breakMinutes'],
      [{ kind: 'load', target: { peopleIds: ['t1'] }, params: { maxDaysPerWeek: 8 } }, '/rules/0/params/maxDaysPerWeek'],
      [{ kind: 'same_time', target: { groupIds: ['g4'] }, params: {} }, '/rules/0/target/activityIds'],
      [{ kind: 'order', target: { activityIds: ['math'] }, params: { beforeActivityIds: [] } }, '/rules/0/params/beforeActivityIds'],
      [{ kind: 'order', target: { activityIds: ['math'] }, params: { beforeActivityIds: ['math'] } }, '/rules/0/params/beforeActivityIds/0'],
      [{ kind: 'order', target: { activityIds: ['math'] }, params: { beforeActivityIds: ['art'] } }, '/rules/0/params/beforeActivityIds/0'],
      [{ kind: 'avoid_after', params: { breakId: 'nap' } }, '/rules/0/params/breakId'],
      [{ kind: 'swim' }, '/rules/0/kind'],
      [{ strength: 'maybe' }, '/rules/0/strength'],
      [{ weight: 0 }, '/rules/0/weight'],
    ];
    for (const [overrides, path] of bad) {
      expect(paths(withRule(rule(overrides)))).toEqual([path]);
    }
  });

  it('needs a source on every rule, and unique rule ids', () => {
    const r = rule();
    delete r.source;
    expect(paths(withRule(r))).toEqual(['/rules/0/source']);
    expect(paths(withRule(rule({ source: { assumed: '' } })))).toEqual(['/rules/0/source']);
    expect(withRule(rule({ source: { assumed: 'Most schools do this.' } })).ok).toBe(true);
    expect(withRule(rule({ source: { quote: 'From page 2', file: 'bells.pdf', page: 2 } })).ok).toBe(true);
    const setup = mapleSetup();
    setup.rules = [rule(), rule()];
    expect(paths(validateSetup(setup))).toEqual(['/rules/1/id']);
  });

  it('accepts every kind in its usual shape', () => {
    const setup = mapleSetup();
    setup.rules = [
      rule({ id: 'a', kind: 'window', params: { mode: 'never', windows: [{ dayId: 'mon', startMin: 510, endMin: 590 }] } }),
      rule({ id: 'b', kind: 'availability', strength: 'must', target: { peopleIds: ['t1'] }, params: { mode: 'never', windows: [{ dayId: 'tue', startMin: 510, endMin: 900 }] } }),
      rule({ id: 'c', kind: 'spread', params: { maxDaysWithRepeats: 0, notConsecutiveDays: true } }),
      rule({ id: 'd', kind: 'consecutive', target: { groupIds: ['g4'], placeIds: ['gym'] }, params: { maxInRow: 3, breakMinutes: 15 } }),
      rule({ id: 'e', kind: 'load', strength: 'must', target: { peopleIds: ['t1'] }, params: { maxSparesPerDay: 1, maxPerWeek: 10 } }),
      rule({ id: 'f', kind: 'same_time', params: {} }),
      rule({ id: 'g', kind: 'order', target: { activityIds: ['pe'] }, params: { beforeActivityIds: ['math'] } }),
      rule({ id: 'h', kind: 'avoid_after', target: { activityIds: ['math'], groupIds: ['g4'] }, params: { breakId: 'lunch' } }),
      rule({ id: 'i', kind: 'consecutive', target: {}, params: { maxInRow: 4 } }),
    ];
    expect(validateSetup(setup)).toEqual({ ok: true, errors: [] });
  });
});

describe('validateSetup: days, lists and activities', () => {
  it('rejects a school week with the same weekday twice', () => {
    const setup = mapleSetup();
    setup.days[1].iso = 1;
    expect(paths(validateSetup(setup))).toEqual(['/days/1/iso']);
  });

  it('lets other templates skip a day number, as when a day was deleted, but never repeat one', () => {
    expect(validateSetup(campSetup())).toEqual({ ok: true, errors: [] });
    const twice = leagueSetup();
    twice.days[1].iso = 6;
    expect(validateSetup(twice).errors).toEqual([{ path: '/days/1/iso', message: 'Sunday has the same day number as Saturday.' }]);
  });

  it('reads an older day with no number as its place in the list, and refuses a number that is not 1 to 7', () => {
    const older = leagueSetup();
    delete older.days[0].iso;
    expect(validateSetup(older).ok).toBe(true);
    const clash = campSetup();
    delete clash.days[2].iso; // third in the list, so day 3: free
    expect(validateSetup(clash).ok).toBe(true);
    clash.days[0].iso = 3;
    expect(paths(validateSetup(clash))).toEqual(['/days/2/iso']);
    for (const bad of [0, 8, 2.5, '2']) {
      const setup = campSetup();
      setup.days[1].iso = bad;
      expect(validateSetup(setup).errors).toEqual([{ path: '/days/1/iso', message: 'Day 2 needs a day number from 1 to 7.' }]);
    }
  });

  it('rejects overlapping ranges, bad times and breaks for unknown groups', () => {
    const overlap = mapleSetup();
    overlap.days[0].ranges = [{ startMin: 510, endMin: 700 }, { startMin: 690, endMin: 900 }];
    expect(paths(validateSetup(overlap))).toEqual(['/days/0/ranges/1']);

    const backwards = mapleSetup();
    backwards.days[0].breaks[0].endMin = 500;
    expect(paths(validateSetup(backwards))).toEqual(['/days/0/breaks/0']);

    const late = mapleSetup();
    late.days[0].ranges = [{ startMin: 510, endMin: 1500 }];
    expect(paths(validateSetup(late))).toEqual(['/days/0/ranges/0']);

    const scoped = mapleSetup();
    scoped.days[0].breaks[0].groupIds = ['g9'];
    expect(paths(validateSetup(scoped))).toEqual(['/days/0/breaks/0/groupIds/0']);
  });

  it('checks each activity', () => {
    const bad = [
      [{ groupIds: [] }, '/activities/0/groupIds'],
      [{ groupIds: ['g4', 'g4'] }, '/activities/0/groupIds/1'],
      [{ groupIds: ['g9'] }, '/activities/0/groupIds/0'],
      [{ peopleIds: ['t9'] }, '/activities/0/peopleIds/0'],
      [{ placeId: 'pool' }, '/activities/0/placeId'],
      [{ perWeek: 0 }, '/activities/0/perWeek'],
      [{ perWeek: 1.5 }, '/activities/0/perWeek'],
      [{ minutes: 3 }, '/activities/0/minutes'],
      [{ maxPerDay: 0 }, '/activities/0/maxPerDay'],
      [{ parallelGroup: '' }, '/activities/0/parallelGroup'],
      [{ name: '  ' }, '/activities/0/name'],
    ];
    for (const [overrides, path] of bad) {
      const setup = mapleSetup();
      Object.assign(setup.activities[0], overrides);
      expect(paths(validateSetup(setup))).toEqual([path]);
    }
  });

  it('needs split lessons to match in lessons a week and length', () => {
    const setup = mapleSetup();
    setup.activities = [
      { id: 'boys', name: 'Gym (boys)', groupIds: ['g4'], peopleIds: ['t1'], perWeek: 2, parallelGroup: 'gym-split' },
      { id: 'girls', name: 'Gym (girls)', groupIds: ['g4'], peopleIds: ['t2'], perWeek: 3, parallelGroup: 'gym-split' },
    ];
    expect(paths(validateSetup(setup))).toEqual(['/activities/1/parallelGroup']);
    setup.activities[1].perWeek = 2;
    expect(validateSetup(setup).ok).toBe(true);
    setup.activities[1].minutes = 80;
    expect(paths(validateSetup(setup))).toEqual(['/activities/1/parallelGroup']);
  });

  it('rejects duplicate ids and missing names in a list', () => {
    const setup = mapleSetup();
    setup.people.push({ id: 't1', name: 'Copy' }, { id: 't3', name: '' });
    expect(paths(validateSetup(setup))).toEqual(['/people/2/id', '/people/3/name']);
  });

  it('checks people limits', () => {
    const setup = mapleSetup();
    Object.assign(setup.people[0], { maxPerDay: 0, maxPerWeek: 2.5, maxDaysPerWeek: 9 });
    expect(paths(validateSetup(setup))).toEqual(['/people/0/maxPerDay', '/people/0/maxPerWeek', '/people/0/maxDaysPerWeek']);
  });

  it('checks the round robin', () => {
    const setup = leagueSetup();
    setup.pairings.groupIds = ['lions'];
    expect(paths(validateSetup(setup))).toEqual(['/pairings/groupIds']);
    const other = leagueSetup();
    other.pairings.placeIds = ['east-field'];
    expect(paths(validateSetup(other))).toEqual(['/pairings/placeIds/0']);
  });

  it('rejects fields outside the setup shape, and bad top-level values', () => {
    const setup = mapleSetup();
    setup.notes = 'hello';
    setup.groups[0].colour = 'red';
    expect(paths(validateSetup(setup))).toEqual(['/notes', '/groups/0/colour']);
    expect(paths(validateSetup({ ...mapleSetup(), version: 2 }))).toEqual(['/version']);
    expect(paths(validateSetup({ ...mapleSetup(), template: 'party' }))).toEqual(['/template']);
    expect(paths(validateSetup({ ...mapleSetup(), defaultMinutes: 0 }))).toEqual(['/defaultMinutes']);
    expect(paths(validateSetup({ ...mapleSetup(), groups: 'Grade 4' }))).toEqual(['/groups']);
  });

  it('refuses something that is not a setup at all', () => {
    for (const value of [null, 'text', 42, []]) {
      const result = validateSetup(value);
      expect(result.ok).toBe(false);
      expect(result.errors).toHaveLength(1);
    }
  });

  it('writes plain messages without em dashes', () => {
    const setup = mapleSetup();
    setup.activities[0].groupIds = ['g9'];
    setup.rules = [rule({ target: { activityIds: ['zzz'] } })];
    const result = validateSetup(setup);
    expect(result.errors.length).toBeGreaterThan(0);
    for (const m of messages(result)) {
      expect(m).not.toMatch(/\u2014/);
      expect(m).toMatch(/\.$/);
    }
  });
});

describe('validateRule: one rule, against the ids it may name', () => {
  const { validateRule } = require('../../../../services/timetable/setupSchema');
  const known = () => ({
    template: 'school',
    ids: {
      activities: new Set(['math', 'pe']),
      people: new Set(['t1']),
      groups: new Set(['g4']),
      places: new Set(['gym']),
    },
    dayIds: new Set(['mon']),
    breakIds: new Set(['lunch']),
  });

  it('says what validateSetup says about the same rule in a setup', () => {
    const cases = [
      rule(),
      rule({ kind: 'nope' }),
      rule({ target: { activityIds: ['zzz'] } }),
      rule({ kind: 'availability', target: { activityIds: ['math'] }, params: { mode: 'never', windows: [{ dayId: 'mon', startMin: 510, endMin: 600 }] } }),
      rule({ kind: 'window', params: { mode: 'only', windows: [{ dayId: 'sun', startMin: 510, endMin: 600 }] } }),
      rule({ kind: 'avoid_after', params: { breakId: 'nap' } }),
      rule({ kind: 'order', params: { beforeActivityIds: ['math'] } }),
    ];
    const setup = mapleSetup();
    for (const r of cases) {
      const inSetup = withRule(r).errors.filter((e) => e.path.startsWith('/rules/0'));
      const alone = validateRule(r, {
        template: setup.template,
        ids: {
          activities: new Set(setup.activities.map((a) => a.id)),
          people: new Set(setup.people.map((p) => p.id)),
          groups: new Set(setup.groups.map((g) => g.id)),
          places: new Set(setup.places.map((p) => p.id)),
        },
        dayIds: new Set(setup.days.map((d) => d.id)),
        breakIds: new Set(setup.days.flatMap((d) => d.breaks.map((b) => b.id))),
      });
      expect(alone).toEqual(inSetup);
    }
  });

  it('is empty for a good rule and names the problem for a bad one', () => {
    expect(validateRule(rule(), known())).toEqual([]);
    expect(validateRule(rule({ target: { peopleIds: ['t2'] } }), known())).toEqual([
      { path: '/rules/0/target/peopleIds/0', message: 'The rule "Math at most once a day" names a teacher that isn\'t in your list.' },
    ]);
  });
});
