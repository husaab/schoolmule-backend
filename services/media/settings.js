// services/media/settings.js
//
// Each school's switch, limit and space used, and the month's estimated
// downloads. A missing table reads as "off", so a backend deployed before the
// migration works as it did.

const { createHash } = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const store = require('./store');
const { MediaError } = require('./common');

const UNDEFINED_TABLE = '42P01';
const GB = 1024 ** 3;
const DEFAULT_LIMIT_BYTES = 50 * GB;
const OFF = Object.freeze({ enabled: false, familiesEnabled: false, limitBytes: DEFAULT_LIMIT_BYTES, usedBytes: 0 });

const toSettings = (r) => ({ enabled: r.enabled, familiesEnabled: r.families_enabled, limitBytes: Number(r.limit_bytes), usedBytes: Number(r.used_bytes) });

async function settingsOf(school) {
  try {
    const { rows } = await db.query('SELECT enabled, families_enabled, limit_bytes, used_bytes FROM media_library_settings WHERE school = $1', [school]);
    return rows[0] ? toSettings(rows[0]) : OFF;
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) return OFF;
    throw err;
  }
}

/** The settings when the library is on and its bucket is there, else null. */
async function openLibrary(school) {
  const settings = await settingsOf(school);
  return settings.enabled && await store.ready() ? settings : null;
}

const MONTH = "date_trunc('month', NOW() AT TIME ZONE 'UTC')::date"; // a billing month, not a school one

/** Every school's switch, limit, space and downloads for Observe → Schools: Map(code → …), or null without the tables. */
async function forObserve() {
  try {
    const { rows } = await db.query(`
      SELECT s.school::text AS code, s.enabled, s.families_enabled, s.limit_bytes, s.used_bytes, COALESCE(d.bytes, 0) AS downloads, COALESCE(d.family_bytes, 0) AS family_downloads
        FROM media_library_settings s
        LEFT JOIN media_library_downloads d ON d.school = s.school AND d.month = ${MONTH}`);
    return new Map(rows.map((r) => [r.code, { ...toSettings(r), downloadsThisMonth: Number(r.downloads), familyDownloadsThisMonth: Number(r.family_downloads) }]));
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) return null;
    throw err;
  }
}
const OBSERVE_OFF = Object.freeze({ ...OFF, downloadsThisMonth: 0, familyDownloadsThisMonth: 0 });

/** The platform owner's change. Turning it off hides the library (or the albums) and keeps every file. */
async function change(school, { enabled, familiesEnabled, limitGb }) {
  if (familiesEnabled !== undefined && typeof familiesEnabled !== 'boolean') throw new MediaError(400, 'BAD_INPUT', 'familiesEnabled must be true or false.');
  if (enabled !== undefined && typeof enabled !== 'boolean') throw new MediaError(400, 'BAD_INPUT', 'enabled must be true or false.');
  if (limitGb !== undefined && !(Number.isFinite(limitGb) && limitGb >= 1 && limitGb <= 5000)) {
    throw new MediaError(400, 'BAD_INPUT', 'Enter a limit from 1 to 5000 GB.');
  }
  if (enabled) {
    store.forgetReady();
    if (!await store.ready()) throw new MediaError(409, 'NO_BUCKET', 'The media-library storage bucket isn’t there yet. Run the migration first.');
  }
  const before = await settingsOf(school);
  await db.query(
    `INSERT INTO media_library_settings (school, enabled, limit_bytes, families_enabled)
     VALUES ($1, COALESCE($2, FALSE), COALESCE($3, ${DEFAULT_LIMIT_BYTES}), COALESCE($4, FALSE))
     ON CONFLICT (school) DO UPDATE SET
       enabled = COALESCE($2, media_library_settings.enabled),
       limit_bytes = COALESCE($3, media_library_settings.limit_bytes),
       families_enabled = COALESCE($4, media_library_settings.families_enabled),
       updated_at = NOW()`,
    [school, enabled ?? null, limitGb === undefined ? null : Math.round(limitGb * GB), familiesEnabled ?? null],
  );
  return { before, after: await settingsOf(school) };
}

// Who was already handed which thumbnail link: a second look comes from the
// browser's cache, so it isn't counted again. Lost on a restart; it is an estimate.
let handedOut = new Set();
const HANDED_OUT_MAX = 300_000;
function firstTime(userId, link) {
  const key = createHash('sha1').update(`${userId}:${link}`).digest('base64').slice(0, 16);
  if (handedOut.has(key)) return false;
  if (handedOut.size >= HANDED_OUT_MAX) handedOut = new Set();
  handedOut.add(key);
  return true;
}

/** Adds to the month's estimate; `byFamily` also to families' part of it. Never fails the request it describes. */
async function countDownload(school, bytes, byFamily = false) {
  if (!(bytes > 0)) return;
  await db.query(
    `INSERT INTO media_library_downloads (school, month, bytes, family_bytes) VALUES ($1, ${MONTH}, $2, CASE WHEN $3 THEN $2::bigint ELSE 0 END)
     ON CONFLICT (school, month) DO UPDATE SET bytes = media_library_downloads.bytes + EXCLUDED.bytes, family_bytes = media_library_downloads.family_bytes + EXCLUDED.family_bytes`,
    [school, Math.round(bytes), byFamily],
  ).catch((err) => logger.warn({ err }, 'Media library: could not count a download'));
}

module.exports = { settingsOf, openLibrary, forObserve, OBSERVE_OFF, change, firstTime, countDownload, UNDEFINED_TABLE };
