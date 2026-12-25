-- media_library_migration.sql
--
-- Media Library: a shared photo and file drive for each school's staff.
--
--   media_library_settings    on or off, the storage limit and the space used,
--                             per school. No row means off.
--   media_library_folders     the folder tree
--   media_library_items       one row per file: up to three stored objects (the
--                             untouched original, a screen copy, a thumbnail)
--   media_library_deletions   stored objects to erase. Filled by a trigger, so
--                             every way of deleting an item removes its objects.
--   media_library_downloads   estimated bytes downloaded, per school and month
--   media-library             a private bucket
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses it;
-- this closes the Data API path).

BEGIN;

CREATE TABLE IF NOT EXISTS media_library_settings (
  school       public.school PRIMARY KEY,
  enabled      BOOLEAN NOT NULL DEFAULT FALSE,
  limit_bytes  BIGINT NOT NULL DEFAULT 53687091200 CHECK (limit_bytes > 0), -- 50 GB
  -- Originals, copies, uploads under way and trash. Kept by trg_media_item_space.
  used_bytes   BIGINT NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Folders ───
CREATE TABLE IF NOT EXISTS media_library_folders (
  folder_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      public.school NOT NULL,
  parent_id   UUID,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ,
  deleted_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  -- The folder this one went to the trash with; null when it was deleted itself.
  trash_root  UUID,
  UNIQUE (school, folder_id),
  CHECK (parent_id IS DISTINCT FROM folder_id),
  -- (school, …): a folder can never sit in another school's folder.
  FOREIGN KEY (school, parent_id) REFERENCES media_library_folders (school, folder_id) ON DELETE SET NULL (parent_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_key ON media_library_folders
  (school, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_folders_parent_idx ON media_library_folders (school, parent_id);
CREATE INDEX IF NOT EXISTS media_folders_trash_idx ON media_library_folders (deleted_at) WHERE deleted_at IS NOT NULL;

-- ─── Files ───
CREATE TABLE IF NOT EXISTS media_library_items (
  item_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           public.school NOT NULL,
  folder_id        UUID,
  uploaded_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  -- Made up by the device for one picked file: asking again gives the same row.
  client_key       UUID NOT NULL,
  status           VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready')),
  kind             VARCHAR(10) NOT NULL CHECK (kind IN ('photo', 'pdf', 'document')),
  file_name        TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type     TEXT NOT NULL,
  width            INTEGER,
  height           INTEGER,
  original_path    TEXT NOT NULL UNIQUE,
  size_bytes       BIGINT NOT NULL CHECK (size_bytes > 0),
  view_path        TEXT UNIQUE,
  view_bytes       BIGINT NOT NULL DEFAULT 0 CHECK (view_bytes >= 0),
  thumb_path       TEXT UNIQUE,
  thumb_bytes      BIGINT NOT NULL DEFAULT 0 CHECK (thumb_bytes >= 0),
  -- Read links, kept so a browser sees the same address and uses its cache.
  thumb_link       TEXT,
  thumb_link_until TIMESTAMPTZ,
  view_link        TEXT,
  view_link_until  TIMESTAMPTZ,
  caption          TEXT CHECK (char_length(caption) BETWEEN 1 AND 500),
  -- The clock where the photo was taken, and that clock's offset when known.
  taken_at         TIMESTAMP,
  taken_offset     SMALLINT CHECK (taken_offset BETWEEN -840 AND 840),
  taken_source     VARCHAR(6) CHECK (taken_source IN ('photo', 'manual')),
  -- taken_at, or the time it was added on the school's clock.
  sorted_at        TIMESTAMP NOT NULL,
  pinned           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_ticket_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMPTZ,
  deleted_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  trash_root       UUID,
  UNIQUE (uploaded_by, client_key),
  CHECK ((taken_at IS NULL) = (taken_source IS NULL)),
  FOREIGN KEY (school, folder_id) REFERENCES media_library_folders (school, folder_id) ON DELETE SET NULL (folder_id)
);
CREATE INDEX IF NOT EXISTS media_items_taken_idx ON media_library_items (school, folder_id, pinned, sorted_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_added_idx ON media_library_items (school, folder_id, pinned, created_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_name_idx  ON media_library_items (school, folder_id, pinned, lower(file_name), item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_size_idx  ON media_library_items (school, folder_id, pinned, size_bytes, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_person_idx ON media_library_items (uploaded_by, school) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_folder_idx ON media_library_items (folder_id);
CREATE INDEX IF NOT EXISTS media_items_trash_idx ON media_library_items (school, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_items_pending_idx ON media_library_items (last_ticket_at) WHERE status = 'pending';

-- ─── Stored objects to erase ───
CREATE TABLE IF NOT EXISTS media_library_deletions (
  storage_path  TEXT PRIMARY KEY,
  not_before    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- An upload link lives two hours, so an object removed before that is removed again after it.
  final_after   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS media_deletions_due_idx ON media_library_deletions (not_before);

CREATE OR REPLACE FUNCTION queue_media_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.media_library_deletions (storage_path, final_after)
  SELECT p, OLD.last_ticket_at + INTERVAL '3 hours'
    FROM unnest(ARRAY[OLD.original_path, OLD.view_path, OLD.thumb_path]) AS p
   WHERE p IS NOT NULL
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_media_item_deleted ON media_library_items;
CREATE TRIGGER trg_media_item_deleted AFTER DELETE ON media_library_items
  FOR EACH ROW EXECUTE FUNCTION queue_media_deletion();

-- The space used follows the rows: one statement-level update per change.
CREATE OR REPLACE FUNCTION count_media_space() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.media_library_settings s SET used_bytes = s.used_bytes + d.bytes
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes) AS bytes FROM new_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes - d.bytes)
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes) AS bytes FROM old_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSE
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes + d.bytes)
      FROM (SELECT n.school, SUM(n.size_bytes + n.view_bytes + n.thumb_bytes - o.size_bytes - o.view_bytes - o.thumb_bytes) AS bytes
              FROM new_rows n JOIN old_rows o USING (item_id) GROUP BY n.school) d
     WHERE s.school = d.school AND d.bytes <> 0;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_media_space_insert ON media_library_items;
CREATE TRIGGER trg_media_space_insert AFTER INSERT ON media_library_items
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();
DROP TRIGGER IF EXISTS trg_media_space_delete ON media_library_items;
CREATE TRIGGER trg_media_space_delete AFTER DELETE ON media_library_items
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();
DROP TRIGGER IF EXISTS trg_media_space_update ON media_library_items;
CREATE TRIGGER trg_media_space_update AFTER UPDATE ON media_library_items
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();

-- ─── Estimated downloads ───
CREATE TABLE IF NOT EXISTS media_library_downloads (
  school  public.school NOT NULL,
  month   DATE NOT NULL,
  bytes   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (school, month)
);

ALTER TABLE media_library_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_downloads ENABLE ROW LEVEL SECURITY;

-- Every school off, except the test school.
INSERT INTO media_library_settings (school, enabled)
SELECT school_code, TRUE FROM schools WHERE school_code::text = 'PLAYGROUND'
ON CONFLICT (school) DO NOTHING;

-- ─── The private bucket (Supabase only; the test database has no storage schema) ───
-- 100 MB a file. The project's own limit (Storage → Settings) applies too: 50 MB
-- at most on Free. Raise that one, this one and MEDIA_LIBRARY_MAX_MB together.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('media-library', 'media-library', false, 104857600)
    ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;
  END IF;
END $$;

COMMIT;
