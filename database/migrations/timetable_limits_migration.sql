-- Timetable generator: rate limit counters that survive a restart.
--
-- What: one row per (key, fixed window). Keys look like
--   <limitName>:<scope>:<id>   e.g. read:ip:203.0.113.7, appGenerate:school:ALHAADIACADEMY
-- Why: the express-rate-limit stores are per process and reset on every deploy.
-- The public timetable tools cost money (AI reads) and CPU (solves, PDF export),
-- so their counters live in Postgres.
-- Safe to re-run. Apply BEFORE the backend that reads it.
-- Rollback: DROP TABLE IF EXISTS timetable_limit_counters;

BEGIN;

CREATE TABLE IF NOT EXISTS timetable_limit_counters (
  key          TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);

-- For the opportunistic clean-up of old windows.
CREATE INDEX IF NOT EXISTS timetable_limit_counters_window_start
  ON timetable_limit_counters (window_start);

-- Only the backend's own connection reads or writes this table.
ALTER TABLE timetable_limit_counters ENABLE ROW LEVEL SECURITY;

COMMIT;
