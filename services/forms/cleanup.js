// services/forms/cleanup.js
//
// Deletes stored form files nobody needs: files of a deleted response or form
// (a trigger queues each path as its row goes) and files uploaded to a form
// that was never sent, after 48 hours.
//
// The worker runs on Railway. A local backend uses the production database
// but can't reach its storage, so it stays off there unless
// FORM_FILES_WORKER=true.
//
// IMPORTANT: startWorker() must only be called from a real server process
// (see the require.main guard in server.js).

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/formFiles.queries');
const fileStore = require('./fileStore');

const TICK_MS = 10 * 60 * 1000;
const BATCH = 100;
const UNDEFINED_TABLE = '42P01';

let timer = null;
let running = false;

const enabled = () => (process.env.FORM_FILES_WORKER
  ? process.env.FORM_FILES_WORKER === 'true'
  : Boolean(process.env.RAILWAY_DEPLOYMENT_ID));

/** Removes every queued file that is due. @returns {Promise<number>} files removed */
async function drainDeletions() {
  let removed = 0;
  for (;;) {
    const { rows } = await db.query(q.selectDueDeletions, [BATCH]);
    if (rows.length === 0) return removed;
    const paths = rows.map((r) => r.storage_path);
    try {
      await fileStore.remove(paths);
    } catch (error) {
      await db.query(q.retryDeletions, [paths]);
      logger.error({ err: error, files: paths.length }, 'Form files: could not delete stored files; they will be tried again');
      return removed;
    }
    await db.query(q.finishDeletions, [paths]);
    await db.query(q.repeatDeletions, [paths]);
    removed += paths.length;
    if (rows.length < BATCH) return removed;
  }
}

/** After a delete: remove the files now. The queue keeps whatever fails. */
async function drainSoon() {
  try {
    await drainDeletions();
  } catch (error) {
    logger.error({ err: error }, 'Form files: cleanup after a delete failed; the worker will finish it');
  }
}

async function tick() {
  const { rowCount } = await db.query(q.deleteAbandoned);
  const removed = await drainDeletions();
  if (rowCount || removed) logger.info({ abandoned: rowCount, removed }, 'Form files: cleaned up');
}

async function run() {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) logger.warn('Form files worker: form_files_signatures_migration.sql is not applied yet');
    else logger.error({ err }, 'Form files worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (!enabled() || timer) return;
  timer = setInterval(run, TICK_MS);
  timer.unref();
  logger.info('Form files worker started');
}

function stopWorker() {
  clearInterval(timer);
  timer = null;
}

module.exports = { tick, drainDeletions, drainSoon, startWorker, stopWorker, enabled };
