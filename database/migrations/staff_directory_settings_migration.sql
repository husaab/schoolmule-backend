-- ============================================================
-- Who can see the staff directory (2026-12-01).
--
-- staff_directory_settings: one row per school. visible_to_families = false
-- keeps the directory for staff only: parents (and staff in their parent
-- view) get 403 DIRECTORY_HIDDEN from GET /api/staff and lose the menu item.
-- No row means families see it, as before. Students never could (the
-- student API fence). Set in Admin Panel → Staff Directory (needs `users`).
--
-- Additive only. Apply BEFORE the backend that reads it. Safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS staff_directory_settings (
  school               public.school PRIMARY KEY,
  visible_to_families  BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- The API reads it with the service connection; nothing reads it through
-- Supabase's public API.
ALTER TABLE staff_directory_settings ENABLE ROW LEVEL SECURITY;

COMMIT;
