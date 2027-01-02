-- list_import_parents_migration.sql
--
-- "Bring in your lists" also takes a list of parents: it makes their accounts
-- and links them to their children.
--
--   import_sheets.kind      'parents'
--   import_records.entity   'guardian_added'   a guardian row (parent_students) the import made
--                           'guardian_linked'  one that was there without an account, and got one
--                           For both, enrolled holds [the account's user_id], so that undo
--                           leaves alone a row somebody has given to another account since.
--
-- Only widens two CHECKs. Safe to run again. Apply BEFORE the backend that writes them.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE import_sheets DROP CONSTRAINT IF EXISTS import_sheets_kind_check;
ALTER TABLE import_sheets ADD CONSTRAINT import_sheets_kind_check CHECK (kind IN ('students', 'staff', 'parents', 'classes', 'unknown', 'skip'));

ALTER TABLE import_records DROP CONSTRAINT IF EXISTS import_records_entity_check;
ALTER TABLE import_records ADD CONSTRAINT import_records_entity_check CHECK (entity IN ('student', 'user', 'class', 'guardian_added', 'guardian_linked'));

COMMIT;
