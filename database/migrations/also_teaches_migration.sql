-- ============================================================
-- Admins who also teach (2026-12-07).
--
-- users.also_teaches: an ADMIN account that also teaches (a principal who
-- takes Grade 4 Math). With it on they are "teaching staff", like every
-- TEACHER: they appear in teacher pickers (class lead, co-teacher, homeroom,
-- planner account link) and get their own day, schedule, classes and
-- "My threads" inbox. It grants no permission. Ignored for any other role.
--
-- Backfill: admins who already lead or co-teach an active-year class (not
-- archived), or
-- homeroom an active-year student (only the PLAYGROUND test school has any).
--
-- Additive only. Apply BEFORE the backend that reads users.also_teaches.
-- Safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE users ADD COLUMN IF NOT EXISTS also_teaches BOOLEAN NOT NULL DEFAULT FALSE;

COMMENT ON COLUMN users.also_teaches IS
  'ADMIN accounts only: also teaches, so is teaching staff (teacher pickers, own day/classes/inbox). Grants no permission.';

UPDATE users u
   SET also_teaches = TRUE
 WHERE u.role::text = 'ADMIN'
   AND u.is_archived = FALSE
   AND u.also_teaches = FALSE
   AND (
     EXISTS (SELECT 1
               FROM classes c
               JOIN school_years sy ON sy.school_year_id = c.school_year_id AND sy.is_active = TRUE
              WHERE c.archived_at IS NULL
                AND (c.teacher_id = u.user_id
                 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = u.user_id)))
     OR EXISTS (SELECT 1
                  FROM students s
                  JOIN school_years sy ON sy.school_year_id = s.school_year_id AND sy.is_active = TRUE
                 WHERE s.homeroom_teacher_id = u.user_id AND s.is_archived = FALSE)
   );

COMMIT;
