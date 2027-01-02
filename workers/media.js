// workers/media.js: the media worker's process (npm run worker:media)
//
// A Railway service of its own, from this same repository: it needs ffmpeg
// (and exiftool and heif-convert for families' photos), the database and the
// storage key, and answers no requests. See services/media/worker.js.

require('dotenv').config();
const logger = require('../logger');
const { work } = require('../services/media/worker');
const { run } = require('../services/media/convert');
const nameCache = require('../services/schools/nameCache');

const stop = new AbortController();
for (const name of ['SIGTERM', 'SIGINT']) process.on(name, () => stop.abort());

(async () => {
  await run('ffmpeg', ['-version']);
  await run('ffprobe', ['-version']);
  // School names for the notifications about new albums.
  nameCache.start();
  logger.info('Media worker started');
  await work(stop.signal);
  logger.info('Media worker stopped');
  process.exit(0);
})().catch((err) => {
  logger.fatal({ err }, 'Media worker could not start');
  process.exit(1);
});
