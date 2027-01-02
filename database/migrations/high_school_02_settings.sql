-- High school, part 1b: each school's switch, and its right to grant credits.
--
--   school_secondary_settings  one row per school that has touched the switch.
--                              No row = JK to Grade 8, as before.
--   school_credit_authority    the periods a school could grant Ontario
--                              credits. Only SchoolMule writes it (Observe).
--                              A period is ended, never deleted: credits
--                              earned during it stay valid.
--
-- Also lets Grades 9 to 12 into the five places that list the grades. Each
-- check only gets wider, so no existing row can fail it.
--
-- Additive only and safe to re-run. Run high_school_01_grades.sql first.
BEGIN;

CREATE TABLE IF NOT EXISTS school_secondary_settings (
  school                  school PRIMARY KEY,
  enabled                 BOOLEAN NOT NULL DEFAULT FALSE,
  top_grade               TEXT NOT NULL DEFAULT '12' CHECK (top_grade IN ('9','10','11','12')),
  ministry_school_number  TEXT,
  board_name              TEXT,
  board_number            TEXT,
  -- When a family sees a final mark and its credit: its report card was emailed, the mark is locked, or never.
  families_see            TEXT NOT NULL DEFAULT 'emailed' CHECK (families_see IN ('emailed', 'locked', 'never')),
  -- The school asked SchoolMule to confirm it can grant credits.
  credit_requested_at     TIMESTAMPTZ,
  credit_requested_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  enabled_at              TIMESTAMPTZ,
  enabled_by              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by              UUID REFERENCES users(user_id) ON DELETE SET NULL
);
ALTER TABLE school_secondary_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS school_credit_authority (
  authority_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  granted_on    DATE NOT NULL,
  ended_on      DATE CHECK (ended_on >= granted_on),
  note          TEXT,
  confirmed_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_by      UUID REFERENCES users(user_id) ON DELETE SET NULL
);
ALTER TABLE school_credit_authority ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_school_credit_authority_school ON school_credit_authority (school, granted_on DESC);
-- At most one open period per school.
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_credit_authority_open ON school_credit_authority (school) WHERE ended_on IS NULL;

ALTER TABLE school_classroom_settings
  DROP CONSTRAINT IF EXISTS school_classroom_settings_login_from_grade_check,
  DROP CONSTRAINT IF EXISTS school_classroom_settings_qr_until_grade_check,
  DROP CONSTRAINT IF EXISTS school_classroom_settings_student_email_from_grade_check,
  ADD CONSTRAINT school_classroom_settings_login_from_grade_check
    CHECK (login_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12')),
  ADD CONSTRAINT school_classroom_settings_qr_until_grade_check
    CHECK (qr_until_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12')),
  ADD CONSTRAINT school_classroom_settings_student_email_from_grade_check
    CHECK (student_email_from_grade IS NULL OR student_email_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12'));

ALTER TABLE student_account_requests
  DROP CONSTRAINT IF EXISTS student_account_requests_grade_check,
  ADD CONSTRAINT student_account_requests_grade_check
    CHECK (grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12'));

ALTER TABLE report_template_assignments
  DROP CONSTRAINT IF EXISTS report_template_assignments_grades_check,
  ADD CONSTRAINT report_template_assignments_grades_check
    CHECK (grades IS NULL OR grades <@ ARRAY['JK','SK','1','2','3','4','5','6','7','8','9','10','11','12']::TEXT[]);

COMMIT;
