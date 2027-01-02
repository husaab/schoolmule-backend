-- High school, part 5: terms of its own.
--
-- A school may run its high school on other dates: three terms up to Grade 8,
-- say, and two semesters for Grades 9 to 12. A term marked high_school is only
-- for Grades 9 to 12. A year without one goes by its terms for every grade, as
-- it always has. Each of the two has its own term that is on.
--
-- Run after high_school_04_record.sql. Safe to run again.

BEGIN;

ALTER TABLE terms ADD COLUMN IF NOT EXISTS high_school BOOLEAN NOT NULL DEFAULT FALSE;

-- Report cards, comments and older classes know a term by its name, so the
-- two kinds never share one within a year.
CREATE OR REPLACE FUNCTION high_school_terms_apart() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM terms t
              WHERE t.school = NEW.school AND t.school_year_id IS NOT DISTINCT FROM NEW.school_year_id AND t.term_id <> NEW.term_id
                AND t.high_school <> NEW.high_school AND lower(btrim(t.name)) = lower(btrim(NEW.name))) THEN
    RAISE EXCEPTION 'This school year already has a "%" for the other grades. Give this one another name, like Semester 1.', btrim(NEW.name) USING ERRCODE = 'SM409';
  END IF;
  IF NEW.high_school AND EXISTS (SELECT 1 FROM classes c WHERE c.term_id = NEW.term_id AND c.grade::text NOT IN ('9', '10', '11', '12')) THEN
    RAISE EXCEPTION '% has classes in other grades. Add a new term for high school instead.', btrim(NEW.name) USING ERRCODE = 'SM409';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_high_school_terms_apart ON terms;
CREATE TRIGGER trg_high_school_terms_apart BEFORE INSERT OR UPDATE OF name, high_school, school_year_id ON terms
  FOR EACH ROW EXECUTE FUNCTION high_school_terms_apart();

CREATE OR REPLACE FUNCTION class_term_fits_grade() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM terms t WHERE t.term_id = NEW.term_id AND t.high_school) THEN
    RAISE EXCEPTION 'That term is only for Grades 9 to 12. Choose another term for this class.' USING ERRCODE = 'SM409';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_class_term_fits_grade ON classes;
CREATE TRIGGER trg_class_term_fits_grade BEFORE INSERT OR UPDATE OF term_id, grade ON classes
  FOR EACH ROW WHEN (NEW.term_id IS NOT NULL AND NEW.grade::text NOT IN ('9', '10', '11', '12')) EXECUTE FUNCTION class_term_fits_grade();

-- A class that runs all year follows the high school's own terms where the
-- year has them.
CREATE OR REPLACE FUNCTION full_year_classes_follow_term() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF NOT NEW.high_school AND EXISTS (SELECT 1 FROM terms t WHERE t.school = NEW.school AND t.school_year_id = NEW.school_year_id AND t.high_school) THEN
    RETURN NULL;
  END IF;
  UPDATE classes SET term_id = NEW.term_id, term_name = NEW.name
   WHERE course_span = 'full_year' AND school = NEW.school AND school_year_id = NEW.school_year_id
     AND archived_at IS NULL AND term_id IS DISTINCT FROM NEW.term_id;
  RETURN NULL;
END $$;

COMMIT;
