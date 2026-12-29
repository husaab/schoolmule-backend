-- Schedule planner v9: Must and Prefer rules, lessons for several classes at
-- once, and lessons that run at the same time.
-- Run this migration against your Supabase PostgreSQL database BEFORE deploying
-- the backend that reads these columns. Safe to re-run.
--
-- class_group_ids: every class a course is for, its own class (class_group_id)
-- first; NULL is a course from before this change, which is for its own class.
-- parallel_group: courses with the same name here run at the same time (Band
-- and Choir for one class, say); NULL is a course on its own.
-- planner_rules: the planner's rules, in the solver's shape: target and params
-- as JSON with planner ids (teacherIds, classGroupIds, courseIds, roomIds).
-- planner_schedule_sessions.class_group_ids / class_group_names: a published
-- combined lesson's classes (owner first), with their names as they were at
-- publish; NULL for a lesson for one class. Still one row per lesson, so what
-- counts a teacher's lessons counts it once.

BEGIN;

ALTER TABLE planner_courses
  ADD COLUMN IF NOT EXISTS class_group_ids UUID[],
  ADD COLUMN IF NOT EXISTS parallel_group VARCHAR(100);

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_class_group_ids_owner_first') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_class_group_ids_owner_first
      CHECK (class_group_ids IS NULL OR class_group_ids[1] = class_group_id);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_parallel_group_not_blank') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_parallel_group_not_blank
      CHECK (parallel_group IS NULL OR btrim(parallel_group) <> '');
  END IF;
END $$;

ALTER TABLE planner_schedule_sessions
  ADD COLUMN IF NOT EXISTS class_group_ids UUID[],
  ADD COLUMN IF NOT EXISTS class_group_names TEXT[];

CREATE TABLE IF NOT EXISTS planner_rules (
  rule_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  school_id      UUID REFERENCES schools(school_id),
  school_year_id UUID NOT NULL REFERENCES school_years(school_year_id),
  -- Every kind a timetable setup has; the planner's own form offers all but avoid_after.
  kind           VARCHAR(32) NOT NULL
    CHECK (kind IN ('window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order', 'avoid_after')),
  strength       VARCHAR(8) NOT NULL CHECK (strength IN ('must', 'prefer')),
  -- Prefer only; NULL is the default weight.
  weight         SMALLINT CHECK (weight IS NULL OR weight >= 1),
  target         JSONB NOT NULL DEFAULT '{}'::jsonb,
  params         JSONB NOT NULL DEFAULT '{}'::jsonb,
  -- Where a rule came from (the sentence it was read from); NULL for rules made in the app.
  source         JSONB,
  text           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_planner_rules_school ON planner_rules (school, school_year_id);

-- Only the backend's own connection reads or writes this table.
ALTER TABLE planner_rules ENABLE ROW LEVEL SECURITY;

COMMIT;
