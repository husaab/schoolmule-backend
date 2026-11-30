const { readRows, isFingerprint, HASH_COL, MAX_ENTRIES, _cache } = require('../../../services/rowCache');

const SQL = 'SELECT id, names FROM things WHERE school = $1';

// A client whose table can change between calls. The fingerprint answers with
// `fingerprint` (default: `hash`); the rows come back with `hash` on the first,
// as the real rows-and-hash statement sends them.
function fakeClient(state) {
  return {
    query: jest.fn(async (text) => (isFingerprint(text)
      ? { rows: [{ hash: state.fingerprint ?? state.hash }] }
      : { rows: state.rows.map((r, i) => (i === 0 ? { ...r, [HASH_COL]: state.hash } : { ...r, [HASH_COL]: null })) })),
  };
}

const sent = (client) => client.query.mock.calls.map(([text]) => (isFingerprint(text) ? 'hash' : 'rows'));

beforeEach(() => _cache.clear());

describe('readRows', () => {
  it('reads the rows (no hash first) when nothing is kept, without the hash column', async () => {
    const client = fakeClient({ hash: 'h1', rows: [{ id: 1, names: ['a'] }, { id: 2, names: [] }] });
    const { rows } = await readRows(client, SQL, ['S']);
    expect(rows).toEqual([{ id: 1, names: ['a'] }, { id: 2, names: [] }]);
    expect(sent(client)).toEqual(['rows']);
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

  it('keeps rows under their own hash, never the one the check saw (A, then B, then A again)', async () => {
    // The check sees A, but by the read the rows are B; then the table goes back to A.
    await readRows(fakeClient({ hash: 'A', rows: [{ id: 1 }] }), SQL, ['S']);
    await readRows(fakeClient({ fingerprint: 'X', hash: 'B', rows: [{ id: 2 }] }), SQL, ['S']);
    const client = fakeClient({ hash: 'A', rows: [{ id: 1 }] });
    const { rows } = await readRows(client, SQL, ['S']);
    expect(rows).toEqual([{ id: 1 }]);
    expect(sent(client)).toEqual(['hash', 'rows']);
  });

  it('keeps one copy per set of parameters', async () => {
    await readRows(fakeClient({ hash: 'h1', rows: [{ id: 1 }] }), SQL, ['S']);
    const other = fakeClient({ hash: 'h1', rows: [{ id: 9 }] });
    expect((await readRows(other, SQL, ['T'])).rows).toEqual([{ id: 9 }]);
    expect(sent(other)).toEqual(['rows']);
  });

  it('keeps one copy per query', async () => {
    await readRows(fakeClient({ hash: 'h1', rows: [{ id: 1 }] }), SQL, ['S']);
    const other = fakeClient({ hash: 'h1', rows: [{ id: 9 }] });
    expect((await readRows(other, 'SELECT 9 AS id', ['S'])).rows).toEqual([{ id: 9 }]);
    expect(sent(other)).toEqual(['rows']);
  });

  it('keeps an empty result too', async () => {
    await readRows(fakeClient({ hash: 'unused', rows: [] }), SQL, ['S']);
    const client = fakeClient({ hash: '0:0:0', rows: [] });
    expect((await readRows(client, SQL, ['S'])).rows).toEqual([]);
    expect(sent(client)).toEqual(['hash']);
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
      // Use the first one again halfway, so it is not the oldest.
      if (i === MAX_ENTRIES / 2) await readRows(fakeClient(state), SQL, [0]);
      await readRows(fakeClient(state), SQL, [i]);
    }
    expect(_cache.size).toBe(MAX_ENTRIES);
    const used = fakeClient(state);
    await readRows(used, SQL, [0]);
    expect(sent(used)).toEqual(['hash']);
    const forgotten = fakeClient(state);
    await readRows(forgotten, SQL, [1]);
    expect(sent(forgotten)).toEqual(['rows']);
  });

  it('keeps nothing when the read fails', async () => {
    const client = { query: jest.fn(async () => { throw new Error('connection reset'); }) };
    await expect(readRows(client, SQL, ['S'])).rejects.toThrow('connection reset');
    expect(_cache.size).toBe(0);
  });
});
