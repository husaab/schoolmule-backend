-- form_files_signatures_migration.sql
--
-- Forms: file upload, tick box and signature fields.
--
--   registration_form_fields.help_text   instructions under a question
--   registration_form_files              one row per file a family uploads. No
--                                        submission_id until the form is sent.
--   registration_form_signatures         what was signed, by whom, when, and the
--                                        exact wording. Never updated.
--   registration_file_deletions          stored files to delete. Filled by a
--                                        trigger, so every way of deleting a
--                                        response or form removes its files.
--   form-files                           a private bucket
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses it;
-- this closes the Data API path).

BEGIN;

ALTER TABLE registration_form_fields DROP CONSTRAINT IF EXISTS registration_form_fields_field_type_check;
ALTER TABLE registration_form_fields ADD CONSTRAINT registration_form_fields_field_type_check
  CHECK (field_type IN ('text','email','phone','date','select','radio','textarea','payment','file','checkbox','signature'));
ALTER TABLE registration_form_fields ADD COLUMN IF NOT EXISTS help_text TEXT;

ALTER TABLE registration_form_submissions ADD COLUMN IF NOT EXISTS answers_edited_at TIMESTAMPTZ;
ALTER TABLE registration_form_submissions ADD COLUMN IF NOT EXISTS answers_edited_by UUID REFERENCES users(user_id) ON DELETE SET NULL;

-- ─── Files ───
CREATE TABLE IF NOT EXISTS registration_form_files (
  file_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  form_id        UUID NOT NULL REFERENCES registration_forms(form_id) ON DELETE CASCADE,
  -- The question it answers. Not a foreign key: the file outlives the question.
  field_id       UUID NOT NULL,
  field_label    TEXT NOT NULL,
  submission_id  UUID REFERENCES registration_form_submissions(submission_id) ON DELETE CASCADE,
  file_name      TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type   TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL CHECK (size_bytes > 0),
  storage_path   TEXT NOT NULL UNIQUE,
  -- SHA-256 of the secret only the uploading browser holds.
  secret_hash    CHAR(64) NOT NULL,
  status         VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploaded')),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  ip_address     INET,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uploaded_at    TIMESTAMPTZ,
  CHECK (submission_id IS NULL OR status = 'uploaded')
);
CREATE INDEX IF NOT EXISTS idx_form_files_submission ON registration_form_files(submission_id) WHERE submission_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_form_files_form ON registration_form_files(form_id);
CREATE INDEX IF NOT EXISTS idx_form_files_unsent ON registration_form_files(created_at) WHERE submission_id IS NULL;

-- ─── Signatures ───
CREATE TABLE IF NOT EXISTS registration_form_signatures (
  signature_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  submission_id  UUID NOT NULL REFERENCES registration_form_submissions(submission_id) ON DELETE CASCADE,
  field_id       UUID NOT NULL,
  field_label    TEXT NOT NULL,
  signer_name    TEXT NOT NULL CHECK (char_length(signer_name) BETWEEN 1 AND 200),
  method         VARCHAR(5) NOT NULL CHECK (method IN ('drawn','typed')),
  -- { width, height, strokes: [[x, y, x, y, …], …] } when drawn.
  drawing        JSONB,
  signed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The form as the family saw it, and what they had answered.
  wording        JSONB NOT NULL,
  wording_hash   CHAR(64) NOT NULL,
  signed_answers JSONB NOT NULL,
  ip_address     INET,
  UNIQUE (submission_id, field_id),
  CHECK ((method = 'drawn') = (drawing IS NOT NULL))
);

CREATE OR REPLACE FUNCTION refuse_form_signature_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'A form signature can never be changed';
END $$;
DROP TRIGGER IF EXISTS trg_form_signature_immutable ON registration_form_signatures;
CREATE TRIGGER trg_form_signature_immutable BEFORE UPDATE ON registration_form_signatures
  FOR EACH ROW EXECUTE FUNCTION refuse_form_signature_change();

-- ─── Stored files to delete ───
CREATE TABLE IF NOT EXISTS registration_file_deletions (
  storage_path  TEXT PRIMARY KEY,
  not_before    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- An upload link lives two hours, so a file removed at once is removed again after this.
  final_after   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_file_deletions_due ON registration_file_deletions(not_before);

CREATE OR REPLACE FUNCTION queue_form_file_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.registration_file_deletions (storage_path, final_after)
  VALUES (OLD.storage_path, OLD.created_at + INTERVAL '3 hours')
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_form_file_deleted ON registration_form_files;
CREATE TRIGGER trg_form_file_deleted AFTER DELETE ON registration_form_files
  FOR EACH ROW EXECUTE FUNCTION queue_form_file_deletion();

ALTER TABLE registration_form_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_form_signatures ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_file_deletions ENABLE ROW LEVEL SECURITY;

-- ─── The private bucket (Supabase only; the test database has no storage schema) ───
-- 50 MB is the most the Free plan allows. On Pro: raise the project's global
-- limit, this number and FORM_UPLOAD_MAX_MB together.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('form-files', 'form-files', false, 52428800)
    ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;
  END IF;
END $$;

COMMIT;
