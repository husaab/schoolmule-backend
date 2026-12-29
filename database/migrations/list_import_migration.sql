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
--   import_records  what applying a batch created or filled in, for undo.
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
  status         TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'applied', 'undone', 'failed')),
  -- { files, rows, created, filled, fills, fillsTotal, leftOut: { rows, problems }, undone: { removed, kept } }
  summary        JSONB NOT NULL DEFAULT '{}',
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- What the last check showed (its checkToken). Only that may be brought in; a
  -- change to a sheet clears it.
  checked_as     TEXT,
  checked_at     TIMESTAMPTZ,
  applied_at     TIMESTAMPTZ,
  undone_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS import_batches_school_idx ON import_batches (school, created_at DESC);
CREATE INDEX IF NOT EXISTS import_batches_created_idx ON import_batches (created_at);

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
  -- [{ index, heading, type, filled, distinct, confidence, holds?, long? }]
  columns     JSONB NOT NULL,
  -- { "0": "name", "3": "motherEmail" }: column index -> field
  mapping     JSONB NOT NULL DEFAULT '{}',
  -- { "grade": { "Gr. 4": "4", "Gr. 9": null } }: text -> value, null for one nobody could read
  value_maps  JSONB NOT NULL DEFAULT '{}',
  -- How a student list with the whole name in one column writes it. A hint for
  -- finding who is here already; names come in as they are.
  name_order  TEXT CHECK (name_order IN ('first_last', 'last_first')),
  -- rows[i] is row i + 1 of the file, as text. Cleared 30 days on.
  rows        JSONB,
  row_count   INT NOT NULL,
  -- The model, its tokens and time, or why it wasn't used.
  ai          JSONB NOT NULL DEFAULT '{}',
  UNIQUE (batch_id, position)
);

CREATE TABLE IF NOT EXISTS import_records (
  batch_id  UUID NOT NULL REFERENCES import_batches(batch_id) ON DELETE CASCADE,
  entity    TEXT NOT NULL CHECK (entity IN ('student', 'user', 'class')),
  entity_id UUID NOT NULL,
  action    TEXT NOT NULL CHECK (action IN ('created', 'filled')),
  -- For 'filled': { field: { was, now } }, cleared once the import can't be
  -- undone. For a student it made { classes: [ids] }, for a class { students:
  -- [ids] }: who was in what, to tell whether a person has changed that since.
  before    JSONB,
  -- For a staff account: when its invitation was sent from the import.
  invited_at TIMESTAMPTZ,
  PRIMARY KEY (batch_id, entity, entity_id)
);
CREATE INDEX IF NOT EXISTS import_records_entity_idx ON import_records (entity, entity_id);

ALTER TABLE import_batches ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_sheets  ENABLE ROW LEVEL SECURITY;
ALTER TABLE import_records ENABLE ROW LEVEL SECURITY;

COMMIT;
