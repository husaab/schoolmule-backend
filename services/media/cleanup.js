// services/media/cleanup.js
//
// Erases what the Media Library no longer needs: trash older than 30 days,
// uploads that never finished (48 hours), and the stored objects of every
// deleted row (a trigger queues their paths). Failed erasures are tried again.
//
// The worker runs on Railway. A local backend uses the production database but
// can't reach its storage, so it stays off there unless MEDIA_LIBRARY_WORKER=true.
//
// IMPORTANT: startWorker() must only be called from a real server process
// (see the require.main guard in server.js).

const db = require('../../config/database');
const logger = require('../../logger');
const store = require('./store');
const { UNDEFINED_TABLE } = require('./settings');

const TICK_MS = 10 * 60 * 1000;
const BATCH = 100;
const TRASH_DAYS = 30;
const PENDING_HOURS = 48;
/** Undo reaches this far back. */
const UNDO_DAYS = 2;

let timer = null;
let running = false;
let draining = false;

const enabled = () => (process.env.MEDIA_LIBRARY_WORKER
  ? process.env.MEDIA_LIBRARY_WORKER === 'true'
  : Boolean(process.env.RAILWAY_DEPLOYMENT_ID));

/** Removes every queued object that is due. @returns {Promise<number>} objects removed */
async function drainDeletions() {
  let removed = 0;
  for (;;) {
    const { rows } = await db.query('SELECT storage_path FROM media_library_deletions WHERE not_before <= NOW() ORDER BY not_before LIMIT $1', [BATCH]);
    if (rows.length === 0) return removed;
    const paths = rows.map((r) => r.storage_path);
    try {
      await store.remove(paths);
    } catch (err) {
      await db.query(
        `UPDATE media_library_deletions
            SET attempts = attempts + 1, not_before = NOW() + LEAST(INTERVAL '6 hours', INTERVAL '5 minutes' * (attempts + 1))
          WHERE storage_path = ANY($1::text[])`, [paths]);
      logger.error({ err, objects: paths.length }, 'Media library: could not erase stored files; they will be tried again');
      return removed;
    }
    await db.query('DELETE FROM media_library_deletions WHERE storage_path = ANY($1::text[]) AND final_after <= NOW()', [paths]);
    // Erased, but its upload link still works for a while: erase it once more after that.
    await db.query('UPDATE media_library_deletions SET not_before = final_after WHERE storage_path = ANY($1::text[]) AND final_after > NOW()', [paths]);
    removed += paths.length;
    if (rows.length < BATCH) return removed;
  }
}

/** After a delete: erase the objects now, without making the person wait. The queue keeps whatever fails. */
function drainSoon() {
  if (draining) return Promise.resolve();
  draining = true;
  return drainDeletions()
    .catch((err) => logger.error({ err }, 'Media library: erasing after a delete failed; the worker will finish it'))
    .finally(() => { draining = false; });
}

async function tick() {
  const items = await db.query(`DELETE FROM media_library_items WHERE deleted_at < NOW() - INTERVAL '${TRASH_DAYS} days'`);
  const folders = await db.query(`DELETE FROM media_library_folders WHERE deleted_at < NOW() - INTERVAL '${TRASH_DAYS} days'`);
  const pending = await db.query(`DELETE FROM media_library_items WHERE status = 'pending' AND last_ticket_at < NOW() - INTERVAL '${PENDING_HOURS} hours'`);
  await db.query(`DELETE FROM media_library_changes WHERE created_at < NOW() - INTERVAL '${UNDO_DAYS} days'`);
  const removed = await drainDeletions();
  if (items.rowCount || folders.rowCount || pending.rowCount || removed) {
    logger.info({ trashed: items.rowCount, folders: folders.rowCount, unfinished: pending.rowCount, removed }, 'Media library: cleaned up');
  }
}

async function run() {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) logger.warn('Media library worker: media_library_migration.sql is not applied yet');
    else logger.error({ err }, 'Media library worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (!enabled() || timer) return;
  timer = setInterval(run, TICK_MS);
  timer.unref();
  logger.info('Media library worker started');
}

function stopWorker() {
  clearInterval(timer);
  timer = null;
}

module.exports = { TRASH_DAYS, tick, drainDeletions, drainSoon, startWorker, stopWorker, enabled };
