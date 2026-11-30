const { readRows, MAX_ENTRIES, _cache } = require('../../../services/rowCache');

const SQL = 'SELECT id, names FROM things WHERE school = $1';

// A client whose table can change between calls. Fingerprint queries answer
// with `hash`, everything else with `rows`.
function fakeClient(state) {
  return {
    query: jest.fn(async (text) => (text.includes('rowCache:fingerprint')
      ? { rows: [{ hash: state.hash }] }
      : { rows: state.rows })),
  };
}

const sent = (client) => client.query.mock.calls.map(([text]) => (text.includes('rowCache:fingerprint') ? 'hash' : 'rows'));

beforeEach(() => _cache.clear());

describe('readRows', () => {
  it('reads the hash first, then the rows, the first time', async () => {
    const client = fakeClient({ hash: 'h1', rows: [{ id: 1, names: ['a'] }] });
    const { rows } = await readRows(client, SQL, ['S']);
    expect(rows).toEqual([{ id: 1, names: ['a'] }]);
    expect(sent(client)).toEqual(['hash', 'rows']);
    expect(client.query.mock.calls[0][1]).toEqual(['S']);
  });

  it('sends only the hash when the rows have not changed', async () => {
    const state = { hash: 'h1', rows: [{ id: 1, names: ['a'] }] };
    await readRows(fakeClient(state), SQL, ['S']);
    const client = fakeClient(state);
    const { rows } = await readRows(client, SQL, ['S']);
    expect(rows).toEqual([{ id: 1, names: ['a'] }]);
    expect(sent(client)).toEqual(['hash']);
  });

  it('reads the rows again when the hash changed', async () => {
    const state = { hash: 'h1', rows: [{ id: 1, names: ['a'] }] };
    await readRows(fakeClient(state), SQL, ['S']);
    state.hash = 'h2';
    state.rows = [{ id: 2, names: ['b'] }];
    const client = fakeClient(state);
    const { rows } = await readRows(client, SQL, ['S']);
    expect(rows).toEqual([{ id: 2, names: ['b'] }]);
    expect(sent(client)).toEqual(['hash', 'rows']);
  });

  it('keeps one copy per query and parameters', async () => {
    const state = { hash: 'h1', rows: [{ id: 1 }] };
    await readRows(fakeClient(state), SQL, ['S']);
    const other = fakeClient({ hash: 'h1', rows: [{ id: 9 }] });
    const { rows } = await readRows(other, SQL, ['T']);
    expect(rows).toEqual([{ id: 9 }]);
    expect(sent(other)).toEqual(['hash', 'rows']);
    const again = fakeClient({ hash: 'h1', rows: [] });
    expect((await readRows(again, 'SELECT 1', ['S'])).rows).toEqual([]);
    expect(sent(again)).toEqual(['hash', 'rows']);
  });

  it('hands out copies, so a caller changing its rows changes nothing kept', async () => {
    const state = { hash: 'h1', rows: [{ id: 1, names: ['b', 'a'], at: new Date('2026-11-30T15:00:00Z') }] };
    const first = await readRows(fakeClient(state), SQL, ['S']);
    first.rows[0].names.sort();
    first.rows.push({ id: 2 });
    const second = await readRows(fakeClient(state), SQL, ['S']);
    second.rows[0].names = [];
    const third = await readRows(fakeClient(state), SQL, ['S']);
    expect(third.rows).toEqual([{ id: 1, names: ['b', 'a'], at: new Date('2026-11-30T15:00:00Z') }]);
    // A Date still (structuredClone builds it in Node's realm, not jest's).
    expect(Object.prototype.toString.call(third.rows[0].at)).toBe('[object Date]');
    expect(third.rows[0].at.getTime()).toBe(Date.parse('2026-11-30T15:00:00Z'));
  });

  it('forgets the least recently used copy past MAX_ENTRIES', async () => {
    const state = { hash: 'h1', rows: [{ id: 1 }] };
    for (let i = 0; i <= MAX_ENTRIES; i += 1) {
      // Touch the first one again halfway, so it is not the oldest.
      if (i === MAX_ENTRIES / 2) await readRows(fakeClient(state), SQL, [0]);
      await readRows(fakeClient(state), SQL, [i]);
    }
    expect(_cache.size).toBe(MAX_ENTRIES);
    const touched = fakeClient(state);
    await readRows(touched, SQL, [0]);
    expect(sent(touched)).toEqual(['hash']);
    const evicted = fakeClient(state);
    await readRows(evicted, SQL, [1]);
    expect(sent(evicted)).toEqual(['hash', 'rows']);
  });

  it('caches nothing when the read fails', async () => {
    const client = {
      query: jest.fn(async (text) => {
        if (text.includes('rowCache:fingerprint')) return { rows: [{ hash: 'h1' }] };
        throw new Error('connection reset');
      }),
    };
    await expect(readRows(client, SQL, ['S'])).rejects.toThrow('connection reset');
    expect(_cache.size).toBe(0);
  });
});
