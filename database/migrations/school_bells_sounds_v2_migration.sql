-- School bell sounds v2 (2026-12-17): a sound's length, the part of it that
-- plays, and files up to 20 MB (a 4-minute athan). Additive only: new
-- nullable columns. Apply BEFORE the backend that reads them. Safe to re-run.
BEGIN;
SET LOCAL lock_timeout = '5s';

-- duration_ms: the file's length as the uploader's browser measured it (NULL
-- for older sounds). start_ms / end_ms: the part that plays; NULL start = the
-- file's start, NULL end = its end.
ALTER TABLE school_bell_sounds
  ADD COLUMN IF NOT EXISTS duration_ms INTEGER,
  ADD COLUMN IF NOT EXISTS start_ms    INTEGER,
  ADD COLUMN IF NOT EXISTS end_ms      INTEGER;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_bell_sounds_duration_check') THEN
    ALTER TABLE school_bell_sounds ADD CONSTRAINT school_bell_sounds_duration_check
      CHECK (duration_ms IS NULL OR duration_ms > 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_bell_sounds_start_check') THEN
    ALTER TABLE school_bell_sounds ADD CONSTRAINT school_bell_sounds_start_check
      CHECK (start_ms IS NULL OR start_ms >= 0);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'school_bell_sounds_range_check') THEN
    ALTER TABLE school_bell_sounds ADD CONSTRAINT school_bell_sounds_range_check
      CHECK (end_ms IS NULL OR end_ms > COALESCE(start_ms, 0));
  END IF;
END $$;

-- The bucket was made with a 2 MB limit (school_bells_bucket.sql).
UPDATE storage.buckets SET file_size_limit = 20971520 WHERE id = 'bell-sounds';
COMMIT;
