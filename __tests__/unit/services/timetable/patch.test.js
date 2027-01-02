// Unit: applyPatch. The first cases are the web's src/lib/timetable/patch.test.ts, ported, so the
// web and the backend agree on every patch.

const { applyPatch, PatchError, rebasePatch } = require('../../../../services/timetable/patch');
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

describe('rebasePatch', () => {
  const base = () => ({
    people: [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }, { id: 'c', name: 'C' }],
    activities: [{ id: 'x', peopleIds: ['a', 'b'], perWeek: 2 }],
  });

  it('leaves a patch alone when nothing has changed', () => {
    const patch = [{ op: 'replace', path: '/people/1/name', value: 'Bee' }, { op: 'remove', path: '/people/2' }];
    expect(rebasePatch(patch, base(), base())).toEqual(patch);
  });

  it('moves an index to where the same item now is, by its id', () => {
    const current = applyPatch(base(), [{ op: 'remove', path: '/people/0' }]);
    const out = rebasePatch([{ op: 'remove', path: '/people/2' }], base(), current);
    expect(out).toEqual([{ op: 'remove', path: '/people/1' }]);
    expect(applyPatch(current, out).people.map((p) => p.id)).toEqual(['b']);
  });

  it('moves an index into a list of ids by value', () => {
    const current = applyPatch(base(), [{ op: 'remove', path: '/activities/0/peopleIds/0' }, { op: 'add', path: '/activities/0/peopleIds/-', value: 'c' }]);
    const out = rebasePatch([{ op: 'remove', path: '/activities/0/peopleIds/1' }], base(), current);
    expect(out).toEqual([{ op: 'remove', path: '/activities/0/peopleIds/0' }]);
    expect(applyPatch(current, out).activities[0].peopleIds).toEqual(['c']);
  });

  it('keeps "-" as it is', () => {
    const current = applyPatch(base(), [{ op: 'add', path: '/people/-', value: { id: 'd', name: 'D' } }]);
    const patch = [{ op: 'add', path: '/activities/0/peopleIds/-', value: 'c' }];
    expect(rebasePatch(patch, base(), current)).toEqual(patch);
  });

  it('gives null when an item the patch names is gone', () => {
    const current = applyPatch(base(), [{ op: 'remove', path: '/people/1' }]);
    expect(rebasePatch([{ op: 'replace', path: '/people/1/name', value: 'Bee' }], base(), current)).toBeNull();
    const noX = applyPatch(base(), [{ op: 'remove', path: '/activities/0' }]);
    expect(rebasePatch([{ op: 'replace', path: '/activities/0/perWeek', value: 3 }], base(), noX)).toBeNull();
  });

  it('follows the earlier steps of the same patch', () => {
    // Highest index first: after removing c, b is still at 1.
    const patch = [{ op: 'remove', path: '/people/2' }, { op: 'remove', path: '/people/1' }];
    const current = applyPatch(base(), [{ op: 'add', path: '/people/0', value: { id: 'z', name: 'Z' } }]);
    const out = rebasePatch(patch, base(), current);
    expect(out).toEqual([{ op: 'remove', path: '/people/3' }, { op: 'remove', path: '/people/2' }]);
    expect(applyPatch(current, out).people.map((p) => p.id)).toEqual(['z', 'a']);
  });

  it('inserts before the same item, or at the end', () => {
    const current = applyPatch(base(), [{ op: 'remove', path: '/people/0' }]);
    expect(rebasePatch([{ op: 'add', path: '/people/1', value: { id: 'q', name: 'Q' } }], base(), current))
      .toEqual([{ op: 'add', path: '/people/0', value: { id: 'q', name: 'Q' } }]);
    expect(rebasePatch([{ op: 'add', path: '/people/3', value: { id: 'q', name: 'Q' } }], base(), current))
      .toEqual([{ op: 'add', path: '/people/2', value: { id: 'q', name: 'Q' } }]);
  });

  it('gives null for an index past the end of its base, and throws for a path that is not one', () => {
    expect(rebasePatch([{ op: 'remove', path: '/people/9' }], base(), base())).toBeNull();
    expect(() => rebasePatch([{ op: 'remove', path: 'people' }], base(), base())).toThrow(PatchError);
  });

  it('gives null when a key on the way is gone, unless the step adds it', () => {
    const current = applyPatch(base(), [{ op: 'remove', path: '/activities/0/perWeek' }]);
    expect(rebasePatch([{ op: 'replace', path: '/activities/0/perWeek', value: 3 }], base(), current)).toBeNull();
    expect(rebasePatch([{ op: 'add', path: '/activities/0/perWeek', value: 3 }], base(), current))
      .toEqual([{ op: 'add', path: '/activities/0/perWeek', value: 3 }]);
  });

  it('never changes its inputs', () => {
    const b = base();
    const c = applyPatch(base(), [{ op: 'remove', path: '/people/0' }]);
    const patch = [{ op: 'remove', path: '/people/2' }];
    rebasePatch(patch, b, c);
    expect(b).toEqual(base());
    expect(patch).toEqual([{ op: 'remove', path: '/people/2' }]);
  });
});

// The same vectors run against the web's rebasePatch (src/lib/timetable/patch.ts).
describe('rebasePatch (the shared vectors)', () => {
  const P = (...ids) => ({ people: ids.map((id) => ({ id, name: id.toUpperCase() })) });

  it('1. an index moves to where its item now is', () => {
    expect(rebasePatch([{ op: 'replace', path: '/people/2/name', value: 'Cee' }], P('a', 'b', 'c'), P('b', 'c')))
      .toEqual([{ op: 'replace', path: '/people/1/name', value: 'Cee' }]);
  });

  it('2. an add at the end stays at the end', () => {
    expect(rebasePatch([{ op: 'add', path: '/people/2', value: { id: 'y', name: 'Y' } }], P('a', 'b'), P('a', 'b', 'x')))
      .toEqual([{ op: 'add', path: '/people/3', value: { id: 'y', name: 'Y' } }]);
  });

  it('3. a step on an item that is gone gives null', () => {
    expect(rebasePatch([{ op: 'remove', path: '/people/0' }], P('a', 'b'), P('b'))).toBeNull();
  });

  it('4. each step follows the steps before it', () => {
    const patch = [{ op: 'remove', path: '/people/0' }, { op: 'replace', path: '/people/0/name', value: 'Bee' }];
    expect(rebasePatch(patch, P('a', 'b'), P('x', 'a', 'b')))
      .toEqual([{ op: 'remove', path: '/people/1' }, { op: 'replace', path: '/people/1/name', value: 'Bee' }]);
  });

  it('5. items without an id are matched by value', () => {
    expect(rebasePatch([{ op: 'remove', path: '/x/0' }], { x: ['a', 'b'] }, { x: ['b', 'a'] }))
      .toEqual([{ op: 'remove', path: '/x/1' }]);
  });

  it('6. a path into the prototype still throws PatchError', () => {
    expect(() => rebasePatch([{ op: 'add', path: '/__proto__/polluted', value: true }], P('a'), P('a'))).toThrow(PatchError);
    expect(() => rebasePatch([{ op: 'replace', path: '/people/0/__proto__', value: {} }], P('a'), P('a'))).toThrow(PatchError);
    expect(Object.prototype.polluted).toBeUndefined();
  });
});

// The web's rebasePatch is the reference (schoolmule src/lib/timetable/patch.ts). These are the edge
// cases both were checked against, with the web's answers: keep the two in step.
describe("rebasePatch (the web's edge cases)", () => {
  const P = (...ids) => ({ people: ids.map((id) => ({ id, name: id.toUpperCase() })), x: ['a', 'b'], o: { k: 1 }, n: 5 });
  const NULL = null;
  it.each([
    ['remove "-" (fails to apply)', [{ op: 'remove', path: '/people/-' }], P('a', 'b'), P('a', 'b'), NULL],
    ['non-index key under array, last', [{ op: 'remove', path: '/people/abc' }], P('a', 'b'), P('a', 'b'), NULL],
    ['non-index "01" under array', [{ op: 'replace', path: '/people/01/name', value: 'q' }], P('a', 'b'), P('a', 'b'), NULL],
    ['unknown op', [{ op: 'move', path: '/people/0' }], P('a', 'b'), P('a', 'b'), NULL],
    ['replace with no value', [{ op: 'replace', path: '/people/0/name' }], P('a', 'b'), P('a', 'b'), NULL],
    ['add into a scalar (last)', [{ op: 'add', path: '/n/k', value: 1 }], P('a'), P('a'), NULL],
    ['add under "-" mid-path', [{ op: 'add', path: '/people/-/name', value: 1 }], P('a'), P('a'), NULL],
    ['add under end-index mid-path', [{ op: 'add', path: '/people/1/name', value: 1 }], P('a'), P('a'), NULL],
    ['inherited key in c (toString)', [{ op: 'replace', path: '/o/toString', value: 1 }], P('a'), P('a'), NULL],
    ['"-" where c is no longer an array', [{ op: 'add', path: '/x/-', value: 'z' }], P('a'), { ...P('a'), x: { y: 1 } }, NULL],
    ['object in b, array in c', [{ op: 'replace', path: '/o/0', value: 9 }], P('a'), { ...P('a'), o: [1] }, NULL],
    ['spec vector 5', [{ op: 'remove', path: '/x/0' }], { x: ['a', 'b'] }, { x: ['b', 'a'] }, [{ op: 'remove', path: '/x/1' }]],
  ])('%s', (_name, patch, b, c, expected) => {
    expect(rebasePatch(patch, b, c)).toEqual(expected);
  });

  it('null then forbidden (parse order): every path is checked before anything is rebased', () => {
    const patch = [{ op: 'remove', path: '/people/0' }, { op: 'add', path: '/__proto__/p', value: 1 }];
    expect(() => rebasePatch(patch, P('a', 'b'), P('b'))).toThrow(new PatchError('Bad path "/__proto__/p"'));
  });

  it('empty path', () => {
    expect(() => rebasePatch([{ op: 'replace', path: '', value: 1 }], P('a'), P('a'))).toThrow(new PatchError('Cannot change the whole setup'));
  });
});
