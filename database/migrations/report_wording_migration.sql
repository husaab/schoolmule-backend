-- report_wording_migration.sql
--
-- Every school's progress reports named Islamic conduct and printed Quran,
-- Arabic and Islamic Studies rows, whatever kind of school it was, and every
-- school's Tuition page named one funder, Al-Ma'arif.
--
--   schools.report_wording   'neutral' for every school made from now on, and
--                            for the ones that made themselves. The schools
--                            SchoolMule set up before today become 'islamic',
--                            which prints exactly what they print now. A school
--                            changes it in School Settings.
--   finance_qbo_connections  the funder's name was the code's default. The
--                            connections there today keep it, now as their own
--                            setting (grantLabel), because the default is gone.
--
-- Both are done once, when the column is made: running this again leaves every
-- school's own choice alone. Nothing printed, saved or named is removed.
-- Apply BEFORE the backend that reads it; the one running now ignores both.

BEGIN;
SET LOCAL lock_timeout = '5s';

DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM information_schema.columns
             WHERE table_schema = current_schema() AND table_name = 'schools' AND column_name = 'report_wording') THEN
    RETURN;
  END IF;

  ALTER TABLE schools
    ADD COLUMN report_wording TEXT NOT NULL DEFAULT 'neutral'
    CONSTRAINT schools_report_wording_check CHECK (report_wording IN ('neutral', 'islamic'));

  UPDATE schools SET report_wording = 'islamic' WHERE origin = 'founder';

  UPDATE finance_qbo_connections
  SET settings = COALESCE(settings, '{}'::jsonb) || jsonb_build_object('grantLabel', 'Al-Ma''arif')
  WHERE NOT (COALESCE(settings, '{}'::jsonb) ? 'grantLabel');
END $$;

COMMIT;
