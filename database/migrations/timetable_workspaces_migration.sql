-- Timetable generator: free workspaces, saved with an emailed 6-digit code.
--
-- What:
--   timetable_workspaces   one per email: the school or organization, the
--                          person, their setup, how many free timetables they
--                          have made, marketing consent (CASL: off unless the
--                          box was ticked, with its time), the owner's lead
--                          flags (move request, wants more), and the hash of
--                          the one live sign-in token.
--   timetable_email_codes  the live 6-digit code per email: only its keyed
--                          hash, its tries and when it runs out. A new request
--                          replaces the email's row; a used code is deleted.
-- Why: anyone can make up to 3 timetables on the public page with no
-- SchoolMule account and no password. These tables keep that work.
-- No plain token or code is ever stored. Later tables (runs, timetables,
-- shares) reference timetable_workspaces(id) ON DELETE CASCADE, so deleting a
-- workspace removes everything it made.
-- Safe to re-run. Apply BEFORE the backend that reads it.
-- Rollback: DROP TABLE IF EXISTS timetable_email_codes, timetable_workspaces;

BEGIN;

-- Case-insensitive email. Every address is also trimmed and lowercased in code.
-- On Supabase extensions live in schema `extensions`, which is on the
-- backend's search_path; elsewhere (the Docker test database) in the default
-- schema. Nothing happens when citext is already installed, wherever it is.
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'citext') THEN
    NULL;
  ELSIF EXISTS (SELECT 1 FROM pg_namespace WHERE nspname = 'extensions') THEN
    CREATE EXTENSION IF NOT EXISTS citext WITH SCHEMA extensions;
  ELSE
    CREATE EXTENSION IF NOT EXISTS citext;
  END IF;
END
$$;

CREATE TABLE IF NOT EXISTS timetable_workspaces (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email             CITEXT      NOT NULL UNIQUE,
  school_name       TEXT,
  person_name       TEXT,
  role              TEXT,
  template          TEXT        NOT NULL DEFAULT 'school',
  setup             JSONB,
  marketing_consent BOOLEAN     NOT NULL DEFAULT false,
  consent_at        TIMESTAMPTZ,
  runs_used         INTEGER     NOT NULL DEFAULT 0 CHECK (runs_used >= 0),
  token_hash        TEXT        UNIQUE,
  token_expires_at  TIMESTAMPTZ,
  created_ip        INET,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  move_requested_at TIMESTAMPTZ,
  wants_more_at     TIMESTAMPTZ
);

-- The owner's leads list, newest first.
CREATE INDEX IF NOT EXISTS timetable_workspaces_created_at
  ON timetable_workspaces (created_at DESC);

CREATE TABLE IF NOT EXISTS timetable_email_codes (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email       CITEXT      NOT NULL UNIQUE,
  code_hash   TEXT        NOT NULL,
  attempts    INTEGER     NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_ip  INET,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- For clearing out codes that ran out a day ago.
CREATE INDEX IF NOT EXISTS timetable_email_codes_expires_at
  ON timetable_email_codes (expires_at);

-- Only the backend's own connection reads or writes these tables.
ALTER TABLE timetable_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE timetable_email_codes ENABLE ROW LEVEL SECURITY;

COMMIT;
