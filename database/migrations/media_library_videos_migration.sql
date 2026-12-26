-- media_library_videos_migration.sql
--
-- Videos in the Media Library.
--
--   media_library_items  a video's length, and its playing copy (H.264 MP4 that
--                        plays everywhere, without the place it was filmed)
--   media_library_jobs   what the media worker (workers/media.js) has to make
--                        for a file. One row per file and job.
--   media-library        the bucket takes files up to 2 GB. The project's own
--                        limit (Storage → Settings) applies as well.
--
-- Additive, no stored data is rewritten, safe to re-run.

BEGIN;

ALTER TABLE media_library_items
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER CHECK (duration_ms >= 0),
  ADD COLUMN IF NOT EXISTS play_path   TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS play_bytes  BIGINT NOT NULL DEFAULT 0 CHECK (play_bytes >= 0);

ALTER TABLE media_library_items DROP CONSTRAINT IF EXISTS media_library_items_kind_check;
ALTER TABLE media_library_items ADD CONSTRAINT media_library_items_kind_check CHECK (kind IN ('photo', 'video', 'pdf', 'document'));

CREATE TABLE IF NOT EXISTS media_library_jobs (
  item_id     UUID NOT NULL REFERENCES media_library_items (item_id) ON DELETE CASCADE,
  job         VARCHAR(10) NOT NULL CHECK (job IN ('video', 'family')),
  state       VARCHAR(10) NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting', 'working', 'done', 'failed')),
  tries       SMALLINT NOT NULL DEFAULT 0,
  -- The worker's run that holds it; a run whose beat stopped has died.
  run_id      UUID,
  beat_at     TIMESTAMPTZ,
  not_before  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- Why it failed, as a code: never a file name.
  reason      VARCHAR(30),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (item_id, job)
);
CREATE INDEX IF NOT EXISTS media_jobs_open_idx ON media_library_jobs (not_before) WHERE state IN ('waiting', 'working');
ALTER TABLE media_library_jobs ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION queue_media_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.media_library_deletions (storage_path, final_after)
  SELECT p, OLD.last_ticket_at + INTERVAL '3 hours'
    FROM unnest(ARRAY[OLD.original_path, OLD.view_path, OLD.thumb_path, OLD.play_path]) AS p
   WHERE p IS NOT NULL
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION count_media_space() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.media_library_settings s SET used_bytes = s.used_bytes + d.bytes
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes) AS bytes FROM new_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes - d.bytes)
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes) AS bytes FROM old_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSE
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes + d.bytes)
      FROM (SELECT n.school, SUM(n.size_bytes + n.view_bytes + n.thumb_bytes + n.play_bytes - o.size_bytes - o.view_bytes - o.thumb_bytes - o.play_bytes) AS bytes
              FROM new_rows n JOIN old_rows o USING (item_id) GROUP BY n.school) d
     WHERE s.school = d.school AND d.bytes <> 0;
  END IF;
  RETURN NULL;
END $$;

DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    UPDATE storage.buckets SET file_size_limit = 2147483648 WHERE id = 'media-library';
  END IF;
END $$;

COMMIT;
