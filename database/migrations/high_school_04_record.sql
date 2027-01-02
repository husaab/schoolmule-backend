-- High school, parts 3, 4 and 6: the permanent record behind report cards and
-- transcripts. It stands beside the gradebook: editing marks, deleting a class
-- or starting a new year can't change it.
--
--   secondary_records          one per student, whatever year they are in
--   secondary_record_students  which yearly student rows belong to it
--   course_attempts            one row per student per course taken, here or before
--   reporting_periods          when report cards go out, and what each is for a
--                              semester course and for a full-year one
--   course_mark_sheets         a class's marks for a period: open, submitted, locked
--   course_results             a student's marks, skills and comment in one of them
--   community_hours            volunteer hours toward the 40
--   secondary_requirements     literacy, financial literacy, online learning
--   transcript_issues          exactly what was issued, to whom and when
--   secondary_revisions        every change after a lock: before, after, why, who
--
-- The database refuses to delete a locked mark, and refuses to change one
-- unless the transaction gives a reason (schoolmule.change_reason), which it
-- then writes to secondary_revisions itself. Who took a course, and from when
-- to when, is captured here from the class list, because class lists are
-- changed from several places.
--
-- Additive only and safe to re-run. Run high_school_03_courses.sql first.
BEGIN;

CREATE TABLE IF NOT EXISTS secondary_records (
  record_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                   school NOT NULL,
  -- As on the birth certificate; the office fills them in. A transcript can't be issued without them.
  legal_last_name          TEXT,
  legal_first_names        TEXT,
  -- The year the student started Grade 9 (2026 for September 2026): it decides the diploma rules.
  grade9_year              INTEGER CHECK (grade9_year BETWEEN 1999 AND 2200),
  entered_on               DATE,
  left_on                  DATE,
  community_hours_required INTEGER NOT NULL DEFAULT 40 CHECK (community_hours_required BETWEEN 0 AND 40),
  diploma_on               DATE,
  certificate_on           DATE,
  notes                    TEXT,
  -- Records that look like this student's but the office said are somebody else's.
  not_same_as              UUID[] NOT NULL DEFAULT '{}',
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE secondary_records ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_secondary_records_school ON secondary_records (school);

CREATE TABLE IF NOT EXISTS secondary_record_students (
  student_id  UUID PRIMARY KEY REFERENCES students_all(student_id) ON DELETE RESTRICT,
  record_id   UUID NOT NULL REFERENCES secondary_records(record_id) ON DELETE RESTRICT,
  linked_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE secondary_record_students ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_secondary_record_students_record ON secondary_record_students (record_id);

CREATE TABLE IF NOT EXISTS course_attempts (
  attempt_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  record_id       UUID NOT NULL REFERENCES secondary_records(record_id) ON DELETE RESTRICT,
  -- class: taught here. transfer: an Ontario credit from another school. equivalent: credits
  -- a principal granted for learning outside Ontario or at a school that can't grant them.
  source          TEXT NOT NULL CHECK (source IN ('class', 'transfer', 'equivalent')),
  student_id      UUID REFERENCES students_all(student_id) ON DELETE RESTRICT,
  -- No foreign key: the attempt outlives the class.
  class_id        UUID,
  course_id       UUID REFERENCES courses(course_id) ON DELETE RESTRICT,
  school_year_id  UUID REFERENCES school_years(school_year_id) ON DELETE RESTRICT,
  -- The course as it was, copied from the list and again when the mark is locked.
  code            TEXT,
  title           TEXT NOT NULL,
  grade           TEXT CHECK (grade IN ('9','10','11','12')),
  course_type     TEXT,
  subject_area    TEXT,
  is_ministry     BOOLEAN NOT NULL DEFAULT FALSE,
  credit_value    NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (credit_value >= 0 AND credit_value <= 40),
  online          BOOLEAN NOT NULL DEFAULT FALSE,
  span            TEXT CHECK (span IN ('semester', 'full_year')),
  status          TEXT NOT NULL CHECK (status IN ('enrolled', 'left', 'completed', 'failed', 'withdrawn', 'void')),
  started_on      DATE,
  ended_on        DATE,
  mark            INTEGER CHECK (mark BETWEEN 0 AND 100),
  credit_earned   NUMERIC(5,2) NOT NULL DEFAULT 0 CHECK (credit_earned >= 0),
  completed_on    DATE,
  -- Of an equivalent entry's credits, how many are compulsory.
  compulsory_credits NUMERIC(5,2) CHECK (compulsory_credits >= 0),
  -- The requirement the office counts it toward; NULL lets SchoolMule work it out.
  counts_as       TEXT,
  substitution    BOOLEAN NOT NULL DEFAULT FALSE,
  -- Letters the office adds in a transcript's Note column (services/secondary/transcript.js NOTES).
  transcript_notes TEXT CHECK (transcript_notes ~ '^[SFP]{1,3}$'),
  other_school    TEXT,
  reason          TEXT,
  decided_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  decided_at      TIMESTAMPTZ,
  locked_at       TIMESTAMPTZ,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT course_attempts_credit_check CHECK (is_ministry OR source = 'equivalent' OR credit_earned = 0),
  CONSTRAINT course_attempts_class_check CHECK ((source = 'class') = (class_id IS NOT NULL))
);
ALTER TABLE course_attempts ENABLE ROW LEVEL SECURITY;
CREATE UNIQUE INDEX IF NOT EXISTS uq_course_attempts_class_student ON course_attempts (class_id, student_id) WHERE class_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_course_attempts_record ON course_attempts (record_id);
CREATE INDEX IF NOT EXISTS idx_course_attempts_course ON course_attempts (course_id) WHERE course_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS reporting_periods (
  period_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_year_id  UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE RESTRICT,
  -- The semester whose courses it reports; full-year courses are in every period with a full_year_role.
  term_id         UUID NOT NULL REFERENCES terms(term_id) ON DELETE RESTRICT,
  name            TEXT NOT NULL CHECK (length(btrim(name)) BETWEEN 1 AND 60),
  starts_on       DATE NOT NULL,
  ends_on         DATE NOT NULL CHECK (ends_on >= starts_on),
  issued_on       DATE NOT NULL,
  semester_role   TEXT NOT NULL CHECK (semester_role IN ('none', 'interim', 'final')),
  full_year_role  TEXT NOT NULL CHECK (full_year_role IN ('none', 'interim', 'final')),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT reporting_periods_role_check CHECK (semester_role <> 'none' OR full_year_role <> 'none'),
  CONSTRAINT reporting_periods_name_key UNIQUE (school_year_id, name)
);
ALTER TABLE reporting_periods ENABLE ROW LEVEL SECURITY;
-- One final per semester, and one for the whole-year courses of a school year.
CREATE UNIQUE INDEX IF NOT EXISTS uq_reporting_periods_semester_final ON reporting_periods (term_id) WHERE semester_role = 'final';
CREATE UNIQUE INDEX IF NOT EXISTS uq_reporting_periods_year_final ON reporting_periods (school_year_id) WHERE full_year_role = 'final';

CREATE TABLE IF NOT EXISTS course_mark_sheets (
  sheet_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  class_id      UUID NOT NULL,
  period_id     UUID NOT NULL REFERENCES reporting_periods(period_id) ON DELETE RESTRICT,
  role          TEXT NOT NULL CHECK (role IN ('interim', 'final')),
  status        TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'submitted', 'locked')),
  submitted_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  submitted_at  TIMESTAMPTZ,
  returned_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  returned_at   TIMESTAMPTZ,
  returned_note TEXT,
  locked_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  locked_at     TIMESTAMPTZ,
  median        INTEGER,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT course_mark_sheets_key UNIQUE (class_id, period_id)
);
ALTER TABLE course_mark_sheets ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_course_mark_sheets_period ON course_mark_sheets (period_id);

CREATE TABLE IF NOT EXISTS course_results (
  result_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  sheet_id          UUID NOT NULL REFERENCES course_mark_sheets(sheet_id) ON DELETE RESTRICT,
  attempt_id        UUID NOT NULL REFERENCES course_attempts(attempt_id) ON DELETE RESTRICT,
  -- What the gradebook said when it was submitted, and what the teacher reports.
  calculated_mark   NUMERIC(5,2),
  mark              INTEGER CHECK (mark BETWEEN 0 AND 100),
  -- The teacher typed it. Until then the mark follows the gradebook, up to the day it is submitted.
  mark_typed        BOOLEAN NOT NULL DEFAULT FALSE,
  -- I: not enough evidence for a mark (not at the end of a course in Grades 11 and 12).
  mark_code         TEXT CHECK (mark_code IN ('I')),
  median            INTEGER,
  responsibility    TEXT CHECK (responsibility IN ('E','G','S','N')),
  organization      TEXT CHECK (organization IN ('E','G','S','N')),
  independent_work  TEXT CHECK (independent_work IN ('E','G','S','N')),
  collaboration     TEXT CHECK (collaboration IN ('E','G','S','N')),
  initiative        TEXT CHECK (initiative IN ('E','G','S','N')),
  self_regulation   TEXT CHECK (self_regulation IN ('E','G','S','N')),
  comment           TEXT,
  classes_missed    INTEGER CHECK (classes_missed >= 0),
  classes_total     INTEGER CHECK (classes_total >= 0),
  times_late        INTEGER CHECK (times_late >= 0),
  esl               BOOLEAN NOT NULL DEFAULT FALSE,
  iep               BOOLEAN NOT NULL DEFAULT FALSE,
  locked_at         TIMESTAMPTZ,
  updated_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT course_results_key UNIQUE (sheet_id, attempt_id),
  CONSTRAINT course_results_mark_or_code_check CHECK (mark IS NULL OR mark_code IS NULL)
);
ALTER TABLE course_results ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_course_results_attempt ON course_results (attempt_id);

CREATE TABLE IF NOT EXISTS community_hours (
  entry_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  record_id     UUID NOT NULL REFERENCES secondary_records(record_id) ON DELETE RESTRICT,
  done_on       DATE NOT NULL,
  hours         NUMERIC(5,2) NOT NULL CHECK (hours > 0 AND hours <= 500),
  activity      TEXT NOT NULL CHECK (length(btrim(activity)) BETWEEN 1 AND 200),
  organization  TEXT,
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE community_hours ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_community_hours_record ON community_hours (record_id);

CREATE TABLE IF NOT EXISTS secondary_requirements (
  record_id    UUID NOT NULL REFERENCES secondary_records(record_id) ON DELETE RESTRICT,
  requirement  TEXT NOT NULL CHECK (requirement IN ('literacy', 'financial_literacy', 'online')),
  -- literacy: test, course, adjudication, exempt. financial_literacy: modules, equivalency,
  -- adjudication, not_required. online: opted_out, equivalency.
  how          TEXT NOT NULL,
  met_on       DATE,
  mark         INTEGER CHECK (mark BETWEEN 0 AND 100),
  note         TEXT,
  updated_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (record_id, requirement)
);
ALTER TABLE secondary_requirements ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS transcript_issues (
  issue_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  record_id   UUID NOT NULL REFERENCES secondary_records(record_id) ON DELETE RESTRICT,
  issued_to   TEXT NOT NULL CHECK (length(btrim(issued_to)) BETWEEN 1 AND 200),
  reason      TEXT,
  -- The whole transcript as it was printed.
  contents    JSONB NOT NULL,
  issued_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  issued_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE transcript_issues ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_transcript_issues_record ON transcript_issues (record_id, issued_at DESC);

CREATE TABLE IF NOT EXISTS secondary_revisions (
  revision_id  BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  entity       TEXT NOT NULL CHECK (entity IN ('result', 'attempt')),
  entity_id    UUID NOT NULL,
  attempt_id   UUID NOT NULL REFERENCES course_attempts(attempt_id) ON DELETE RESTRICT,
  before       JSONB NOT NULL,
  after        JSONB NOT NULL,
  reason       TEXT NOT NULL,
  changed_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  changed_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE secondary_revisions ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_secondary_revisions_attempt ON secondary_revisions (attempt_id, changed_at);

-- ── What is locked stays ──
CREATE OR REPLACE FUNCTION secondary_keep_locked() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  ignored TEXT[] := ARRAY['updated_at', 'updated_by', 'decided_by', 'decided_at', 'created_by'];
  why TEXT := NULLIF(btrim(COALESCE(current_setting('schoolmule.change_reason', TRUE), '')), '');
  was JSONB;
  now_is JSONB;
BEGIN
  -- Two records of one student being joined: whose it is changes, nothing it says does.
  IF current_setting('schoolmule.joining_records', TRUE) = 'on' THEN ignored := ignored || 'record_id'::text; END IF;
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'A locked mark can''t be deleted.' USING ERRCODE = 'SM409';
  END IF;
  was := to_jsonb(OLD) - ignored;
  now_is := to_jsonb(NEW) - ignored;
  IF was = now_is THEN RETURN NEW; END IF;
  IF why IS NULL THEN
    RAISE EXCEPTION 'This mark is locked. Give a reason to correct it.' USING ERRCODE = 'SM409';
  END IF;
  INSERT INTO secondary_revisions (entity, entity_id, attempt_id, before, after, reason, changed_by)
  SELECT CASE TG_TABLE_NAME WHEN 'course_results' THEN 'result' ELSE 'attempt' END,
         CASE TG_TABLE_NAME WHEN 'course_results' THEN (was->>'result_id')::uuid ELSE (was->>'attempt_id')::uuid END,
         (was->>'attempt_id')::uuid,
         (SELECT jsonb_object_agg(k, was->k) FROM jsonb_object_keys(now_is) k WHERE was->k IS DISTINCT FROM now_is->k),
         (SELECT jsonb_object_agg(k, now_is->k) FROM jsonb_object_keys(now_is) k WHERE was->k IS DISTINCT FROM now_is->k),
         why, NULLIF(current_setting('schoolmule.change_by', TRUE), '')::uuid;
  RETURN NEW;
END $$;
DROP TRIGGER IF EXISTS trg_course_results_keep_locked ON course_results;
CREATE TRIGGER trg_course_results_keep_locked BEFORE UPDATE OR DELETE ON course_results
  FOR EACH ROW WHEN (OLD.locked_at IS NOT NULL) EXECUTE FUNCTION secondary_keep_locked();
DROP TRIGGER IF EXISTS trg_course_attempts_keep_locked ON course_attempts;
CREATE TRIGGER trg_course_attempts_keep_locked BEFORE UPDATE OR DELETE ON course_attempts
  FOR EACH ROW WHEN (OLD.locked_at IS NOT NULL) EXECUTE FUNCTION secondary_keep_locked();

CREATE OR REPLACE FUNCTION secondary_never_changes() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  RAISE EXCEPTION 'This is a permanent record and can''t be changed.' USING ERRCODE = 'SM409';
END $$;
DROP TRIGGER IF EXISTS trg_secondary_revisions_keep ON secondary_revisions;
CREATE TRIGGER trg_secondary_revisions_keep BEFORE DELETE ON secondary_revisions FOR EACH ROW EXECUTE FUNCTION secondary_never_changes();
DROP TRIGGER IF EXISTS trg_secondary_revisions_same ON secondary_revisions;
-- changed_by may still become NULL when an account is erased.
CREATE TRIGGER trg_secondary_revisions_same BEFORE UPDATE OF entity, entity_id, attempt_id, before, after, reason, changed_at ON secondary_revisions FOR EACH ROW EXECUTE FUNCTION secondary_never_changes();
DROP TRIGGER IF EXISTS trg_transcript_issues_keep ON transcript_issues;
CREATE TRIGGER trg_transcript_issues_keep BEFORE DELETE ON transcript_issues FOR EACH ROW EXECUTE FUNCTION secondary_never_changes();
DROP TRIGGER IF EXISTS trg_transcript_issues_same ON transcript_issues;
-- record_id may change: joining two records of one student brings its transcripts along.
CREATE TRIGGER trg_transcript_issues_same BEFORE UPDATE OF school, issued_to, reason, contents, issued_at ON transcript_issues FOR EACH ROW EXECUTE FUNCTION secondary_never_changes();

-- ── Whose record ──
-- The record a yearly student row belongs to: its own, one from another of the
-- student's years, the only one here with the same education number, name and
-- birth date, or a new one. A number alone proves nothing: it may be mistyped,
-- and two records can be joined later (sameStudent.js) but never taken apart.
CREATE OR REPLACE FUNCTION secondary_record_of(p_student UUID) RETURNS UUID LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  known UUID;
  matches INTEGER;
  s RECORD;
  year_start INTEGER;
BEGIN
  SELECT record_id INTO known FROM secondary_record_students WHERE student_id = p_student;
  IF known IS NOT NULL THEN RETURN known; END IF;

  SELECT st.school, st.grade::text AS grade, NULLIF(regexp_replace(COALESCE(st.oen, ''), '\D', '', 'g'), '') AS oen, lower(btrim(st.name)) AS name, st.date_of_birth, y.start_date
    INTO s FROM students_all st LEFT JOIN school_years y ON y.school_year_id = st.school_year_id WHERE st.student_id = p_student;
  IF NOT FOUND THEN RETURN NULL; END IF;
  -- Two classes filled at once must not make two records for one student.
  PERFORM pg_advisory_xact_lock(hashtext('secondary-record:' || s.school::text));
  SELECT record_id INTO known FROM secondary_record_students WHERE student_id = p_student;
  IF known IS NOT NULL THEN RETURN known; END IF;

  WITH RECURSIVE family AS (
    SELECT student_id, previous_student_id FROM students_all WHERE student_id = p_student
    UNION
    SELECT o.student_id, o.previous_student_id FROM students_all o
      JOIN family f ON o.student_id = f.previous_student_id OR o.previous_student_id = f.student_id
  )
  SELECT r.record_id INTO known FROM family f JOIN secondary_record_students r ON r.student_id = f.student_id LIMIT 1;

  IF known IS NULL AND length(s.oen) = 9 THEN
    SELECT count(DISTINCT r.record_id), min(r.record_id::text)::uuid INTO matches, known
      FROM students_all o JOIN secondary_record_students r ON r.student_id = o.student_id
     WHERE o.school = s.school AND regexp_replace(COALESCE(o.oen, ''), '\D', '', 'g') = s.oen AND lower(btrim(o.name)) = s.name AND o.date_of_birth = s.date_of_birth;
    IF matches <> 1 THEN known := NULL; END IF;
  END IF;

  IF known IS NULL THEN
    year_start := EXTRACT(YEAR FROM s.start_date)::int;
    INSERT INTO secondary_records (school, grade9_year, entered_on)
    VALUES (s.school, CASE WHEN s.grade IN ('9','10','11','12') THEN year_start - (s.grade::int - 9) END, s.start_date)
    RETURNING record_id INTO known;
  END IF;
  INSERT INTO secondary_record_students (student_id, record_id) VALUES (p_student, known) ON CONFLICT (student_id) DO NOTHING;
  RETURN known;
END $$;

-- ── Who took which course ──
CREATE OR REPLACE FUNCTION start_course_attempt(p_class UUID, p_student UUID) RETURNS VOID LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  today DATE := (NOW() AT TIME ZONE 'America/Toronto')::date;
BEGIN
  INSERT INTO course_attempts (school, record_id, source, student_id, class_id, course_id, school_year_id, code, title, grade, course_type,
                               subject_area, is_ministry, credit_value, online, span, status, started_on)
  SELECT c.school, secondary_record_of(p_student), 'class', p_student, c.class_id, k.course_id, c.school_year_id, k.code, k.title, k.grade, k.course_type,
         k.subject_area, k.is_ministry, k.credit_value, k.online, c.course_span, 'enrolled', today
    FROM classes c JOIN courses k ON k.course_id = c.course_id
   WHERE c.class_id = p_class
  ON CONFLICT (class_id, student_id) WHERE class_id IS NOT NULL DO UPDATE
    SET status = 'enrolled', ended_on = NULL, mark = NULL, reason = NULL, decided_by = NULL, decided_at = NULL, updated_at = NOW(),
        course_id = EXCLUDED.course_id, code = EXCLUDED.code, title = EXCLUDED.title, grade = EXCLUDED.grade, course_type = EXCLUDED.course_type, subject_area = EXCLUDED.subject_area,
        is_ministry = EXCLUDED.is_ministry, credit_value = EXCLUDED.credit_value, online = EXCLUDED.online, span = EXCLUDED.span
    WHERE course_attempts.status IN ('left', 'void', 'withdrawn') AND course_attempts.locked_at IS NULL;
END $$;

CREATE OR REPLACE FUNCTION class_student_joins_course() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM classes WHERE class_id = NEW.class_id AND course_id IS NOT NULL) THEN
    PERFORM start_course_attempt(NEW.class_id, NEW.student_id);
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_class_student_joins_course ON class_students;
CREATE TRIGGER trg_class_student_joins_course AFTER INSERT ON class_students FOR EACH ROW EXECUTE FUNCTION class_student_joins_course();

-- A student put in and taken out again the same day was a slip, and leaves
-- nothing behind. Anyone else has left the course, and the office says why.
CREATE OR REPLACE FUNCTION class_student_leaves_course() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
DECLARE
  today DATE := (NOW() AT TIME ZONE 'America/Toronto')::date;
BEGIN
  DELETE FROM course_attempts a
   WHERE a.class_id = OLD.class_id AND a.student_id = OLD.student_id AND a.status = 'enrolled' AND a.locked_at IS NULL
     AND a.started_on = today AND NOT EXISTS (SELECT 1 FROM course_results r WHERE r.attempt_id = a.attempt_id);
  UPDATE course_attempts SET status = 'left', ended_on = today, updated_at = NOW()
   WHERE class_id = OLD.class_id AND student_id = OLD.student_id AND status = 'enrolled' AND locked_at IS NULL;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_class_student_leaves_course ON class_students;
CREATE TRIGGER trg_class_student_leaves_course AFTER DELETE ON class_students FOR EACH ROW EXECUTE FUNCTION class_student_leaves_course();

-- A class that is given a course (or another one, or none) while it has students.
CREATE OR REPLACE FUNCTION class_changes_course() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF OLD.course_id IS NOT NULL THEN
    IF EXISTS (SELECT 1 FROM course_mark_sheets WHERE class_id = NEW.class_id AND status <> 'open') THEN
      RAISE EXCEPTION 'This class has marks with the office or locked, so its course can''t change.' USING ERRCODE = 'SM409';
    END IF;
    DELETE FROM course_results r USING course_mark_sheets m WHERE m.sheet_id = r.sheet_id AND m.class_id = NEW.class_id;
    DELETE FROM course_mark_sheets WHERE class_id = NEW.class_id;
    -- A withdrawal the office recorded belongs to the course it was from.
    DELETE FROM course_attempts WHERE class_id = NEW.class_id AND status <> 'withdrawn';
  END IF;
  IF NEW.course_id IS NOT NULL THEN
    PERFORM start_course_attempt(NEW.class_id, cs.student_id) FROM class_students cs WHERE cs.class_id = NEW.class_id;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_class_changes_course ON classes;
CREATE TRIGGER trg_class_changes_course AFTER UPDATE OF course_id ON classes
  FOR EACH ROW WHEN (OLD.course_id IS DISTINCT FROM NEW.course_id) EXECUTE FUNCTION class_changes_course();

-- A class whose marks were handed in is archived, not deleted.
CREATE OR REPLACE FUNCTION class_with_locked_marks_stays() RETURNS TRIGGER LANGUAGE plpgsql SET search_path = public, pg_temp AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM course_mark_sheets WHERE class_id = OLD.class_id AND status <> 'open') THEN
    RAISE EXCEPTION 'This class has report card marks with the office or locked, so it can''t be deleted. Archive it instead.' USING ERRCODE = 'SM409';
  END IF;
  RETURN OLD;
END $$;
DROP TRIGGER IF EXISTS trg_class_with_locked_marks_stays ON classes;
CREATE TRIGGER trg_class_with_locked_marks_stays BEFORE DELETE ON classes
  FOR EACH ROW WHEN (OLD.course_id IS NOT NULL) EXECUTE FUNCTION class_with_locked_marks_stays();

COMMIT;
