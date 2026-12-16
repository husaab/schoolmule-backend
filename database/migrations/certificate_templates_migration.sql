-- ============================================================
-- Certificate Templates: a school's own certificate designs for Student
-- Views (Admin Panel → Certificate Templates).
--
--   certificate_templates                 one saved design (a closed set of
--                                         choices: services/certificates/design.js);
--                                         at most one per school is the default
--   student_views.certificate_template_id the template a view's certificates
--                                         print with (NULL = the school's
--                                         default, else the built-in design)
--
-- DEPLOY ORDER: 1) this migration  2) backend  3) frontend. The backend
-- selects student_views.certificate_template_id on every Student View read.
--
-- Additive only and safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS certificate_templates (
  template_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  name        TEXT NOT NULL CONSTRAINT certificate_templates_name_check
                CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  design      JSONB NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE UNIQUE INDEX IF NOT EXISTS certificate_templates_school_name_key
  ON certificate_templates (school, lower(name));

-- One default per school.
CREATE UNIQUE INDEX IF NOT EXISTS certificate_templates_one_default
  ON certificate_templates (school) WHERE is_default;

-- Deleting a template sends its views back to the school's default.
ALTER TABLE student_views
  ADD COLUMN IF NOT EXISTS certificate_template_id UUID
    REFERENCES certificate_templates(template_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS student_views_certificate_template_idx
  ON student_views (certificate_template_id) WHERE certificate_template_id IS NOT NULL;

-- Backend-only, like the report template tables.
ALTER TABLE certificate_templates ENABLE ROW LEVEL SECURITY;

COMMIT;
