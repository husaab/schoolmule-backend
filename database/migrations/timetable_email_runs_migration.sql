-- Timetable generator: the free timetables an email has used, kept after
-- its workspace is deleted.
--
-- What: timetable_email_runs, one row per email whose workspace was deleted
--       after it used at least one free timetable:
--         email_key  emailKey(email) from services/timetable/emailCode.js, a
--                    keyed hash (HMAC-SHA256 with the server's code key,
--                    first 32 hex characters). Never the email itself.
--         runs_used  the most free timetables that email had used.
--       No email, no name, no setup, no timetable.
-- Why: "Delete my workspace" removes the workspace, its names and everything
--      it made (spec 9). The 3 free timetables belong to the email, though:
--      without this row, deleting the workspace and signing up again with the
--      same email would give 3 more. A new workspace for the email starts
--      from this count, and a later delete keeps the higher of the two.
-- Safe to re-run. Apply BEFORE the backend that reads it: that backend's
-- "Delete my workspace" writes here, and fails without the table.
-- Rollback: DROP TABLE IF EXISTS timetable_email_runs;

BEGIN;

CREATE TABLE IF NOT EXISTS timetable_email_runs (
  email_key  TEXT        PRIMARY KEY,
  runs_used  INTEGER     NOT NULL CHECK (runs_used >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Only the backend's own connection reads or writes this table.
ALTER TABLE timetable_email_runs ENABLE ROW LEVEL SECURITY;

COMMIT;
