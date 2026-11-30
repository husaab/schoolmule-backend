// services/rowCache.js
//
// Reads a big, rarely changing result without Postgres sending all of it each
// time. With a copy kept, Postgres first sends a one-row hash of the result;
// the copy is used when the hash matches. Otherwise the rows are read, with
// their hash in the same statement, so a kept copy always matches its hash.
// That keeps it exact inside a transaction, across servers and after writes
// made anywhere else, with nothing to invalidate.
//
// What it saves is egress (every byte Postgres sends is billed), not database
// time: the hash still reads every row.

const crypto = require('crypto');

const MAX_ENTRIES = 64;
const cache = new Map(); // key -> { hash, rows }, least recently used first

const FINGERPRINT_TAG = '/* rowCache:fingerprint */';
const HASH_COL = '__row_cache_hash';

// Order-free: count, sum and xor of each row's hash under two seeds.
const hashOf = (row) => `count(*)::text
  || ':' || COALESCE(sum(hashtextextended(${row}::text, 0)), 0)::text
  || ':' || COALESCE(bit_xor(hashtextextended(${row}::text, 1)), 0)::text`;

// What hashOf gives for no rows.
const EMPTY_HASH = '0:0:0';

const fingerprintSql = (text) => `${FINGERPRINT_TAG}
  SELECT ${hashOf('t')} AS hash FROM (${text}) t`;

// The rows, in their own order, with the hash of all of them on the first.
const rowsWithHashSql = (text) => `/* rowCache:rows */
  WITH r AS MATERIALIZED (${text})
  SELECT CASE WHEN row_number() OVER () = 1 THEN (SELECT ${hashOf('x')} FROM r x) END AS ${HASH_COL}, r.*
  FROM r`;

const isFingerprint = (text) => text.startsWith(FINGERPRINT_TAG);

const keyOf = (text, params) =>
  crypto.createHash('sha1').update(text).update('\0').update(JSON.stringify(params)).digest('base64');

function remember(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

/**
 * client.query(text, params) for a SELECT, answered from this process's copy
 * when Postgres says the rows are unchanged. `client` is the pool or a
 * transaction's client. Resolves to { rows }. Callers change their rows (e.g.
 * orderBookings), so the copy kept and every copy handed out are separate.
 */
async function readRows(client, text, params = []) {
  const key = keyOf(text, params);
  const kept = cache.get(key);
  if (kept) {
    const { rows: [{ hash }] } = await client.query(fingerprintSql(text), params);
    if (hash === kept.hash) {
      remember(key, kept);
      return { rows: structuredClone(kept.rows) };
    }
  }
  const { rows } = await client.query(rowsWithHashSql(text), params);
  // A missing hash (never expected) keeps null, which no fingerprint matches: read again next time.
  const hash = rows.length ? rows[0][HASH_COL] ?? null : EMPTY_HASH;
  for (const row of rows) delete row[HASH_COL];
  remember(key, { hash, rows: structuredClone(rows) });
  return { rows };
}

module.exports = { readRows, isFingerprint, HASH_COL, MAX_ENTRIES, _cache: cache };
