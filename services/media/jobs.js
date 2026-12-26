// services/media/jobs.js
//
// What the media worker has to make for a file: a video's playing copy
// ('video'), or a photo's copy for families ('family'). The API asks, the
// worker (services/media/worker.js) takes one at a time.

const { randomUUID } = require('crypto');

/** A worker says it is alive this often; one silent for longer has died and its job is free again. */
const BEAT_MS = 30 * 1000;
const DEAD_AFTER = "INTERVAL '3 minutes'";
const MAX_TRIES = 3;

/** Asks for a job once; one already there is left as it is. */
const want = (client, job, itemIds) => client.query(
  'INSERT INTO media_library_jobs (item_id, job) SELECT id, $1 FROM unnest($2::uuid[]) AS id ON CONFLICT DO NOTHING', [job, itemIds]);

/** Asks again for ones that failed. */
const again = (client, job, itemIds) => client.query(
  `UPDATE media_library_jobs SET state = 'waiting', tries = 0, reason = NULL, not_before = NOW(), updated_at = NOW()
    WHERE job = $1 AND item_id = ANY($2::uuid[]) AND state = 'failed'`, [job, itemIds]);

/** Photos first (a second each), then the video that has waited longest. */
async function take(db) {
  const { rows: [row] } = await db.query(
    `UPDATE media_library_jobs j SET state = 'working', run_id = $1, beat_at = NOW(), tries = j.tries + 1, updated_at = NOW()
      WHERE (j.item_id, j.job) = (
        SELECT o.item_id, o.job FROM media_library_jobs o
         WHERE (o.state = 'waiting' AND o.not_before <= NOW()) OR (o.state = 'working' AND o.beat_at < NOW() - ${DEAD_AFTER})
         ORDER BY o.job, o.created_at FOR UPDATE SKIP LOCKED LIMIT 1)
      RETURNING j.item_id, j.job, j.run_id, j.tries`, [randomUUID()]);
  return row ?? null;
}

/** False when the job isn't this run's any more. */
const beat = async (db, run) => (await db.query(
  "UPDATE media_library_jobs SET beat_at = NOW() WHERE item_id = $1 AND job = $2 AND run_id = $3 AND state = 'working'", [run.item_id, run.job, run.run_id])).rowCount === 1;

/** Within the transaction that keeps the result: true when it is still ours to finish. */
const finish = async (client, run) => (await client.query(
  "UPDATE media_library_jobs SET state = 'done', reason = NULL, updated_at = NOW() WHERE item_id = $1 AND job = $2 AND run_id = $3 AND state = 'working'", [run.item_id, run.job, run.run_id])).rowCount === 1;

/** `final`: trying again can't help (it isn't a video). Otherwise a few more tries, further apart. */
const fail = (db, run, reason, final) => db.query(
  `UPDATE media_library_jobs SET state = CASE WHEN $4 OR tries >= ${MAX_TRIES} THEN 'failed' ELSE 'waiting' END, reason = $5,
          not_before = NOW() + INTERVAL '1 minute' * tries * tries, updated_at = NOW()
    WHERE item_id = $1 AND job = $2 AND run_id = $3 AND state = 'working'`, [run.item_id, run.job, run.run_id, final, reason]);

/** The worker is being restarted: the job goes back as if it was never taken. */
const giveBack = (db, run) => db.query(
  "UPDATE media_library_jobs SET state = 'waiting', tries = GREATEST(0, tries - 1), not_before = NOW(), updated_at = NOW() WHERE item_id = $1 AND job = $2 AND run_id = $3 AND state = 'working'",
  [run.item_id, run.job, run.run_id]);

module.exports = { want, again, take, beat, finish, fail, giveBack, BEAT_MS, MAX_TRIES };
