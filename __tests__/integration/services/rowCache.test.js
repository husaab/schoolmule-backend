// readRows against a real Postgres: the fingerprint SQL runs, changes are
// seen, and a transaction sees its own writes and never leaves a rolled-back
// copy in use.
const pool = require('../../../config/database');
const { readRows, isFingerprint, _cache } = require('../../../services/rowCache');

const SQL = 'SELECT id, label, tags, at FROM row_cache_probe WHERE grp = $1 ORDER BY id';

function counting(client) {
  const texts = [];
  return {
    texts,
    query: (text, params) => {
      texts.push(isFingerprint(text) ? 'hash' : 'rows');
      return client.query(text, params);
    },
  };
}

beforeAll(async () => {
  await pool.query(`CREATE TABLE IF NOT EXISTS row_cache_probe (
    id int PRIMARY KEY, grp text NOT NULL, label text, tags text[], at timestamptz)`);
});

beforeEach(async () => {
  _cache.clear();
  await pool.query('TRUNCATE row_cache_probe');
  await pool.query(`INSERT INTO row_cache_probe VALUES
    (1, 'a', 'one', '{x,y}', '2026-11-30T15:00:00Z'),
    (2, 'a', NULL, '{}', NULL),
    (3, 'b', 'three', NULL, NULL)`);
});

afterAll(async () => {
  await pool.query('DROP TABLE IF EXISTS row_cache_probe');
});

it('returns what a plain query returns, then only the hash while nothing changed', async () => {
  const plain = (await pool.query(SQL, ['a'])).rows;
  const first = counting(pool);
  expect((await readRows(first, SQL, ['a'])).rows).toEqual(plain);
  expect(first.texts).toEqual(['rows']);

  const second = counting(pool);
  expect((await readRows(second, SQL, ['a'])).rows).toEqual(plain);
  expect(second.texts).toEqual(['hash']);
});

it('reads again after any change to the rows', async () => {
  await readRows(pool, SQL, ['a']);
  for (const change of [
    "UPDATE row_cache_probe SET label = 'uno' WHERE id = 1",
    "UPDATE row_cache_probe SET tags = '{y,x}' WHERE id = 1",
    "UPDATE row_cache_probe SET label = 'two' WHERE id = 2",
    "INSERT INTO row_cache_probe VALUES (4, 'a', NULL, NULL, NULL)",
    'DELETE FROM row_cache_probe WHERE id = 4',
  ]) {
    await pool.query(change);
    const c = counting(pool);
    const { rows } = await readRows(c, SQL, ['a']);
    expect(c.texts).toEqual(['hash', 'rows']);
    expect(rows).toEqual((await pool.query(SQL, ['a'])).rows);
  }
});

it('keeps an empty result, and reads again once it has rows', async () => {
  expect((await readRows(pool, SQL, ['none'])).rows).toEqual([]);
  const c = counting(pool);
  expect((await readRows(c, SQL, ['none'])).rows).toEqual([]);
  expect(c.texts).toEqual(['hash']);
  await pool.query("INSERT INTO row_cache_probe VALUES (5, 'none', 'five', NULL, NULL)");
  expect((await readRows(pool, SQL, ['none'])).rows.map((r) => r.id)).toEqual([5]);
});

it('ignores changes to rows outside the query', async () => {
  await readRows(pool, SQL, ['a']);
  await pool.query("UPDATE row_cache_probe SET label = 'drei' WHERE id = 3");
  const c = counting(pool);
  await readRows(c, SQL, ['a']);
  expect(c.texts).toEqual(['hash']);
});

it('sees a transaction\'s own writes, and a rollback is read again afterwards', async () => {
  await readRows(pool, SQL, ['a']);
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query("UPDATE row_cache_probe SET label = 'inside' WHERE id = 1");
    const inside = await readRows(client, SQL, ['a']);
    expect(inside.rows[0].label).toBe('inside');
    await client.query('ROLLBACK');
  } finally {
    client.release();
  }
  const c = counting(pool);
  const { rows } = await readRows(c, SQL, ['a']);
  expect(c.texts).toEqual(['hash', 'rows']);
  expect(rows[0].label).toBe('one');
});
