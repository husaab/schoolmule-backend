// services/rowCache.js
//
// A big read that rarely changes, without Postgres sending it again each time.
// Postgres hashes the result and sends back one short row. When that matches
// the copy this process kept, the copy is used; otherwise the rows are read
// and kept with that hash.
//
// The hash is always read before the rows. A change that lands between the
// two leaves the kept copy newer than its hash, so the next hash differs and
// the rows are read again. A kept copy is therefore only used when it is
// exactly what Postgres holds at that moment: inside a transaction (the hash
// sees the transaction's own writes), across server instances, and after
// writes made anywhere else. Nothing needs invalidating.
//
// What it saves is egress (every byte Postgres sends is billed), not database
// time: the hash still reads every row.

const crypto = require('crypto');

const MAX_ENTRIES = 64;
const cache = new Map(); // key -> { hash, rows }, least recently used first

// Order-free, so the same rows in another order still match. Count, sum and
// xor of two different row hashes make a false match practically impossible.
const fingerprintSql = (text) => `/* rowCache:fingerprint */
  SELECT count(*)::text
         || ':' || COALESCE(sum(hashtextextended(t::text, 0)), 0)::text
         || ':' || COALESCE(bit_xor(hashtextextended(t::text, 1)), 0)::text AS hash
  FROM (${text}) t`;

const keyOf = (text, params) =>
  crypto.createHash('sha1').update(text).update('\0').update(JSON.stringify(params)).digest('base64');

function keep(key, entry) {
  cache.delete(key);
  cache.set(key, entry);
  if (cache.size > MAX_ENTRIES) cache.delete(cache.keys().next().value);
}

/**
 * client.query(text, params) for a SELECT, answered from this process's copy
 * when Postgres says the rows are unchanged. `client` is the pool or a
 * transaction's client. Resolves to { rows }; the rows are the caller's own
 * to change.
 */
async function readRows(client, text, params = []) {
  const key = keyOf(text, params);
  const { rows: [{ hash }] } = await client.query(fingerprintSql(text), params);
  const kept = cache.get(key);
  if (kept && kept.hash === hash) {
    keep(key, kept);
    return { rows: structuredClone(kept.rows) };
  }
  const { rows } = await client.query(text, params);
  keep(key, { hash, rows: structuredClone(rows) });
  return { rows };
}

module.exports = { readRows, fingerprintSql, MAX_ENTRIES, _cache: cache };
