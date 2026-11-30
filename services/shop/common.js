// services/shop/common.js
//
// Small pieces every part of the shop uses: its error, a transaction, the
// office's text cleaned up, ids, the school's calendar day and the one way
// a list is put in a new order.

const db = require('../../config/database');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (value) => typeof value === 'string' && UUID_RE.test(value);

/** A refusal the person can read: { status: 'failed', code?, message, data? } with `status`. */
class ShopError extends Error {
  constructor(status, message, code = null, data = undefined) {
    super(message);
    this.name = 'ShopError';
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

/** Runs `work(tx)` in one transaction. */
async function inTransaction(work) {
  const tx = await db.connect();
  try {
    await tx.query('BEGIN');
    const result = await work(tx);
    await tx.query('COMMIT');
    return result;
  } catch (error) {
    await tx.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    tx.release();
  }
}

/** The text as typed, without HTML and outer spaces; '' when there is nothing. */
const plain = (value) => (value == null ? '' : String(value).replace(/<[^>]*>/g, '').trim());

/**
 * Optional text up to `max` characters: empty is null, longer is refused
 * with `tooLong` (a sentence the office reads).
 */
function optionalText(value, max, tooLong) {
  const text = plain(value);
  if (text.length > max) throw new ShopError(400, tooLong);
  return text || null;
}

/** Required text of 1 to `max` characters. */
function requiredText(value, max, { empty, tooLong }) {
  const text = plain(value);
  if (!text) throw new ShopError(400, empty);
  if (text.length > max) throw new ShopError(400, tooLong);
  return text;
}

const has = (body, key) => Object.prototype.hasOwnProperty.call(body, key) && body[key] !== undefined;

/** 'YYYY-MM-DD' in America/Toronto, the school's day (as paymentsWorker.torontoDate). */
const torontoDate = (now = new Date()) => now.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

/**
 * A new order for a list. `current` is every id in today's order; `requested`
 * is the ids the office moved, in their new order (all of them, or only one
 * tab's). The requested ids swap into the places they held between them, so
 * nothing outside the request moves. Null when `requested` isn't a list of
 * distinct ids from `current`.
 */
function reorder(current, requested) {
  if (!Array.isArray(requested) || requested.length === 0) return null;
  const known = new Set(current);
  const wanted = new Set(requested);
  if (wanted.size !== requested.length || requested.some((id) => !known.has(id))) return null;
  const queue = [...requested];
  return current.map((id) => (wanted.has(id) ? queue.shift() : id));
}

module.exports = {
  ShopError,
  inTransaction,
  plain,
  optionalText,
  requiredText,
  has,
  isUuid,
  torontoDate,
  reorder,
};
