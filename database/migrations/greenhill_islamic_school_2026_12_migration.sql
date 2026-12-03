-- Greenhill Islamic School (2026-12-02). Applied to prod through the Supabase
-- MCP; needs school_onboarding_2026_12_migration.sql first. Later schools are
-- created from Observe → Schools (createSchool in services/schools/schools.js), which
-- does the same steps.
--
-- Step 1 must commit before step 2: a new enum label can't be used inside the
-- transaction that adds it. Labels can never be dropped.

-- Step 1
ALTER TYPE public.school ADD VALUE IF NOT EXISTS 'GREENHILLISLAMICSCHOOL';

-- Step 2: the school, second on /signup right after Al Haadi, with the
-- 2026-2027 year and Al Haadi's two terms (Term 1 is current).
BEGIN;

-- school_onboarding already leaves #2 free; shift only if something took it.
UPDATE schools SET signup_position = signup_position + 1
WHERE signup_listed AND signup_position >= 2
  AND NOT EXISTS (SELECT 1 FROM schools WHERE school_code = 'GREENHILLISLAMICSCHOOL')
  AND EXISTS (SELECT 1 FROM schools WHERE signup_listed AND signup_position = 2);

INSERT INTO schools (school_code, name, slug, timezone, academic_year_start_date, academic_year_end_date,
                     signup_listed, signup_position, last_updated_at)
VALUES ('GREENHILLISLAMICSCHOOL', 'Greenhill Islamic School', 'greenhill-islamic-school', 'EST',
        '2026-09-02', '2027-06-30', true, 2, NOW())
ON CONFLICT (school_code) DO NOTHING;

INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
SELECT 'GREENHILLISLAMICSCHOOL', school_id, '2026-2027', '2026-09-02', '2027-06-30', true
FROM schools WHERE school_code = 'GREENHILLISLAMICSCHOOL'
  AND NOT EXISTS (SELECT 1 FROM school_years WHERE school = 'GREENHILLISLAMICSCHOOL');

INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id, updated_at)
SELECT y.school, y.school_id, t.name, t.start_date::date, t.end_date::date, y.label, t.is_active, y.school_year_id, NOW()
FROM school_years y
CROSS JOIN (VALUES ('Term 1', '2026-09-02', '2027-01-31', true),
                   ('Term 2', '2027-02-01', '2027-06-30', false)) AS t(name, start_date, end_date, is_active)
WHERE y.school = 'GREENHILLISLAMICSCHOOL' AND y.label = '2026-2027'
  AND NOT EXISTS (SELECT 1 FROM terms WHERE school_year_id = y.school_year_id);

COMMIT;
