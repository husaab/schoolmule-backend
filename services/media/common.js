// services/media/common.js: what the Media Library's modules share.

const db = require('../../config/database');
const { zoneOf } = require('../bells/time');

class MediaError extends Error {
  constructor(status, code, message, data) {
    super(message);
    Object.assign(this, { status, code, data });
  }
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);

const notFound = (what = 'file') => new MediaError(404, 'NOT_FOUND', `That ${what} isn’t in the library any more.`);
const notYours = (message) => new MediaError(403, 'NOT_YOURS', message);

/** A list of ids from a request body: each once, at most `max`. */
function readIds(raw, max) {
  if (raw === undefined || raw === null) return [];
  if (!Array.isArray(raw) || !raw.every(isUuid)) throw new MediaError(400, 'BAD_INPUT', 'That list of files isn’t valid.');
  const ids = [...new Set(raw.map((id) => id.toLowerCase()))];
  if (ids.length > max) throw new MediaError(400, 'TOO_MANY', `Choose at most ${max} at a time.`);
  return ids;
}

const zones = new Map();
const ZONE_FOR = 5 * 60 * 1000;
/** The school's time zone, read at most every five minutes. */
async function schoolZone(school) {
  const hit = zones.get(school);
  if (hit && hit.until > Date.now()) return hit.zone;
  const { rows } = await db.query('SELECT timezone FROM schools WHERE school_code = $1', [school]);
  const zone = zoneOf(rows[0]?.timezone);
  zones.set(school, { zone, until: Date.now() + ZONE_FOR });
  return zone;
}

/** One change to a school's folder tree at a time: two moves at once could otherwise make a loop. Ends with the transaction. */
const lockTree = (client, school) => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`media_library:${school}`]);

module.exports = { MediaError, isUuid, notFound, notYours, readIds, schoolZone, lockTree };
