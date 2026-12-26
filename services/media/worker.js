// services/media/worker.js
//
// Makes the copies files need, one at a time, in a process of its own
// (workers/media.js): a long video must not slow the API down. It takes a job,
// fetches the original to disk, makes the copies, stores them and only then
// points the file at them. Killed half way, the job is taken again; a copy
// stored but never used is erased by the deletions queue.

const { randomUUID } = require('crypto');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const db = require('../../config/database');
const logger = require('../../logger');
const { inTransaction } = require('../../utils/transaction');
const store = require('./store');
const jobs = require('./jobs');
const { extOf } = require('./items');
const { schoolZone } = require('./common');
const { ConvertError, convertVideo } = require('./convert');
const { familyPhoto, screenCopies, bare, tells } = require('./familyCopy');
const { tellDue } = require('./albumNotices');

const IDLE_MS = 10 * 1000;
const UNDEFINED_TABLE = '42P01';
const ROOM = 1.7; // of the original's size: itself and its copy

const newPath = (itemId, ext) => `${itemId}/${randomUUID()}.${ext}`;

/** Stores copies that nothing points at yet; the queue erases them unless `keep` takes them off it. */
async function put(copies, signal) {
  await db.query(
    `INSERT INTO media_library_deletions (storage_path, not_before, final_after)
     SELECT p, NOW() + INTERVAL '6 hours', NOW() + INTERVAL '6 hours' FROM unnest($1::text[]) AS p`, [copies.map((c) => c.path)]);
  for (const c of copies) await store.upload(c.path, c.file, c.type, signal);
}
async function keep(client, copies) {
  const { rowCount } = await client.query('DELETE FROM media_library_deletions WHERE storage_path = ANY($1::text[])', [copies.map((c) => c.path)]);
  if (rowCount !== copies.length) throw new ConvertError('TOO_SLOW');
}
const sized = async (list) => Promise.all(list.map(async (c) => ({ ...c, bytes: (await fs.stat(c.file)).size })));

async function makeVideo(run, item, dir, signal) {
  const ext = extOf(item.original_path);
  const file = path.join(dir, `original.${ext}`);
  await store.download(item.original_path, file, signal);
  const made = await convertVideo(file, ext, dir, signal);
  const copies = await sized([
    { part: 'play', file: made.play, path: newPath(item.item_id, 'mp4'), type: 'video/mp4' },
    { part: 'view', file: made.view, path: newPath(item.item_id, 'jpg'), type: 'image/jpeg' },
    { part: 'thumb', file: made.thumb, path: newPath(item.item_id, 'jpg'), type: 'image/jpeg' },
  ]);
  await put(copies, signal);
  const [play, view, thumb] = copies;
  const zone = await schoolZone(item.school);
  await inTransaction(async (client) => {
    if (!await jobs.finish(client, run)) throw new ConvertError('NOT_OURS');
    await keep(client, copies);
    // The space it takes is counted, and a full library still gets it: a video that can't be watched is no use.
    // A date typed by hand stays.
    await client.query(
      `UPDATE media_library_items i SET play_path = $2, play_bytes = $3, view_path = $4, view_bytes = $5, thumb_path = $6, thumb_bytes = $7,
              width = $8, height = $9, duration_ms = $10, updated_at = NOW(),
              thumb_link = NULL, thumb_link_until = NULL, view_link = NULL, view_link_until = NULL,
              taken_at = COALESCE(i.taken_at, w.at), taken_offset = CASE WHEN i.taken_at IS NULL THEN $13 ELSE i.taken_offset END,
              taken_source = COALESCE(i.taken_source, CASE WHEN w.at IS NOT NULL THEN 'photo' END),
              sorted_at = CASE WHEN i.taken_at IS NULL AND w.at IS NOT NULL THEN w.at ELSE i.sorted_at END
         FROM (SELECT COALESCE($11::timestamp, $12::timestamptz AT TIME ZONE $14) AS at) w
        WHERE i.item_id = $1`,
      [item.item_id, play.path, play.bytes, view.path, view.bytes, thumb.path, thumb.bytes, made.width, made.height, made.durationMs,
        made.when?.takenAt ?? null, made.when?.utc ?? null, made.when?.offset ?? null, zone]);
  });
}

/**
 * What families are given of a photo: a copy to download, and a screen copy
 * and thumbnail that say nothing either (a device made those, so they are
 * looked at, not trusted).
 */
async function makeFamily(run, item, dir, signal) {
  const file = path.join(dir, 'original');
  await store.download(item.original_path, file, signal);
  const made = await familyPhoto(file, dir, signal);
  const list = [{ part: 'family', file: made.file, path: newPath(item.item_id, made.ext), type: made.type }];
  if (item.view_path && item.thumb_path) {
    for (const part of ['view', 'thumb']) {
      const own = path.join(dir, `${part}.jpg`);
      await store.download(item[`${part}_path`], own, signal);
      if ((await tells(own, signal)).length === 0) continue;
      const clean = path.join(dir, `${part}-bare.jpg`);
      await bare(own, clean, { signal });
      list.push({ part, file: clean, path: newPath(item.item_id, 'jpg'), type: 'image/jpeg' });
    }
  } else {
    const screen = await screenCopies(made.file, dir, signal);
    for (const part of ['view', 'thumb']) list.push({ part, file: screen[part], path: newPath(item.item_id, 'jpg'), type: 'image/jpeg' });
  }
  const copies = await sized(list);
  await put(copies, signal);
  await inTransaction(async (client) => {
    if (!await jobs.finish(client, run)) throw new ConvertError('NOT_OURS');
    await keep(client, copies);
    for (const { part, path: at, bytes } of copies) {
      const { rowCount } = await client.query(
        `UPDATE media_library_items SET ${part}_path = $2, ${part}_bytes = $3, updated_at = NOW()${part === 'family' ? '' : `, ${part}_link = NULL, ${part}_link_until = NULL`}
          WHERE item_id = $1 AND ${part}_path IS NOT DISTINCT FROM $4`, [item.item_id, at, bytes, item[`${part}_path`]]);
      // Its device sent a new preview meanwhile: again, with that one.
      if (!rowCount) throw new ConvertError('CHANGED');
      if (item[`${part}_path`]) {
        await client.query(
          `INSERT INTO media_library_deletions (storage_path, final_after) VALUES ($1, NOW() + INTERVAL '3 hours') ON CONFLICT (storage_path) DO NOTHING`, [item[`${part}_path`]]);
      }
    }
  });
}

const MAKERS = { video: makeVideo, family: makeFamily };

/** Does one job, if there is one. @returns {Promise<boolean>} whether there was */
async function once(signal) {
  const run = await jobs.take(db);
  if (!run) return false;
  const started = Date.now();
  const stop = new AbortController();
  const abort = () => stop.abort();
  signal?.addEventListener('abort', abort, { once: true });
  if (signal?.aborted) abort();
  // Someone deleted the file, or another worker has it: stop at once.
  const beating = setInterval(() => { jobs.beat(db, run).then((ours) => { if (!ours) abort(); }, () => {}); }, jobs.BEAT_MS);
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'media-'));
  try {
    const { rows: [item] } = await db.query('SELECT * FROM media_library_items WHERE item_id = $1', [run.item_id]);
    if (!item) return true;
    if (run.tries > jobs.MAX_TRIES) throw new ConvertError('WORKER_DIED', true);
    const disk = await fs.statfs(dir);
    if (disk.bavail * disk.bsize < Number(item.size_bytes) * ROOM) throw new ConvertError('NO_DISK');
    await MAKERS[run.job](run, item, dir, stop.signal);
    logger.info({ itemId: run.item_id, job: run.job, seconds: Math.round((Date.now() - started) / 1000) }, 'Media worker: done');
  } catch (err) {
    if (signal?.aborted) {
      await jobs.giveBack(db, run);
    } else if (!stop.signal.aborted && err.reason !== 'NOT_OURS') {
      const final = err instanceof ConvertError && err.final;
      await jobs.fail(db, run, err.reason ?? 'ERROR', final);
      logger[final ? 'warn' : 'error']({ err, itemId: run.item_id, job: run.job, tries: run.tries }, 'Media worker: could not make a copy');
    }
  } finally {
    clearInterval(beating);
    signal?.removeEventListener('abort', abort);
    await fs.rm(dir, { recursive: true, force: true });
  }
  return true;
}

const pause = (ms, signal) => new Promise((resolve) => {
  const timer = setTimeout(resolve, ms);
  signal.addEventListener('abort', () => { clearTimeout(timer); resolve(); }, { once: true });
});

/** Until `signal` stops it. */
async function work(signal) {
  while (!signal.aborted) {
    let did = false;
    try {
      did = await once(signal);
      // Families hear of an album once what they'd open is there.
      await tellDue();
    } catch (err) {
      if (err.code === UNDEFINED_TABLE) logger.warn('Media worker: media_library_videos_migration.sql is not applied yet');
      else logger.error({ err }, 'Media worker failed');
    }
    if (!did) await pause(IDLE_MS, signal);
  }
}

module.exports = { once, work };
