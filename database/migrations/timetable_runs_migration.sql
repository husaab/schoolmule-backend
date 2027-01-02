-- Timetable generator: the builds of a free workspace and the timetables they made.
--
-- What:
--   timetable_runs       one per build, counted or not: its status (ok,
--                        infeasible, error, busy, timeout, limit), whether it
--                        used one of the 3 free timetables, the setup it was
--                        built from, the options it made, why nothing fitted
--                        (infeasible), and how long it took.
--   timetable_schedules  one per option of a counted build: its title and its
--                        lessons, edited by hand later (swaps), and the hash of
--                        a share link (Task 11).
-- Why: the 3 free timetables stay the person's to view, print and download.
-- Both reference timetable_workspaces(id) ON DELETE CASCADE, so "Delete my
-- workspace" removes every run and timetable it made.
-- Safe to re-run. Apply AFTER timetable_workspaces_migration.sql and BEFORE the backend that reads it.
-- Rollback: DROP TABLE IF EXISTS timetable_schedules, timetable_runs;

BEGIN;

CREATE TABLE IF NOT EXISTS timetable_runs (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID        NOT NULL REFERENCES timetable_workspaces(id) ON DELETE CASCADE,
  status         TEXT        NOT NULL CHECK (status IN ('ok', 'infeasible', 'error', 'busy', 'timeout', 'limit')),
  counted        BOOLEAN     NOT NULL DEFAULT false,
  setup_snapshot JSONB,
  options        JSONB,
  explanation    JSONB,
  elapsed_ms     INTEGER,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS timetable_runs_workspace
  ON timetable_runs (workspace_id, created_at DESC);

CREATE TABLE IF NOT EXISTS timetable_schedules (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     UUID        NOT NULL REFERENCES timetable_workspaces(id) ON DELETE CASCADE,
  run_id           UUID        NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  option_index     INTEGER     NOT NULL,
  title            TEXT        NOT NULL,
  sessions         JSONB       NOT NULL,
  share_token_hash TEXT        UNIQUE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS timetable_schedules_workspace
  ON timetable_schedules (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS timetable_schedules_run
  ON timetable_schedules (run_id);

-- Only the backend's own connection reads or writes these tables.
ALTER TABLE timetable_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE timetable_schedules ENABLE ROW LEVEL SECURITY;

COMMIT;
