-- High school, part 2: courses.
--
--   courses              a school's own list of courses (Grades 9 to 12).
--   classes.course_id    the course a class teaches, and whether it runs for a
--                        semester or the whole year. Both empty for every
--                        class that isn't a high school course.
--   assessments.course_part  which part of the course's mark a category is:
--                        its weight comes from the course's recipe.
--
-- A course's mark recipe (classwork, exam, culminating task, attendance) is
-- kept as the class's top-level gradebook categories, so the one grade engine
-- goes on working out every mark. The triggers below keep those categories
-- whole, whichever screen or app version writes to the gradebook.
--
-- Additive only and safe to re-run. Run high_school_02_settings.sql first.
BEGIN;

CREATE TABLE IF NOT EXISTS courses (
  course_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  code          TEXT NOT NULL CHECK (code = upper(btrim(code)) AND length(code) BETWEEN 2 AND 12),
  title         TEXT NOT NULL CHECK (length(btrim(title)) BETWEEN 1 AND 120),
  grade         TEXT NOT NULL CHECK (grade IN ('9','10','11','12')),
  -- The letter at the end of a Ministry code (D, W, O, U, M, C, E, L ...); NULL for a school's own course.
  course_type   TEXT,
  subject_area  TEXT NOT NULL,
  -- A Ministry code. Only these earn Ontario credits.
  is_ministry   BOOLEAN NOT NULL DEFAULT FALSE,
  credit_value  NUMERIC(4,2) NOT NULL DEFAULT 0,
  hours         INTEGER CHECK (hours BETWEEN 1 AND 1000),
  online        BOOLEAN NOT NULL DEFAULT FALSE,
  recipe        JSONB NOT NULL,
  archived_at   TIMESTAMPTZ,
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT courses_credit_value_check CHECK (credit_value >= 0 AND credit_value <= 4 AND (is_ministry OR credit_value = 0)),
  CONSTRAINT courses_code_key UNIQUE (school, code)
);
ALTER TABLE courses ENABLE ROW LEVEL SECURITY;

ALTER TABLE classes
  ADD COLUMN IF NOT EXISTS course_id UUID REFERENCES courses(course_id) ON DELETE RESTRICT,
  ADD COLUMN IF NOT EXISTS course_span TEXT;
ALTER TABLE classes DROP CONSTRAINT IF EXISTS classes_course_span_check;
ALTER TABLE classes ADD CONSTRAINT classes_course_span_check
  CHECK ((course_id IS NULL AND course_span IS NULL) OR (course_id IS NOT NULL AND course_span IN ('semester', 'full_year'))) NOT VALID;
ALTER TABLE classes VALIDATE CONSTRAINT classes_course_span_check;
CREATE INDEX IF NOT EXISTS idx_classes_course ON classes (course_id) WHERE course_id IS NOT NULL;

ALTER TABLE assessments ADD COLUMN IF NOT EXISTS course_part TEXT;
ALTER TABLE assessments DROP CONSTRAINT IF EXISTS assessments_course_part_check;
ALTER TABLE assessments ADD CONSTRAINT assessments_course_part_check
  CHECK (course_part IS NULL OR (course_part IN ('classwork','exam','task','literacy','attendance') AND is_parent AND parent_assessment_id IS NULL)) NOT VALID;
ALTER TABLE assessments VALIDATE CONSTRAINT assessments_course_part_check;
CREATE UNIQUE INDEX IF NOT EXISTS uq_assessments_course_part ON assessments (class_id, course_part) WHERE course_part IS NOT NULL;

-- ── The gradebook of a course ──
-- Work added at the top level goes into Classwork; another category can't be
-- added beside the course's own. SM409 reaches the person as its message.
CREATE OR REPLACE FUNCTION course_assessment_insert() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  classwork UUID;
BEGIN
  IF NEW.parent_assessment_id IS NOT NULL OR NEW.course_part IS NOT NULL THEN RETURN NEW; END IF;
  SELECT a.assessment_id INTO classwork
    FROM classes c JOIN assessments a ON a.class_id = c.class_id AND a.course_part = 'classwork'
   WHERE c.class_id = NEW.class_id AND c.course_id IS NOT NULL;
  IF classwork IS NULL THEN RETURN NEW; END IF;
  IF COALESCE(NEW.is_parent, FALSE) THEN
    RAISE EXCEPTION 'This class''s categories come from its course. Add your work inside one of them.' USING ERRCODE = 'SM409';
  END IF;
  NEW.parent_assessment_id := classwork;
  NEW.weight_points := COALESCE(NEW.weight_points, 10);
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_course_assessment_insert ON assessments;
CREATE TRIGGER trg_course_assessment_insert BEFORE INSERT ON assessments FOR EACH ROW EXECUTE FUNCTION course_assessment_insert();
-- Taken out of its category by an edit, it goes the same way.
DROP TRIGGER IF EXISTS trg_course_assessment_move ON assessments;
CREATE TRIGGER trg_course_assessment_move BEFORE UPDATE OF parent_assessment_id, is_parent ON assessments
  FOR EACH ROW WHEN (NEW.parent_assessment_id IS NULL AND NEW.course_part IS NULL AND OLD.course_part IS NULL)
  EXECUTE FUNCTION course_assessment_insert();

-- A part of the recipe changes only through the recipe (services/secondary/recipe.js
-- says so for its own transaction), or goes with its class.
CREATE OR REPLACE FUNCTION course_part_guard() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF current_setting('schoolmule.recipe', TRUE) = 'on' THEN RETURN COALESCE(NEW, OLD); END IF;
  IF TG_OP = 'DELETE' THEN
    IF EXISTS (SELECT 1 FROM classes WHERE class_id = OLD.class_id) THEN
      RAISE EXCEPTION '% is part of this course''s mark and can''t be deleted.', OLD.name USING ERRCODE = 'SM409';
    END IF;
    RETURN OLD;
  END IF;
  IF NEW.weight_points IS DISTINCT FROM OLD.weight_points OR NEW.course_part IS DISTINCT FROM OLD.course_part
     OR NEW.is_parent IS DISTINCT FROM OLD.is_parent OR NEW.parent_assessment_id IS DISTINCT FROM OLD.parent_assessment_id
     OR NEW.class_id IS DISTINCT FROM OLD.class_id THEN
    RAISE EXCEPTION 'How much % counts is set by the course.', OLD.name USING ERRCODE = 'SM409';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_course_part_guard ON assessments;
CREATE TRIGGER trg_course_part_guard BEFORE UPDATE OR DELETE ON assessments
  FOR EACH ROW WHEN (OLD.course_part IS NOT NULL) EXECUTE FUNCTION course_part_guard();

-- A class is in its course's grade, whichever way the class is edited.
CREATE OR REPLACE FUNCTION class_grade_follows_course() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  k RECORD;
BEGIN
  SELECT code, grade, school INTO k FROM courses WHERE course_id = NEW.course_id;
  IF k.school IS DISTINCT FROM NEW.school THEN
    RAISE EXCEPTION 'That course belongs to another school.' USING ERRCODE = 'SM409';
  END IF;
  IF NEW.grade::text IS DISTINCT FROM k.grade THEN
    RAISE EXCEPTION '% is a Grade % course, so its classes are in Grade %.', k.code, k.grade, k.grade USING ERRCODE = 'SM409';
  END IF;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_class_grade_follows_course ON classes;
CREATE TRIGGER trg_class_grade_follows_course BEFORE INSERT OR UPDATE OF course_id, grade, school ON classes
  FOR EACH ROW WHEN (NEW.course_id IS NOT NULL) EXECUTE FUNCTION class_grade_follows_course();

-- ── Courses that run all year ──
-- Messages, announcements and the class lists follow the term that is on. A
-- class that runs all year moves with it, whichever way the term is changed.
CREATE OR REPLACE FUNCTION full_year_classes_follow_term() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  UPDATE classes SET term_id = NEW.term_id, term_name = NEW.name
   WHERE course_span = 'full_year' AND school = NEW.school AND school_year_id = NEW.school_year_id
     AND archived_at IS NULL AND term_id IS DISTINCT FROM NEW.term_id;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_full_year_classes_follow_term ON terms;
CREATE TRIGGER trg_full_year_classes_follow_term AFTER INSERT OR UPDATE OF is_active ON terms
  FOR EACH ROW WHEN (NEW.is_active) EXECUTE FUNCTION full_year_classes_follow_term();

COMMIT;
