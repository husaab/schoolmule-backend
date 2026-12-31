-- list_import_migration.sql
--
-- "Bring in your lists": an admin drops in the spreadsheets a school already
-- has, checks what was understood and brings them in. An import can be undone.
--
--   import_batches  one drop of files: a draft until it is applied
--   import_sheets   one sheet of one file: what it is, which column is which
--                   field, and its rows. The rows hold families' details, so
--                   they are cleared after 30 days (services/listImport/
--                   retentionWorker.js); what the import created stays.
--   import_records  what applying a batch created, for undo.
--                   entity_id has no foreign key: it points at three tables, and
--                   the line stays when the record is deleted by hand.
--
-- Safe to run again. Entirely additive. Apply BEFORE the backend that reads it.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE TABLE IF NOT EXISTS import_batches (
  batch_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  school_year_id UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  created_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  -- 'reading': its files are being read, and there is nothing to show yet.
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('reading', 'draft', 'applied', 'undone')),
  -- { files, rows, created, leftOut: { rows, problems }, makeSure, withoutValue, problemCounts, undone: { removed, kept } }
  summary        JSONB NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- What the last check showed (its checkToken). Only that may be brought in; a
  -- change to a sheet clears it.
  checked_as     TEXT,
  -- { sheet_id: { column index: digest of where it went } } at the last check,
  -- to say at the next one which columns have changed since.
  checked_columns JSONB,
  checked_at     TIMESTAMPTZ,
  applied_at     TIMESTAMPTZ,
  undone_at      TIMESTAMPTZ,
  -- Until then its files are being read, or its invitations are going out and it can't be undone.
  -- Past it, whoever was at it has stopped.
  busy_until     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS import_batches_school_idx ON import_batches (school, created_at DESC);
CREATE INDEX IF NOT EXISTS import_batches_created_idx ON import_batches (created_at);
-- A school has one drop at a time, whichever server reads it.
CREATE UNIQUE INDEX IF NOT EXISTS import_batches_reading_idx ON import_batches (school) WHERE status = 'reading';

CREATE TABLE IF NOT EXISTS import_sheets (
  sheet_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id    UUID NOT NULL REFERENCES import_batches(batch_id) ON DELETE CASCADE,
  position    INT NOT NULL,
  file_name   TEXT NOT NULL,
  -- NULL for a .csv, which has no sheets.
  sheet_name  TEXT,
  kind        TEXT NOT NULL CHECK (kind IN ('students', 'staff', 'classes', 'unknown', 'skip')),
  kind_source TEXT NOT NULL CHECK (kind_source IN ('ai', 'rules', 'admin')),
  -- The row of the headings, counted from 1; 0 when the list has none.
  header_row  INT NOT NULL CHECK (header_row >= 0),
  -- Rows with something in them above the headings: they aren't brought in.
  skipped_above INT NOT NULL DEFAULT 0,
  -- [{ index, heading, type, filled, distinct, confidence }], and where they say something: holds, what most
  -- of the cells read as (a grade, a role), and long: true, ten digits or more (services/listImport/profile.js)
  columns     JSONB NOT NULL,
  -- { "0": "name", "3": "motherEmail" }: column index -> field
  mapping     JSONB NOT NULL DEFAULT '{}',
  -- { "grade": { "Gr. 4": "4", "Gr. 9": null } }: text -> value, null for one nobody could read
  value_maps  JSONB NOT NULL DEFAULT '{}',
  -- How a list with the whole name in one column writes those without a comma,
  -- by its heading or the admin's word.
  name_order  TEXT CHECK (name_order IN ('first_last', 'last_first')),
  -- rows[i] is row i + 1 of the file, as text. Cleared 30 days on.
  rows        JSONB,
  -- The first five of them, for the screen: showing a draft reads no list. Emptied with the rows.
  sample      JSONB NOT NULL DEFAULT '[]',
  row_count   INT NOT NULL,
  -- A .csv whose encoding nobody could tell: some names may be misread.
  text_unsure BOOLEAN NOT NULL DEFAULT FALSE,
  -- The model, its tokens and time, or why it wasn't used.
  ai          JSONB NOT NULL DEFAULT '{}',
  UNIQUE (batch_id, position)
);

CREATE TABLE IF NOT EXISTS import_records (
  batch_id  UUID NOT NULL REFERENCES import_batches(batch_id) ON DELETE CASCADE,
  entity    TEXT NOT NULL CHECK (entity IN ('student', 'user', 'class')),
  entity_id UUID NOT NULL,
  -- For a student the ids of the classes they were put in, for a class those of
  -- its students: to tell whether a person has changed that since.
  enrolled  JSONB,
  -- For a staff account: when its invitation was sent from the import.
  invited_at TIMESTAMPTZ,
  PRIMARY KEY (batch_id, entity, entity_id)
);
CREATE INDEX IF NOT EXISTS import_records_entity_idx ON import_records (entity, entity_id);

ALTER TABLE import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_sheets  ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_records ENABLE ROW LEVEL SECURITY;

COMMIT;
