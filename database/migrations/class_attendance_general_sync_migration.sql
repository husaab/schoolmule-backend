-- class_attendance_general_sync_migration.sql
--
-- General (daily) attendance writes through to class attendance. A save on
-- General Attendance gives each marked student the same mark in every class
-- they are in that day, over whatever the teacher had marked; a later teacher
-- save in a class wins for that class until General Attendance saves that
-- student again; clearing the general mark brings back the teacher's own mark
-- (or blank).
--
--   from_general    the row's status came from General Attendance
--   teacher_status  while from_general: the teacher's own mark underneath, kept
--                   so clearing the general mark can restore it (NULL: none)
--
-- A row that is not from_general is the teacher's own mark and carries no
-- teacher_status. Existing rows are all teachers' marks, so the defaults are
-- right for them. Entirely additive and safe to re-run. Apply it before the
-- backend that reads the new columns deploys; the backend running before
-- that never touches them.

BEGIN;

ALTER TABLE class_attendance
  ADD COLUMN IF NOT EXISTS from_general     BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS teacher_status attendance_status;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'class_attendance_teacher_status_only_general') THEN
    ALTER TABLE class_attendance
      ADD CONSTRAINT class_attendance_teacher_status_only_general CHECK (from_general OR teacher_status IS NULL);
  END IF;
END $$;

-- Clearing a daily mark finds the student's daily-sourced rows by (student, day).
CREATE INDEX IF NOT EXISTS class_attendance_from_general_idx
  ON class_attendance (student_id, attendance_date) WHERE from_general;

-- A daily save finds each student's classes (the primary key leads with class_id).
CREATE INDEX IF NOT EXISTS class_students_student_idx ON class_students (student_id);

COMMIT;
