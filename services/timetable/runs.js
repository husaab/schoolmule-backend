// A free workspace's builds and timetables in Postgres
// (timetable_runs_migration.sql). Every query is scoped to the workspace.
//
//   recordRun(workspaceId, { status, setup, explanation, elapsedMs })   a build that didn't count
//   saveCountedRun(workspaceId, { setup, options, elapsedMs })
//       one transaction: count one free timetable (only while runs_used < FREE_RUNS),
//       the run, one timetable per option. -> { runId, runsUsed, scheduleIds }, or
//       null when the free timetables were used up meanwhile (nothing is saved).
//   runsUsed(workspaceId)                             -> runs_used now, or null
//   findRun(workspaceId, runId)                       -> { id, setup, createdAt } or null
//   listSchedules(workspaceId)                        -> [schedule without sessions]
//   getSchedule / renameSchedule / saveSessions / deleteSchedule

const db = require('../../config/database');
const { FREE_RUNS } = require('../../config/timetableLimits');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const isUuid = (v) => typeof v === 'string' && UUID_RE.test(v);
const json = (v) => (v === undefined || v === null ? null : JSON.stringify(v));

const COUNT_SQL = `
  UPDATE timetable_workspaces
     SET runs_used = runs_used + 1
   WHERE id = $1 AND runs_used < $2
  RETURNING runs_used`;

const INSERT_RUN_SQL = `
  INSERT INTO timetable_runs (workspace_id, status, counted, setup_snapshot, options, explanation, elapsed_ms)
  VALUES ($1, $2, $3, $4::jsonb, $5::jsonb, $6::jsonb, $7)
  RETURNING id`;

const INSERT_SCHEDULE_SQL = `
  INSERT INTO timetable_schedules (workspace_id, run_id, option_index, title, sessions)
  VALUES ($1, $2, $3, $4, $5::jsonb)
  RETURNING id`;

const SCHEDULE_COLUMNS = `
  s.id, s.run_id, s.option_index, s.title, s.created_at, s.updated_at, r.created_at AS run_date`;

/** The JSON the web reads for one timetable (sessions and setup only when asked). */
function scheduleView(row, { full = false } = {}) {
  const out = {
    id: row.id,
    title: row.title,
    runId: row.run_id,
    optionIndex: row.option_index,
    runDate: row.run_date,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
  if (full) {
    out.sessions = row.sessions;
    out.setup = row.setup_snapshot || null;
  }
  return out;
}

async function recordRun(workspaceId, { status, setup = null, explanation = null, elapsedMs = null }) {
  const { rows } = await db.query(INSERT_RUN_SQL, [workspaceId, status, false, json(setup), null, json(explanation), elapsedMs]);
  return rows[0].id;
}

async function saveCountedRun(workspaceId, { setup, options, elapsedMs }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const counted = await client.query(COUNT_SQL, [workspaceId, FREE_RUNS]);
    if (!counted.rows.length) {
      await client.query('ROLLBACK');
      return null;
    }
    const summary = options.map(({ index, title, meta, metrics }) => ({ index, title, meta, metrics }));
    const run = await client.query(INSERT_RUN_SQL, [workspaceId, 'ok', true, json(setup), json(summary), null, elapsedMs]);
    const runId = run.rows[0].id;
    const scheduleIds = [];
    for (const o of options) {
      const { rows } = await client.query(INSERT_SCHEDULE_SQL, [workspaceId, runId, o.index, o.title, json(o.sessions)]);
      scheduleIds.push(rows[0].id);
    }
    await client.query('COMMIT');
    return { runId, runsUsed: counted.rows[0].runs_used, scheduleIds };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** The workspace's free timetables used, now (null when it's gone). */
async function runsUsed(workspaceId) {
  const { rows } = await db.query('SELECT runs_used FROM timetable_workspaces WHERE id = $1', [workspaceId]);
  return rows.length ? Number(rows[0].runs_used) : null;
}

async function findRun(workspaceId, runId) {
  if (!isUuid(runId)) return null;
  const { rows } = await db.query(
    'SELECT id, setup_snapshot, created_at FROM timetable_runs WHERE id = $1 AND workspace_id = $2',
    [runId, workspaceId],
  );
  return rows.length ? { id: rows[0].id, setup: rows[0].setup_snapshot, createdAt: rows[0].created_at } : null;
}

async function listSchedules(workspaceId) {
  const { rows } = await db.query(
    `SELECT ${SCHEDULE_COLUMNS}
       FROM timetable_schedules s JOIN timetable_runs r ON r.id = s.run_id
      WHERE s.workspace_id = $1
      ORDER BY s.created_at DESC, s.option_index ASC`,
    [workspaceId],
  );
  return rows.map((row) => scheduleView(row));
}

/** One timetable with its lessons and the setup it was built from, or null. */
async function getSchedule(workspaceId, id) {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(
    `SELECT ${SCHEDULE_COLUMNS}, s.sessions, r.setup_snapshot
       FROM timetable_schedules s JOIN timetable_runs r ON r.id = s.run_id
      WHERE s.id = $1 AND s.workspace_id = $2`,
    [id, workspaceId],
  );
  return rows.length ? rows[0] : null;
}

async function renameSchedule(workspaceId, id, title) {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(
    `WITH s AS (
       UPDATE timetable_schedules SET title = $3, updated_at = now()
        WHERE id = $1 AND workspace_id = $2
       RETURNING *)
     SELECT ${SCHEDULE_COLUMNS} FROM s JOIN timetable_runs r ON r.id = s.run_id`,
    [id, workspaceId, title],
  );
  return rows.length ? scheduleView(rows[0]) : null;
}

async function saveSessions(workspaceId, id, sessions) {
  if (!isUuid(id)) return null;
  const { rows } = await db.query(
    `WITH s AS (
       UPDATE timetable_schedules SET sessions = $3::jsonb, updated_at = now()
        WHERE id = $1 AND workspace_id = $2
       RETURNING *)
     SELECT ${SCHEDULE_COLUMNS} FROM s JOIN timetable_runs r ON r.id = s.run_id`,
    [id, workspaceId, JSON.stringify(sessions)],
  );
  return rows.length ? scheduleView(rows[0]) : null;
}

async function deleteSchedule(workspaceId, id) {
  if (!isUuid(id)) return false;
  const { rowCount } = await db.query('DELETE FROM timetable_schedules WHERE id = $1 AND workspace_id = $2', [id, workspaceId]);
  return rowCount === 1;
}

module.exports = {
  recordRun, saveCountedRun, runsUsed, findRun, listSchedules, getSchedule, renameSchedule, saveSessions, deleteSchedule,
  scheduleView, isUuid,
};
