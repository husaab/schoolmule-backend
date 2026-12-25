-- attendance_reasons_migration.sql
--
-- Why a student was absent or late, and a note for staff.
--
--   attendance_reasons                    a school's own list; each is excused or not.
--                                         retired_at: no longer offered, still shown
--                                         on the days that used it.
--   general_attendance.reason_id, note    on an Absent or Late mark only
--   class_attendance.reason_id, note      the same, on the class's mark
--   class_attendance.teacher_reason_id,   while from_general: what belongs to the
--     teacher_note                        teacher's own mark underneath (teacher_status)
--
-- The foreign keys have no ON DELETE: a reason in use can't be deleted.
-- Every school has the default list; a new school gets it from a trigger.
-- Entirely additive and safe to re-run. Apply it before the backend that reads
-- the new columns deploys; the backend before that never touches them.

BEGIN;

CREATE TABLE IF NOT EXISTS attendance_reasons (
  reason_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school     public.school NOT NULL,
  label      TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 60),
  excused    BOOLEAN NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  retired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS attendance_reasons_label_key ON attendance_reasons (school, lower(btrim(label)));
ALTER TABLE attendance_reasons ENABLE ROW LEVEL SECURITY;

ALTER TABLE general_attendance
  ADD COLUMN IF NOT EXISTS reason_id UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS note      TEXT;
ALTER TABLE class_attendance
  ADD COLUMN IF NOT EXISTS reason_id         UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS note              TEXT,
  ADD COLUMN IF NOT EXISTS teacher_reason_id UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS teacher_note      TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'general_attendance_reason_only_away') THEN
    ALTER TABLE general_attendance ADD CONSTRAINT general_attendance_reason_only_away
      CHECK ((reason_id IS NULL AND note IS NULL) OR COALESCE(status IN ('ABSENT', 'LATE'), FALSE));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'class_attendance_reason_only_away') THEN
    ALTER TABLE class_attendance ADD CONSTRAINT class_attendance_reason_only_away
      CHECK ((reason_id IS NULL AND note IS NULL) OR COALESCE(status IN ('ABSENT', 'LATE'), FALSE));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'class_attendance_teacher_reason_only_away') THEN
    ALTER TABLE class_attendance ADD CONSTRAINT class_attendance_teacher_reason_only_away
      CHECK ((teacher_reason_id IS NULL AND teacher_note IS NULL)
             OR (from_general AND COALESCE(teacher_status IN ('ABSENT', 'LATE'), FALSE)));
  END IF;
END $$;

-- Whether a reason is in use, and the days that carry one.
CREATE INDEX IF NOT EXISTS general_attendance_reason_idx ON general_attendance (reason_id) WHERE reason_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS class_attendance_reason_idx ON class_attendance (reason_id) WHERE reason_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS class_attendance_teacher_reason_idx ON class_attendance (teacher_reason_id) WHERE teacher_reason_id IS NOT NULL;

-- ─── The default list ───
CREATE OR REPLACE FUNCTION add_default_attendance_reasons() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.attendance_reasons (school, label, excused, sort_order)
  SELECT NEW.school_code, d.label, d.excused, d.n
    FROM (VALUES (0, 'Sick', TRUE), (1, 'Medical appointment', TRUE), (2, 'Family reason', TRUE),
                 (3, 'Religious holiday', TRUE), (4, 'Travel', FALSE), (5, 'Weather or transport', TRUE),
                 (6, 'Other', FALSE), (7, 'Unexplained', FALSE)) AS d(n, label, excused)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_school_attendance_reasons ON schools;
CREATE TRIGGER trg_school_attendance_reasons AFTER INSERT ON schools
  FOR EACH ROW EXECUTE FUNCTION add_default_attendance_reasons();

-- The schools already here, once: a school with a list keeps it as it is.
INSERT INTO attendance_reasons (school, label, excused, sort_order)
SELECT s.school_code, d.label, d.excused, d.n
  FROM schools s
 CROSS JOIN (VALUES (0, 'Sick', TRUE), (1, 'Medical appointment', TRUE), (2, 'Family reason', TRUE),
                    (3, 'Religious holiday', TRUE), (4, 'Travel', FALSE), (5, 'Weather or transport', TRUE),
                    (6, 'Other', FALSE), (7, 'Unexplained', FALSE)) AS d(n, label, excused)
 WHERE NOT EXISTS (SELECT 1 FROM attendance_reasons r WHERE r.school = s.school_code)
ON CONFLICT DO NOTHING;

COMMIT;
