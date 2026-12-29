-- Timetable generator: share links for a free workspace's timetables.
--
-- What: timetable_schedules.share_version, a number in each share link's
--       token. The token is HMAC(server key, "<schedule id>:<share_version>"),
--       so sharing again gives the same link; only its SHA-256 is kept, in
--       share_token_hash (added by timetable_runs_migration.sql). Turning a
--       link off adds 1 to share_version and clears the hash: the old link
--       stops working, and the next share makes a new one.
-- Why: staff open a read-only timetable from a link, with no sign-in.
-- Deleting the timetable or its workspace removes the row, and the link with it.
-- Safe to re-run. Apply AFTER timetable_runs_migration.sql and BEFORE the backend that reads it.
-- Rollback: ALTER TABLE timetable_schedules DROP COLUMN IF EXISTS share_version;

BEGIN;

ALTER TABLE timetable_schedules
  ADD COLUMN IF NOT EXISTS share_version INTEGER NOT NULL DEFAULT 0 CHECK (share_version >= 0);

COMMIT;
