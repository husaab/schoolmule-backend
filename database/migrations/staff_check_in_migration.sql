-- ============================================================
-- Staff check-in on the school network (2026-12-14).
--
-- Staff tap Check in / Check out in SchoolMule; the server stamps the time
-- and, once the school has saved a network, refuses a tap that doesn't come
-- from it (the refused try is kept). "Absent" works from anywhere. Opening
-- SchoolMule on the school network notes "seen at school" (history only; it
-- never checks anyone in). teacher_attendance stays the pay record: the
-- first check-in of a day marks it PRESENT, an absence ABSENT.
--
-- Tables:
--   staff_check_in_events         every tap, refused try and office fix (append-only)
--   staff_check_in_networks       the school's networks; none saved = no network check
--   staff_check_in_settings       when staff are expected in, reminders (one row per school)
--   staff_expected_times          one person's own expected time
--   staff_check_in_wifi_free_days days the office said the Wi-Fi isn't needed
--   staff_seen_days               first and last seen on the school network, per day
--   staff_check_in_reminders      which reminders went out, so none goes twice
--
-- Additive only. Apply BEFORE the backend that reads it. Safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

-- Every tap, refused try and office fix. Nothing is ever changed or
-- deleted: an office fix is a new row pointing at the one it replaces
-- (corrects_event_id) or removes (voids). work_date is the Toronto day.
--   network: 'school'      on one of the school's saved networks
--            'waived'      not on it, on a day the office said the Wi-Fi isn't needed
--            'refused'     not on it: the tap was refused (outcome below)
--            'not_checked' absent, an office fix, or a school with no network saved
CREATE TABLE IF NOT EXISTS staff_check_in_events (
  event_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school             public.school NOT NULL,
  user_id            UUID NOT NULL REFERENCES users(user_id),
  work_date          DATE NOT NULL,
  occurred_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action             TEXT NOT NULL CHECK (action IN ('in', 'out', 'absent')),
  outcome            TEXT NOT NULL DEFAULT 'accepted' CHECK (outcome IN ('accepted', 'refused')),
  network            TEXT NOT NULL CHECK (network IN ('school', 'waived', 'refused', 'not_checked')),
  -- The address tested: an exact IPv4 address or an IPv6 /64. Never a full IPv6 address.
  network_key        TEXT,
  source             TEXT NOT NULL CHECK (source IN ('app', 'web', 'office')),
  corrects_event_id  UUID REFERENCES staff_check_in_events(event_id),
  voids              BOOLEAN NOT NULL DEFAULT FALSE,
  -- The office member who made a fix.
  recorded_by        UUID REFERENCES users(user_id),
  -- The staff member's own note (an absence), or the office's reason for a fix.
  note               TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_events_refused CHECK ((outcome = 'refused') = (network = 'refused')),
  CONSTRAINT staff_check_in_events_office CHECK (
    source <> 'office' OR (recorded_by IS NOT NULL AND note IS NOT NULL AND length(btrim(note)) > 0)
  ),
  CONSTRAINT staff_check_in_events_fix CHECK ((corrects_event_id IS NULL AND NOT voids) OR source = 'office'),
  CONSTRAINT staff_check_in_events_void CHECK (NOT voids OR corrects_event_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS staff_check_in_events_day_idx ON staff_check_in_events (school, work_date, user_id, occurred_at);
CREATE INDEX IF NOT EXISTS staff_check_in_events_user_idx ON staff_check_in_events (user_id, work_date);

-- Append-only, in the database and not just in code. TRUNCATE (tests) still works,
-- and so does erasing seeded test accounts (see the function).
CREATE OR REPLACE FUNCTION staff_check_in_events_append_only() RETURNS trigger AS $$
BEGIN
  -- Erasing seeded test accounts (the Playground reset) says so for its own
  -- transaction: SET LOCAL staff_check_in.erase_test_data = 'on'. The app never does.
  IF TG_OP = 'DELETE' AND current_setting('staff_check_in.erase_test_data', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'staff_check_in_events is append-only: add a correcting row instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS staff_check_in_events_no_change ON staff_check_in_events;
CREATE TRIGGER staff_check_in_events_no_change
  BEFORE UPDATE OR DELETE ON staff_check_in_events
  FOR EACH ROW EXECUTE FUNCTION staff_check_in_events_append_only();

-- The school's networks. Saving the first one turns the network check on.
CREATE TABLE IF NOT EXISTS staff_check_in_networks (
  network_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       public.school NOT NULL,
  label        TEXT NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 80),
  network_key  TEXT NOT NULL,
  family       TEXT NOT NULL CHECK (family IN ('v4', 'v6')),
  created_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school, network_key)
);

-- When staff are expected in, and the reminders. No row = the defaults:
-- the school start time from the pay schedule, 10 minutes' grace, a
-- morning reminder, no leaving reminder.
CREATE TABLE IF NOT EXISTS staff_check_in_settings (
  school                 public.school PRIMARY KEY,
  expected_rule          TEXT NOT NULL DEFAULT 'school_start' CHECK (expected_rule IN ('school_start', 'fixed', 'first_class')),
  expected_time          TIME,
  grace_minutes          INT NOT NULL DEFAULT 10 CHECK (grace_minutes BETWEEN 0 AND 120),
  morning_reminder       BOOLEAN NOT NULL DEFAULT TRUE,
  leaving_reminder_time  TIME,
  updated_by             UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_settings_fixed CHECK (expected_rule <> 'fixed' OR expected_time IS NOT NULL)
);

-- One person's own expected time: a set time, or their first class in the
-- published timetable. Overrides the school's rule.
CREATE TABLE IF NOT EXISTS staff_expected_times (
  user_id        UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  school         public.school NOT NULL,
  rule           TEXT NOT NULL CHECK (rule IN ('fixed', 'first_class')),
  expected_time  TIME,
  updated_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_expected_times_fixed CHECK ((rule = 'fixed') = (expected_time IS NOT NULL))
);

-- Days the school Wi-Fi isn't needed to check in (it's down, staff are on a
-- trip): taps are taken from anywhere and marked as such.
CREATE TABLE IF NOT EXISTS staff_check_in_wifi_free_days (
  free_day_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       public.school NOT NULL,
  start_date   DATE NOT NULL,
  end_date     DATE NOT NULL,
  reason       TEXT CHECK (reason IS NULL OR length(reason) <= 200),
  created_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_wifi_free_days_range CHECK (end_date >= start_date AND end_date - start_date <= 31)
);
CREATE INDEX IF NOT EXISTS staff_check_in_wifi_free_days_school_idx ON staff_check_in_wifi_free_days (school, start_date, end_date);

-- First and last seen on the school network (SchoolMule opened there). History only.
CREATE TABLE IF NOT EXISTS staff_seen_days (
  user_id     UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  work_date   DATE NOT NULL,
  school      public.school NOT NULL,
  first_seen  TIMESTAMPTZ NOT NULL,
  last_seen   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, work_date)
);
CREATE INDEX IF NOT EXISTS staff_seen_days_school_idx ON staff_seen_days (school, work_date);

-- One row per reminder sent, so a restart or a second server never sends it twice.
CREATE TABLE IF NOT EXISTS staff_check_in_reminders (
  user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  work_date  DATE NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('morning', 'leaving')),
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, work_date, kind)
);

-- The API reads these with the service connection; nothing reads them
-- through Supabase's public API.
ALTER TABLE staff_check_in_events         ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_networks       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_expected_times          ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_wifi_free_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_seen_days               ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_reminders      ENABLE ROW LEVEL SECURITY;

COMMIT;
