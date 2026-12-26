-- media_library_sharing_migration.sql
--
-- Media Library sharing: people see only what they own or what has been shared
-- with them (media.manage sees everything).
--
--   media_library_shares    who may see a folder (with everything in it) or a
--                           file, and how much they may do. user_id null is all
--                           staff, later ones too. via 'link': they opened a
--                           link that any staff member may use.
--   media_library_hidden    what someone took off their own Shared with me
--   link_open               any staff member with the link may view it
--
-- Two people may each have a top-level folder of the same name: neither sees
-- the other's. After media_library_drive_migration.sql. Safe to re-run.

BEGIN;

ALTER TABLE media_library_folders ADD COLUMN IF NOT EXISTS link_open BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE media_library_items   ADD COLUMN IF NOT EXISTS link_open BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS media_library_shares (
  share_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      public.school NOT NULL,
  folder_id   UUID REFERENCES media_library_folders(folder_id) ON DELETE CASCADE,
  item_id     UUID REFERENCES media_library_items(item_id) ON DELETE CASCADE,
  user_id     UUID REFERENCES users(user_id) ON DELETE CASCADE,
  level       SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 3), -- 1 view, 2 add, 3 edit
  via         VARCHAR(6) NOT NULL DEFAULT 'person' CHECK (via IN ('person', 'link')),
  shared_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  shared_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (num_nonnulls(folder_id, item_id) = 1),
  CHECK (via = 'person' OR (user_id IS NOT NULL AND level = 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS media_shares_folder_key ON media_library_shares
  (folder_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE folder_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_shares_item_key ON media_library_shares
  (item_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_shares_person_idx ON media_library_shares (school, user_id);

CREATE TABLE IF NOT EXISTS media_library_hidden (
  user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  -- A folder or a file; cleared when it is shared with them again.
  thing_id   UUID NOT NULL,
  hidden_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, thing_id)
);

ALTER TABLE media_library_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_hidden ENABLE ROW LEVEL SECURITY;

DROP INDEX IF EXISTS media_folders_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_in_key ON media_library_folders
  (school, parent_id, lower(name)) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_top_key ON media_library_folders
  (school, created_by, lower(name)) WHERE deleted_at IS NULL AND parent_id IS NULL;

COMMIT;
