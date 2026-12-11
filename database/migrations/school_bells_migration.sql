-- School bells (2026-12-11). Spec: docs/superpowers/specs/2026-12-11-school-bells-design.md
-- Additive only: new tables nothing else reads. Apply BEFORE the backend
-- that serves /api/bells. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- One row per school, made on the first write. No row = bells on, rev 1.
CREATE TABLE IF NOT EXISTS school_bell_settings (
  school       public.school PRIMARY KEY,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,   -- FALSE: every bell is paused
  rev          BIGINT  NOT NULL DEFAULT 1,      -- bumped by every bell, day, sound or settings write
  updated_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Times are minutes from midnight in the school's time zone.
CREATE TABLE IF NOT EXISTS school_bells (
  bell_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          public.school NOT NULL,
  label           TEXT NOT NULL DEFAULT '' CHECK (char_length(label) <= 60),
  time_min        SMALLINT NOT NULL CHECK (time_min BETWEEN 0 AND 1439),
  days            SMALLINT[] NOT NULL                            -- ISO weekdays, Monday = 1
                    CHECK (cardinality(days) BETWEEN 1 AND 7 AND days <@ ARRAY[1,2,3,4,5,6,7]::SMALLINT[]),
  sound           TEXT NOT NULL DEFAULT 'builtin:bell',          -- 'builtin:<key>' or a school_bell_sounds id
  ring_seconds    SMALLINT CHECK (ring_seconds IS NULL OR ring_seconds IN (5,10,15,20,30,45,60)),  -- NULL: play once
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  from_timetable  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_school_bells_school ON school_bells (school, time_min);

-- One date's own bells. silent: no bells that day; otherwise `bells` is the
-- whole list: [{ "timeMin": 495, "label": "", "sound": "builtin:bell", "ringSeconds": null }]
CREATE TABLE IF NOT EXISTS school_bell_days (
  school      public.school NOT NULL,
  day_date    DATE NOT NULL,
  silent      BOOLEAN NOT NULL DEFAULT FALSE,
  bells       JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(bells) = 'array'),
  note        TEXT CHECK (note IS NULL OR char_length(note) <= 120),
  updated_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school, day_date)
);

-- A school's own sounds; the files are in the private bell-sounds bucket.
CREATE TABLE IF NOT EXISTS school_bell_sounds (
  sound_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        public.school NOT NULL,
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  storage_path  TEXT NOT NULL,                                   -- <SCHOOL>/<sound_id>.<ext>
  mime          TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_school_bell_sounds_school ON school_bell_sounds (school);

-- A tablet or computer by the speakers. Paired with a short code, then known
-- by a random token kept only as a hash; deleting the row revokes it.
CREATE TABLE IF NOT EXISTS school_bell_devices (
  device_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            public.school NOT NULL,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  pair_code_hash    TEXT,                                        -- sha256; cleared when used
  pair_expires_at   TIMESTAMPTZ,
  token_hash        TEXT,                                        -- sha256 of the device token; NULL until paired
  paired_at         TIMESTAMPTZ,
  platform          TEXT,                                        -- 'web' | 'ios' | 'android'
  app_version       TEXT,
  last_seen_at      TIMESTAMPTZ,
  status            JSONB NOT NULL DEFAULT '{}'::jsonb,          -- the device's last report
  first_started_at  TIMESTAMPTZ,                                 -- alerts start once it has run
  command           JSONB,                                       -- { id, kind, sound, ringSeconds, expiresAt, by }
  command_result    JSONB,                                       -- { id, state, at }
  unhealthy_since   TIMESTAMPTZ,
  alert_open        BOOLEAN NOT NULL DEFAULT FALSE,
  last_alert_at     TIMESTAMPTZ,
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_school_bell_devices_school ON school_bell_devices (school);
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_bell_devices_token ON school_bell_devices (token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_bell_devices_code  ON school_bell_devices (pair_code_hash) WHERE pair_code_hash IS NOT NULL;

ALTER TABLE school_bell_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bells         ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_days     ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_sounds   ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_devices  ENABLE ROW LEVEL SECURITY;
COMMIT;
