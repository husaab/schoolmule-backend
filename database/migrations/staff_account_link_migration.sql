-- ============================================================
-- Staff directory entries linked to staff accounts (2026-12-01).
--
-- staff.user_id: the teacher or admin account a directory entry follows.
-- A linked entry shows the account's name, email, this year's classes and
-- homeroom, read live (services/staffDirectory.js); the office keeps only
-- the role (NULL = worked out from the account), phone, preferred contact
-- and hours. The account's own phone is never copied (office-only).
-- full_name, email, teaching_assignments and homeroom_grade still hold the
-- values from the last link or unlink, so an entry whose account is deleted
-- (ON DELETE SET NULL) keeps what it last showed.
--
-- One entry per account per school. Additive only. Apply BEFORE the backend
-- that reads staff.user_id. Safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE staff ADD COLUMN IF NOT EXISTS user_id UUID;

DO $$
BEGIN
  ALTER TABLE staff ADD CONSTRAINT staff_user_id_fkey
    FOREIGN KEY (user_id) REFERENCES users(user_id) ON DELETE SET NULL;
EXCEPTION WHEN duplicate_object THEN NULL;
END $$;

CREATE UNIQUE INDEX IF NOT EXISTS staff_school_user_key ON staff (school, user_id) WHERE user_id IS NOT NULL;

COMMIT;
