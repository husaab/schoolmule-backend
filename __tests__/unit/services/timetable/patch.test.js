// Unit: applyPatch. The first cases are the web's src/lib/timetable/patch.test.ts, ported, so the
// web and the backend agree on every patch.

const { applyPatch, PatchError } = require('../../../../services/timetable/patch');
const { mapleSetup } = require('./setupFixtures');

describe('applyPatch (the web cases)', () => {
  it('replaces a value', () => {
    const out = applyPatch(mapleSetup(), [{ op: 'replace', path: '/defaultMinutes', value: 45 }]);
    expect(out.defaultMinutes).toBe(45);
  });

  it('adds to an object and appends to an array with "-"', () => {
    const out = applyPatch(mapleSetup(), [
      { op: 'add', path: '/people/-', value: { id: 't3', name: 'Another Teacher' } },
      { op: 'add', path: '/activities/0/maxPerDay', value: 1 },
    ]);
    expect(out.people.map((p) => p.id)).toEqual(['t1', 't2', 't3']);
    expect(out.activities[0].maxPerDay).toBe(1);
  });

  it('adds at an index, shifting the rest', () => {
    const out = applyPatch(mapleSetup(), [{ op: 'add', path: '/people/0', value: { id: 'x', name: 'X' } }]);
    expect(out.people.map((p) => p.id)).toEqual(['x', 't1', 't2']);
  });

  it('removes from arrays and objects', () => {
    const out = applyPatch(mapleSetup(), [
      { op: 'remove', path: '/people/1' },
      { op: 'remove', path: '/activities/1/placeId' },
    ]);
    expect(out.people.map((p) => p.id)).toEqual(['t1']);
    expect('placeId' in out.activities[1]).toBe(false);
  });

  it('never mutates its input, and does not share values with the patch', () => {
    const setup = mapleSetup();
    const before = JSON.stringify(setup);
    const value = { id: 't3', name: 'Another Teacher' };
    const out = applyPatch(setup, [{ op: 'add', path: '/people/-', value }]);
    expect(JSON.stringify(setup)).toBe(before);
    value.name = 'Changed';
    expect(out.people[2].name).toBe('Another Teacher');
  });

  it('applies steps in order', () => {
    const out = applyPatch(mapleSetup(), [
      { op: 'add', path: '/people/-', value: { id: 't3', name: 'Third' } },
      { op: 'replace', path: '/people/2/name', value: 'Renamed' },
    ]);
    expect(out.people[2].name).toBe('Renamed');
  });

  it('throws PatchError on a bad path', () => {
    const bad = [
      { op: 'replace', path: '/nope', value: 1 },
      { op: 'remove', path: '/people/9' },
      { op: 'replace', path: '/people/9/name', value: 'x' },
      { op: 'add', path: '/people/-1', value: {} },
      { op: 'add', path: 'people', value: {} },
      { op: 'add', path: '/activities/0/perWeek/x', value: 1 },
      { op: 'replace', path: '', value: {} },
      { op: 'add', path: '/people/-' },
    ];
    for (const step of bad) {
      expect(() => applyPatch(mapleSetup(), [{ ...step }])).toThrow(PatchError);
    }
  });

  it('reads ~1 and ~0 in keys', () => {
    const out = applyPatch(mapleSetup(), [{ op: 'add', path: '/activities/0/a~1b~0c', value: 1 }]);
    expect(out.activities[0]['a/b~c']).toBe(1);
  });
});

describe('applyPatch (backend cases)', () => {
  it('handles add, replace and remove together without touching the input', () => {
    const setup = mapleSetup();
    const before = JSON.parse(JSON.stringify(setup));
    const out = applyPatch(setup, [
      { op: 'add', path: '/groups/-', value: { id: 'g6', name: 'Grade 6' } },
      { op: 'replace', path: '/activities/0/perWeek', value: 3 },
      { op: 'remove', path: '/places/0' },
    ]);
    expect(out.groups.map((g) => g.id)).toEqual(['g4', 'g5', 'g6']);
    expect(out.activities[0].perWeek).toBe(3);
    expect(out.places).toEqual([]);
    expect(setup).toEqual(before);
  });

  it('throws PatchError on /people/99/name', () => {
    expect(() => applyPatch(mapleSetup(), [{ op: 'replace', path: '/people/99/name', value: 'Nobody' }])).toThrow(PatchError);
  });

  it('replace on a missing key throws, add on a missing key is allowed', () => {
    expect(() => applyPatch(mapleSetup(), [{ op: 'replace', path: '/pairings', value: null }])).toThrow(PatchError);
    const out = applyPatch(mapleSetup(), [{ op: 'add', path: '/activities/0/minutes', value: 80 }]);
    expect(out.activities[0].minutes).toBe(80);
  });

  it('treats indexes strictly: no leading zeros, no signs, no spaces', () => {
    for (const path of ['/people/01', '/people/+1', '/people/ 1', '/people/1.0', '/people/1e0']) {
      expect(() => applyPatch(mapleSetup(), [{ op: 'replace', path, value: {} }])).toThrow(PatchError);
    }
    const out = applyPatch(mapleSetup(), [{ op: 'replace', path: '/people/1', value: { id: 'z', name: 'Z' } }]);
    expect(out.people[1].id).toBe('z');
  });

  it('can add at the end by index but not past it', () => {
    const out = applyPatch(mapleSetup(), [{ op: 'add', path: '/people/2', value: { id: 't3', name: 'Third' } }]);
    expect(out.people.map((p) => p.id)).toEqual(['t1', 't2', 't3']);
    expect(() => applyPatch(mapleSetup(), [{ op: 'add', path: '/people/3', value: {} }])).toThrow(PatchError);
    expect(() => applyPatch(mapleSetup(), [{ op: 'replace', path: '/people/2', value: {} }])).toThrow(PatchError);
  });

  it('throws on an unknown op or a missing value, and changes nothing when a later step fails', () => {
    const setup = mapleSetup();
    const before = JSON.stringify(setup);
    expect(() => applyPatch(setup, [{ op: 'move', path: '/people/0', value: 1 }])).toThrow(PatchError);
    expect(() => applyPatch(setup, [{ op: 'replace', path: '/defaultMinutes' }])).toThrow(PatchError);
    expect(() =>
      applyPatch(setup, [
        { op: 'replace', path: '/defaultMinutes', value: 50 },
        { op: 'remove', path: '/nothing-here' },
      ])
    ).toThrow(PatchError);
    expect(JSON.stringify(setup)).toBe(before);
  });

  it('refuses paths into the object prototype, so a patch can never pollute it', () => {
    for (const path of ['/__proto__/polluted', '/people/0/__proto__/polluted', '/constructor/prototype/polluted', '/activities/0/__proto__']) {
      expect(() => applyPatch(mapleSetup(), [{ op: 'add', path, value: true }])).toThrow(PatchError);
    }
    expect({}.polluted).toBeUndefined();
    expect(Object.prototype.polluted).toBeUndefined();
  });

  it('PatchError is an Error with its own name', () => {
    try {
      applyPatch(mapleSetup(), [{ op: 'remove', path: '/people/9' }]);
      throw new Error('expected a PatchError');
    } catch (err) {
      expect(err).toBeInstanceOf(Error);
      expect(err).toBeInstanceOf(PatchError);
      expect(err.name).toBe('PatchError');
      expect(err.message).toBe('Nothing at "/people/9"');
    }
  });
});
