-- media_library_families_migration.sql
--
-- Albums: a Media Library folder shared with families.
--
--   media_library_settings   families_enabled, a school's own switch for this
--   media_library_albums     one row per folder that was ever shared with
--                            families: title, message, cover, who sees it.
--                            stopped_at: not shared (any more).
--   media_library_album_items  what staff decided about a photo or video in an
--                            album. No row, or one from before it last arrived
--                            in the album, means it waits for review.
--   media_library_items      family_*: the copy of a photo that families
--                            download, without place or camera details
--   notification_prefs       photo_albums: a parent's own switch for the email
--
-- After media_library_videos_migration.sql. Additive, safe to re-run.

BEGIN;

ALTER TABLE media_library_settings  ADD COLUMN IF NOT EXISTS families_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE media_library_downloads ADD COLUMN IF NOT EXISTS family_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE notification_prefs      ADD COLUMN IF NOT EXISTS photo_albums BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE media_library_items
  ADD COLUMN IF NOT EXISTS family_path  TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS family_bytes BIGINT NOT NULL DEFAULT 0 CHECK (family_bytes >= 0);

CREATE TABLE IF NOT EXISTS media_library_albums (
  album_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           public.school NOT NULL,
  school_year_id   UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  folder_id        UUID NOT NULL UNIQUE REFERENCES media_library_folders(folder_id) ON DELETE CASCADE,
  with_subfolders  BOOLEAN NOT NULL DEFAULT FALSE,
  title            VARCHAR(120) NOT NULL,
  message          VARCHAR(1000),
  cover_item_id    UUID REFERENCES media_library_items(item_id) ON DELETE SET NULL,
  scope            VARCHAR(6) NOT NULL CHECK (scope IN ('school', 'grade', 'class')),
  grades           TEXT[] NOT NULL DEFAULT '{}',
  class_ids        UUID[] NOT NULL DEFAULT '{}',
  shared_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  shared_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stopped_at       TIMESTAMPTZ,
  -- Rises each time it is shared again after a stop: families hear of it once each time.
  share_no         INTEGER NOT NULL DEFAULT 1,
  -- Families are told once the copies are ready: asked at tell_asked_at, done at told_at.
  tell_asked_at    TIMESTAMPTZ,
  tell_kind        VARCHAR(4) CHECK (tell_kind IN ('new', 'more')),
  told_at          TIMESTAMPTZ,
  CHECK (scope <> 'grade' OR cardinality(grades) > 0),
  CHECK (scope <> 'class' OR cardinality(class_ids) > 0)
);
CREATE INDEX IF NOT EXISTS media_albums_school_idx ON media_library_albums (school) WHERE stopped_at IS NULL;

CREATE TABLE IF NOT EXISTS media_library_album_items (
  album_id    UUID NOT NULL REFERENCES media_library_albums(album_id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES media_library_items(item_id) ON DELETE CASCADE,
  state       VARCHAR(6) NOT NULL CHECK (state IN ('shown', 'hidden')),
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  decided_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  PRIMARY KEY (album_id, item_id)
);
CREATE INDEX IF NOT EXISTS media_album_items_item_idx ON media_library_album_items (item_id);

ALTER TABLE media_library_albums ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_album_items ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION queue_media_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.media_library_deletions (storage_path, final_after)
  SELECT p, OLD.last_ticket_at + INTERVAL '3 hours'
    FROM unnest(ARRAY[OLD.original_path, OLD.view_path, OLD.thumb_path, OLD.play_path, OLD.family_path]) AS p
   WHERE p IS NOT NULL
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION count_media_space() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.media_library_settings s SET used_bytes = s.used_bytes + d.bytes
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes + family_bytes) AS bytes FROM new_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes - d.bytes)
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes + family_bytes) AS bytes FROM old_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSE
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes + d.bytes)
      FROM (SELECT n.school, SUM(n.size_bytes + n.view_bytes + n.thumb_bytes + n.play_bytes + n.family_bytes
                               - o.size_bytes - o.view_bytes - o.thumb_bytes - o.play_bytes - o.family_bytes) AS bytes
              FROM new_rows n JOIN old_rows o USING (item_id) GROUP BY n.school) d
     WHERE s.school = d.school AND d.bytes <> 0;
  END IF;
  RETURN NULL;
END $$;

COMMIT;
