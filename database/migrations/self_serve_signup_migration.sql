-- self_serve_signup_migration.sql
--
-- A principal creates their own school from the website (/start), free for 30 days.
--
--   schools             how each school was made, whether it is suspended, when
--                       its trial ends, who made it, and what its founder told
--                       us. Every school there today keeps origin 'founder' and
--                       status 'active', so nothing changes for it.
--   school_signups      one row per sign-up: the address being proved, its code
--                       (only a hash), and the school it became. All sign-up
--                       limits are counted from it.
--   school_email_daily  queued emails a school sent, and people it invited,
--                       each Toronto day, for the daily caps on trial schools.
--   owner_notices       what SchoolMule's owner was told about sign-ups, so
--                       each piece of news goes out once a day at most and only
--                       so many an hour.
--
-- schools.created_by_user_id has no foreign key: the school outlives its
-- founder's account.
--
-- Safe to run again. Entirely additive. Apply BEFORE the backend that reads it.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS origin                TEXT NOT NULL DEFAULT 'founder',
  ADD COLUMN IF NOT EXISTS status                TEXT NOT NULL DEFAULT 'active',
  ADD COLUMN IF NOT EXISTS suspended_at          TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS suspended_reason      TEXT,
  ADD COLUMN IF NOT EXISTS trial_ends_at         TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS created_by_user_id    UUID,
  ADD COLUMN IF NOT EXISTS size_band             TEXT,
  ADD COLUMN IF NOT EXISTS grades_offered        TEXT[],
  ADD COLUMN IF NOT EXISTS setup_dismissed_at    TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS signup_link_shared_at TIMESTAMPTZ;

ALTER TABLE schools
  DROP CONSTRAINT IF EXISTS schools_origin_check,
  DROP CONSTRAINT IF EXISTS schools_status_check,
  DROP CONSTRAINT IF EXISTS schools_size_band_check;
ALTER TABLE schools
  ADD CONSTRAINT schools_origin_check CHECK (origin IN ('founder', 'self_serve')),
  ADD CONSTRAINT schools_status_check CHECK (status IN ('active', 'suspended')),
  ADD CONSTRAINT schools_size_band_check CHECK (size_band IS NULL OR size_band IN ('under_50', '50_150', '150_300', 'over_300'));

CREATE TABLE IF NOT EXISTS school_signups (
  signup_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  -- Always lower case.
  email             TEXT NOT NULL,
  full_name         TEXT NOT NULL,
  method            TEXT NOT NULL CHECK (method IN ('code', 'google')),
  google_sub        TEXT,
  -- HMAC-SHA256 of the 6-digit code, hex. The code itself is never stored.
  code_hash         TEXT,
  code_expires_at   TIMESTAMPTZ,
  code_attempts     INT NOT NULL DEFAULT 0,
  code_sends        INT NOT NULL DEFAULT 0,
  last_sent_at      TIMESTAMPTZ,
  -- The address already had an account, so no code was sent.
  has_account       BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at       TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  school_code       TEXT,
  ip                TEXT,
  user_agent        TEXT,
  terms_accepted_at TIMESTAMPTZ,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS school_signups_email_idx ON school_signups (email, created_at);
CREATE INDEX IF NOT EXISTS school_signups_ip_idx ON school_signups (ip, created_at);
CREATE INDEX IF NOT EXISTS school_signups_created_idx ON school_signups (created_at);
ALTER TABLE school_signups ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS school_email_daily (
  school TEXT NOT NULL,
  -- The Toronto day.
  day    DATE NOT NULL,
  sent   INT NOT NULL DEFAULT 0,
  PRIMARY KEY (school, day)
);
ALTER TABLE school_email_daily ADD COLUMN IF NOT EXISTS invites INT NOT NULL DEFAULT 0;
ALTER TABLE school_email_daily ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS owner_notices (
  kind    TEXT NOT NULL,
  -- The Toronto day.
  day     DATE NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (kind, day)
);
ALTER TABLE owner_notices ENABLE ROW LEVEL SECURITY;

COMMIT;
