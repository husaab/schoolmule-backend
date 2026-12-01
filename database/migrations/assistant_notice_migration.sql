-- ============================================================
-- Muley: who has read the AI notice (2026-11-30)
-- ============================================================
-- assistant_notice_acceptances  one row per person, notice view (STAFF for
--                               teachers and admins, PARENT) and notice
--                               version they pressed Continue on. Muley sends
--                               nothing to OpenAI for a person until the row
--                               for their view's current version exists
--                               (middleware/requireNotice.js). Changing the
--                               notice text bumps its version
--                               (services/assistant/notice.js), so everyone
--                               sees it once more. Removed with the account.
--
-- Additive and reversible:
--   DROP TABLE IF EXISTS assistant_notice_acceptances;
-- ============================================================
BEGIN;

CREATE TABLE IF NOT EXISTS assistant_notice_acceptances (
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  view            TEXT NOT NULL CHECK (view IN ('STAFF', 'PARENT')),
  notice_version  INTEGER NOT NULL CHECK (notice_version > 0),
  accepted_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, view, notice_version)
);

-- Read and written only by the API (service role), like the other assistant tables.
ALTER TABLE assistant_notice_acceptances ENABLE ROW LEVEL SECURITY;

COMMIT;
