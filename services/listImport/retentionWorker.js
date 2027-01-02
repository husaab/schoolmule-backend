// services/listImport/retentionWorker.js
//
// Once a day, clears the rows, and every other text from the files, of lists
// dropped in more than 30 days ago (batches.clearOldRows). What an import created is not touched. Runs wherever
// the server runs, with LIST_IMPORT on or off: rows left from before it was
// switched off still have to go.

const logger = require('../../logger');
const { bareError } = require('../../utils/bareError');
const { clearOldRows } = require('./batches');

const CHECK_MS = 60 * 60 * 1000;
let timer = null;
let lastSweepDate = null;
let sweeping = false;

const torontoDate = (d = new Date()) => d.toLocaleDateString('en-CA', { timeZone: 'America/Toronto' });

async function tick() {
  const today = torontoDate();
  if (sweeping || lastSweepDate === today) return;
  sweeping = true;
  try {
    const cleared = await clearOldRows();
    lastSweepDate = today;
    if (cleared.drafts || cleared.sheets) logger.info(cleared, 'List import: old lists cleared');
  } catch (err) {
    logger.warn({ err: bareError(err) }, 'List import: old lists could not be cleared');
  } finally {
    sweeping = false;
  }
}

function startWorker(intervalMs = CHECK_MS) {
  if (timer) return;
  timer = setInterval(tick, intervalMs);
  if (typeof timer.unref === 'function') timer.unref();
}

function stopWorker() {
  if (timer) clearInterval(timer);
  timer = null;
}

module.exports = { startWorker, stopWorker };
