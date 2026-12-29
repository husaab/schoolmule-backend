-- Timetable bridge: the Schedule Planner read and saved as a timetable setup
-- (GET /api/schedule-planner/setup, POST /apply-setup), and a free timetable
-- workspace brought into a school's planner from Observe.
-- Run this migration against your Supabase PostgreSQL database BEFORE deploying
-- the backend that reads these columns. Safe to re-run.
--
-- planner_teachers.role: what the teacher does ("French"), as a setup says it.
-- planner_teachers.max_lessons_per_day / max_lessons_per_week: a person's own
--   limits on lessons, as a setup says them (an always-kept rule at generate).
-- planner_fixed_blocks.break_key: the break's id in a setup. Breaks with one
--   id are one break across the week ("Lunch" Monday to Thursday), which a
--   rule such as "not right after lunch" names. NULL: the block's own id, or
--   that of the first block with the same name.
-- planner_day_templates.label: the day's name in a setup; NULL is the weekday.
-- planner_courses: a setup may ask for more than 20 lessons a week (a
--   play-based kindergarten day), so the caps go up to a setup's own cap.
-- planner_setup_backups: the planner's setup as it was before something
--   replaced it (an import from the free generator), kept to put it back.

BEGIN;

ALTER TABLE planner_teachers
  ADD COLUMN IF NOT EXISTS role TEXT,
  ADD COLUMN IF NOT EXISTS max_lessons_per_day INTEGER
    CHECK (max_lessons_per_day IS NULL OR max_lessons_per_day >= 1),
  ADD COLUMN IF NOT EXISTS max_lessons_per_week INTEGER
    CHECK (max_lessons_per_week IS NULL OR max_lessons_per_week >= 1);

ALTER TABLE planner_fixed_blocks
  ADD COLUMN IF NOT EXISTS break_key TEXT;

ALTER TABLE planner_day_templates
  ADD COLUMN IF NOT EXISTS label TEXT;

DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'planner_courses'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%sessions_per_week <= 20)%'
        OR pg_get_constraintdef(oid) LIKE '%max_per_day <= 20)%')
  LOOP
    EXECUTE format('ALTER TABLE planner_courses DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_sessions_per_week_range') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_sessions_per_week_range
      CHECK (sessions_per_week BETWEEN 1 AND 2000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_max_per_day_range') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_max_per_day_range
      CHECK (max_per_day BETWEEN 1 AND 2000);
  END IF;
END $$;

CREATE TABLE IF NOT EXISTS planner_setup_backups (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  school_year_id UUID NOT NULL REFERENCES school_years(school_year_id),
  setup          JSONB NOT NULL,
  reason         TEXT NOT NULL,
  created_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_planner_setup_backups_year
  ON planner_setup_backups (school, school_year_id, created_at DESC);

-- Only the backend's own connection reads or writes this table.
ALTER TABLE planner_setup_backups ENABLE ROW LEVEL SECURITY;

COMMIT;
