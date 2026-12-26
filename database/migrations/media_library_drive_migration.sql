-- media_library_drive_migration.sql
--
-- Media Library, the Drive-like part: Undo, "Select all", Recent and Pinned.
--
--   placed_at                 when a file or folder last arrived where it is
--                             (added, moved, restored). "Select all" names a
--                             moment, and what arrived after it is left alone.
--   media_library_changes     what one move, pin, rename or delete changed and
--                             how it was before, so Undo reverses exactly that.
--                             Cleared after two days (services/media/cleanup.js).
--
-- After media_library_migration.sql. Entirely additive and safe to re-run.

BEGIN;

ALTER TABLE media_library_items   ADD COLUMN IF NOT EXISTS placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE media_library_folders ADD COLUMN IF NOT EXISTS placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Recent and Pinned read across folders.
CREATE INDEX IF NOT EXISTS media_items_recent_idx ON media_library_items (school, created_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_pinned_idx ON media_library_items (school, sorted_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL AND pinned;

CREATE TABLE IF NOT EXISTS media_library_changes (
  change_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          public.school NOT NULL,
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  action          VARCHAR(10) NOT NULL CHECK (action IN ('move', 'pin', 'unpin', 'trash', 'rename')),
  -- Only what really changed, side by side with how it was. No foreign keys:
  -- a file erased meanwhile is simply not found again.
  item_ids        UUID[] NOT NULL DEFAULT '{}',
  item_folders    UUID[] NOT NULL DEFAULT '{}',
  folder_ids      UUID[] NOT NULL DEFAULT '{}',
  folder_parents  UUID[] NOT NULL DEFAULT '{}',
  -- move: where to (null is the top level). made_folder: made for this move.
  to_folder       UUID,
  made_folder     UUID,
  -- rename: of the one file or folder.
  old_name        TEXT,
  new_name        TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS media_changes_age_idx ON media_library_changes (created_at);
ALTER TABLE media_library_changes ENABLE ROW LEVEL SECURITY;

COMMIT;
