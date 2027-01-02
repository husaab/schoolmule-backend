-- ============================================================
-- SchoolMule Test Database Schema
-- Generated from production query files and migration SQL
-- ============================================================

-- Enums
CREATE TYPE school AS ENUM ('ALHAADIACADEMY', 'PLAYGROUND');
CREATE TYPE attendance_status AS ENUM ('PRESENT', 'ABSENT', 'LATE', 'EXCUSED');
-- Production types students/classes/report_cards/progress_reports.grade as this
-- enum; announcements.grade is TEXT, so cross-table comparisons must cast.
CREATE TYPE "GRADE" AS ENUM ('1', '2', '3', '4', '5', '6', '7', '8', '9', '10', '11', '12', 'JK', 'SK');
CREATE TYPE role AS ENUM ('ADMIN', 'TEACHER', 'PARENT', 'STUDENT');  -- prod: enum "role" (2026-10-15)

-- ─── Tier 0: Foundation Tables (no FKs) ──────────────────────

CREATE TABLE schools (
  school_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_code            school NOT NULL UNIQUE,
  name                   TEXT NOT NULL,
  slug                   VARCHAR(100) UNIQUE,
  address                TEXT,
  phone                  TEXT,
  email                  TEXT,
  timezone               TEXT,
  academic_year_start_date DATE,
  academic_year_end_date DATE,
  email_sending_domain   TEXT,
  email_sender_local     TEXT,
  student_requests_notified_at TIMESTAMPTZ,
  email_reply_to         TEXT[] NOT NULL DEFAULT '{}',
  principal_name         TEXT,
  board_name             TEXT,
  report_wording         TEXT NOT NULL DEFAULT 'neutral' CONSTRAINT schools_report_wording_check CHECK (report_wording IN ('neutral', 'islamic')),  -- report_wording_migration.sql
  signup_listed          BOOLEAN NOT NULL DEFAULT FALSE,  -- school_onboarding_2026_12_migration.sql
  signup_position        INTEGER,
  logo_path              TEXT,
  logo_email_path        TEXT,
  origin                 TEXT NOT NULL DEFAULT 'founder' CONSTRAINT schools_origin_check CHECK (origin IN ('founder', 'self_serve')),  -- self_serve_signup_migration.sql
  status                 TEXT NOT NULL DEFAULT 'active' CONSTRAINT schools_status_check CHECK (status IN ('active', 'suspended')),
  suspended_at           TIMESTAMPTZ,
  suspended_reason       TEXT,
  trial_ends_at          TIMESTAMPTZ,
  created_by_user_id     UUID,
  size_band              TEXT CONSTRAINT schools_size_band_check CHECK (size_band IS NULL OR size_band IN ('under_50', '50_150', '150_300', 'over_300')),
  grades_offered         TEXT[],
  setup_dismissed_at     TIMESTAMPTZ,
  signup_link_shared_at  TIMESTAMPTZ,
  billing_exempt         BOOLEAN NOT NULL DEFAULT FALSE,  -- billing_migration.sql
  plan                   TEXT CONSTRAINT schools_plan_check CHECK (plan IS NULL OR plan IN ('small', 'medium', 'large', 'custom')),
  billing_interval       TEXT CONSTRAINT schools_billing_interval_check CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'year')),
  stripe_customer_id     TEXT,
  stripe_customer_forgotten_at TIMESTAMPTZ,
  stripe_subscription_id TEXT,
  subscription_status    TEXT,
  subscription_first_paid_at TIMESTAMPTZ,
  subscription_ended_at  TIMESTAMPTZ,
  billing_first_paid_at  TIMESTAMPTZ,
  billing_paid_to        TIMESTAMPTZ,
  current_period_end     TIMESTAMPTZ,
  cancel_at_period_end   BOOLEAN NOT NULL DEFAULT FALSE,
  past_due_since         TIMESTAMPTZ,
  custom_monthly_cents   INTEGER CONSTRAINT schools_custom_monthly_cents_check CHECK (custom_monthly_cents IS NULL OR custom_monthly_cents BETWEEN 100 AND 8000000),
  subscription_amount_cents  INTEGER,
  subscription_interval      TEXT,
  subscription_discount_note TEXT,
  billing_started_at     TIMESTAMPTZ,
  billing_enforced       BOOLEAN NOT NULL DEFAULT FALSE,
  billing_enforced_at    TIMESTAMPTZ,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  last_updated_at        TIMESTAMPTZ DEFAULT NOW()
);

-- billing_migration.sql
CREATE UNIQUE INDEX schools_stripe_customer_idx ON schools (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE UNIQUE INDEX schools_stripe_subscription_idx ON schools (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE billing_price_schedule (
  school        TEXT NOT NULL,
  starts_on     DATE NOT NULL CONSTRAINT billing_price_schedule_first_check CHECK (EXTRACT(DAY FROM starts_on) = 1),
  monthly_cents INTEGER CONSTRAINT billing_price_schedule_cents_check CHECK (monthly_cents BETWEEN 100 AND 8000000),
  PRIMARY KEY (school, starts_on)
);
ALTER TABLE billing_price_schedule ENABLE ROW LEVEL SECURITY;

CREATE TABLE billing_events (
  event_id    TEXT PRIMARY KEY,
  type        TEXT,
  school      TEXT,
  received_at TIMESTAMPTZ DEFAULT NOW(),
  handled_at  TIMESTAMPTZ,
  error       TEXT
);
ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;

CREATE TABLE billing_notices (
  school  TEXT NOT NULL,
  kind    TEXT NOT NULL,
  sent_on DATE NOT NULL,
  PRIMARY KEY (school, kind)
);
ALTER TABLE billing_notices ENABLE ROW LEVEL SECURITY;

CREATE TABLE billing_locks (
  school     TEXT PRIMARY KEY,
  holder     UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE billing_locks ENABLE ROW LEVEL SECURITY;

-- self_serve_signup_migration.sql
CREATE TABLE school_signups (
  signup_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email             TEXT NOT NULL,
  full_name         TEXT NOT NULL,
  method            TEXT NOT NULL CHECK (method IN ('code', 'google')),
  google_sub        TEXT,
  code_hash         TEXT,
  code_expires_at   TIMESTAMPTZ,
  code_attempts     INT NOT NULL DEFAULT 0,
  code_sends        INT NOT NULL DEFAULT 0,
  last_sent_at      TIMESTAMPTZ,
  has_account       BOOLEAN NOT NULL DEFAULT FALSE,
  verified_at       TIMESTAMPTZ,
  completed_at      TIMESTAMPTZ,
  school_code       TEXT,
  ip                TEXT,
  user_agent        TEXT,
  terms_accepted_at TIMESTAMPTZ,
  heard_from        TEXT,
  came_from         TEXT,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX school_signups_email_idx ON school_signups (email, created_at);
CREATE INDEX school_signups_ip_idx ON school_signups (ip, created_at);
CREATE INDEX school_signups_created_idx ON school_signups (created_at);
ALTER TABLE school_signups ENABLE ROW LEVEL SECURITY;

CREATE TABLE school_email_daily (
  school  TEXT NOT NULL,
  day     DATE NOT NULL,
  sent    INT NOT NULL DEFAULT 0,
  invites INT NOT NULL DEFAULT 0,
  PRIMARY KEY (school, day)
);
ALTER TABLE school_email_daily ENABLE ROW LEVEL SECURITY;

CREATE TABLE owner_notices (
  kind    TEXT NOT NULL,
  day     DATE NOT NULL,
  sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (kind, day)
);
ALTER TABLE owner_notices ENABLE ROW LEVEL SECURITY;

CREATE TABLE users (
  user_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  email                  TEXT NOT NULL,
  username               VARCHAR NOT NULL,
  password               TEXT NOT NULL,
  first_name             VARCHAR NOT NULL,
  last_name              VARCHAR NOT NULL,
  school                 school NOT NULL,
  role                   role NOT NULL,
  email_token            UUID,
  school_token           UUID,
  is_verified            BOOLEAN DEFAULT FALSE,
  is_verified_school     BOOLEAN DEFAULT FALSE,
  is_archived            BOOLEAN NOT NULL DEFAULT FALSE,
  archived_at            TIMESTAMPTZ,
  archived_by            UUID REFERENCES users(user_id) ON DELETE SET NULL,
  declined_at            TIMESTAMPTZ,
  staff_title            TEXT,
  also_teaches           BOOLEAN NOT NULL DEFAULT FALSE,  -- also_teaches_migration.sql
  last_seen_at           TIMESTAMPTZ,
  last_login_at          TIMESTAMPTZ,
  google_sub             TEXT,
  apple_sub              TEXT,
  phone                  TEXT CONSTRAINT users_phone_ck CHECK (phone IS NULL OR length(phone) BETWEEN 7 AND 40),  -- user_phone_migration.sql
  apple_refresh_token    TEXT,
  password_set_at        TIMESTAMPTZ,  -- school_onboarding_2026_12_migration.sql
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  last_modified_at       TIMESTAMPTZ DEFAULT NOW(),
  CONSTRAINT users_duplicate_email_key UNIQUE(email)
);
-- google_sign_in_migration.sql
CREATE UNIQUE INDEX users_google_sub_key ON users (google_sub) WHERE google_sub IS NOT NULL;
CREATE UNIQUE INDEX users_apple_sub_key ON users (apple_sub) WHERE apple_sub IS NOT NULL;

-- staff_roles_migration.sql (RBAC)
CREATE TABLE staff_roles (
  role_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       school NOT NULL,
  name         VARCHAR(60) NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 60),
  description  TEXT NOT NULL DEFAULT '' CHECK (char_length(description) <= 300),
  permissions  TEXT[] NOT NULL DEFAULT '{}',
  created_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX staff_roles_school_name_key ON staff_roles (school, lower(name));
ALTER TABLE users ADD COLUMN staff_role_id UUID
  CONSTRAINT users_staff_role_id_fkey REFERENCES staff_roles(role_id) ON DELETE RESTRICT;
CREATE INDEX users_staff_role_idx ON users (staff_role_id) WHERE staff_role_id IS NOT NULL;

-- School years (school-year scoping; from school_years_migration.sql)
CREATE TABLE school_years (
  school_year_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school               public.school NOT NULL,
  school_id            UUID NOT NULL REFERENCES schools(school_id) ON DELETE CASCADE,
  label                VARCHAR(9) NOT NULL,
  start_date           DATE NOT NULL,
  end_date             DATE NOT NULL,
  is_active            BOOLEAN NOT NULL DEFAULT false,
  created_from_year_id UUID REFERENCES school_years(school_year_id),
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school_id, label)
);

CREATE UNIQUE INDEX school_years_one_active_per_school
  ON school_years (school_id) WHERE is_active;

-- Mirrors the production backfill in school_years_migration.sql: every
-- registered school gets an active "2025-2026" year automatically. The
-- resolveSchoolYear middleware (mounted globally) 400s writes for a school
-- with no active year, and integration tests insert schools directly via
-- SQL (bypassing any signup flow), so without this trigger every existing
-- write-path integration test would need its own school_years seeding.
CREATE OR REPLACE FUNCTION seed_default_school_year() RETURNS TRIGGER AS $$
BEGIN
  INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active)
  VALUES (
    NEW.school_code,
    NEW.school_id,
    '2025-2026',
    COALESCE(NEW.academic_year_start_date, DATE '2025-09-01'),
    COALESCE(NEW.academic_year_end_date, DATE '2026-06-30'),
    TRUE
  )
  ON CONFLICT (school_id, label) DO NOTHING;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER trg_seed_default_school_year
  AFTER INSERT ON schools
  FOR EACH ROW EXECUTE FUNCTION seed_default_school_year();

CREATE TABLE terms (
  term_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                 school NOT NULL,
  school_id              UUID REFERENCES schools(school_id),
  name                   TEXT NOT NULL,
  start_date             DATE NOT NULL,
  end_date               DATE NOT NULL,
  academic_year          TEXT,
  is_active              BOOLEAN DEFAULT FALSE,
  school_year_id         UUID REFERENCES school_years(school_year_id),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

-- ─── Tier 1: Tables referencing foundation ───────────────────

-- ─── Registration forms (registration_forms_migration.sql,
--     registration_statuses_migration.sql) ─────────────────────
-- Declared before `students` because students.source_submission_id
-- references registration_form_submissions (registration_import_migration.sql).

CREATE TABLE registration_statuses (
  status_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  key         VARCHAR(40) NOT NULL,
  label       VARCHAR(60) NOT NULL,
  color       VARCHAR(20) NOT NULL DEFAULT 'slate',
  sort_order  INTEGER NOT NULL DEFAULT 0,
  is_builtin  BOOLEAN NOT NULL DEFAULT false,
  is_default  BOOLEAN NOT NULL DEFAULT false,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (school, key)
);

CREATE INDEX idx_registration_statuses_school
  ON registration_statuses (school, sort_order);
CREATE UNIQUE INDEX idx_registration_statuses_one_default
  ON registration_statuses (school) WHERE is_default;

CREATE TABLE registration_forms (
  form_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            school NOT NULL,
  title             VARCHAR(255) NOT NULL,
  slug              VARCHAR(255) NOT NULL,
  description       TEXT,
  banner_image_path TEXT,
  status            VARCHAR(20) NOT NULL DEFAULT 'draft'
                      CHECK (status IN ('draft', 'published', 'closed')),
  created_by        UUID NOT NULL REFERENCES users(user_id),
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at      TIMESTAMPTZ,
  closed_at         TIMESTAMPTZ,
  UNIQUE(school, slug)
);

CREATE INDEX idx_registration_forms_school ON registration_forms(school);
CREATE INDEX idx_registration_forms_school_slug ON registration_forms(school, slug);
CREATE INDEX idx_registration_forms_status ON registration_forms(status);

CREATE TABLE registration_form_fields (
  field_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id           UUID NOT NULL REFERENCES registration_forms(form_id) ON DELETE CASCADE,
  field_type        VARCHAR(20) NOT NULL
                      CHECK (field_type IN ('text', 'email', 'phone', 'date', 'select', 'radio', 'textarea')),
  label             VARCHAR(255) NOT NULL,
  placeholder       VARCHAR(255),
  is_required       BOOLEAN NOT NULL DEFAULT false,
  options           JSONB,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX idx_registration_form_fields_form_id ON registration_form_fields(form_id);
CREATE INDEX idx_registration_form_fields_sort_order ON registration_form_fields(form_id, sort_order);

-- Status is a composite FK to registration_statuses (school, key) rather than
-- a CHECK constraint (registration_statuses_migration.sql). The imported_*
-- columns are added after `students` exists, below.
CREATE TABLE registration_form_submissions (
  submission_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id           UUID NOT NULL REFERENCES registration_forms(form_id) ON DELETE CASCADE,
  school            school NOT NULL,
  answers           JSONB NOT NULL,
  submitted_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ip_address        INET,
  status            VARCHAR(20) NOT NULL DEFAULT 'new',
  CONSTRAINT registration_form_submissions_status_fkey
    FOREIGN KEY (school, status)
    REFERENCES registration_statuses (school, key)
    ON UPDATE CASCADE
);

CREATE INDEX idx_submissions_form_id ON registration_form_submissions(form_id);
CREATE INDEX idx_submissions_school ON registration_form_submissions(school);
CREATE INDEX idx_submissions_submitted_at ON registration_form_submissions(submitted_at);
CREATE INDEX idx_submissions_status ON registration_form_submissions(status);
CREATE INDEX idx_submissions_form_status ON registration_form_submissions(form_id, status);

CREATE TABLE students (
  student_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  name                   TEXT NOT NULL,
  school                 school NOT NULL,
  homeroom_teacher_id    UUID REFERENCES users(user_id),
  grade                  "GRADE" NOT NULL,
  oen                    TEXT,
  mother_name            TEXT,
  mother_email           TEXT,
  mother_number          TEXT,
  father_name            TEXT,
  father_email           TEXT,
  father_number          TEXT,
  emergency_contact      TEXT,
  -- registration_import_migration.sql: profile fields + import back-link
  date_of_birth          DATE,
  medical_notes          TEXT,
  address                TEXT,
  health_card_number     TEXT,
  source_submission_id   UUID REFERENCES registration_form_submissions(submission_id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  last_modified_at       TIMESTAMPTZ DEFAULT NOW(),
  is_archived            BOOLEAN DEFAULT FALSE,
  archived_at            TIMESTAMPTZ,
  archived_by            UUID REFERENCES users(user_id),
  school_year_id         UUID REFERENCES school_years(school_year_id),
  previous_student_id    UUID REFERENCES students(student_id),
  -- Soft delete (student_soft_delete_migration.sql)
  deleted_at             TIMESTAMPTZ,
  deleted_by             UUID REFERENCES users(user_id) ON DELETE SET NULL
);

CREATE INDEX idx_students_source_submission
  ON students (source_submission_id)
  WHERE source_submission_id IS NOT NULL;

-- registration_import_migration.sql: forward import tracking + field mappings
ALTER TABLE registration_form_submissions
  ADD COLUMN imported_student_id UUID REFERENCES students(student_id) ON DELETE SET NULL,
  ADD COLUMN imported_at TIMESTAMPTZ,
  ADD COLUMN imported_by UUID REFERENCES users(user_id) ON DELETE SET NULL;

CREATE INDEX idx_submissions_imported_student
  ON registration_form_submissions (imported_student_id)
  WHERE imported_student_id IS NOT NULL;
CREATE INDEX idx_submissions_form_not_imported
  ON registration_form_submissions (form_id)
  WHERE imported_student_id IS NULL;

CREATE TABLE registration_field_mappings (
  mapping_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  form_id      UUID NOT NULL REFERENCES registration_forms(form_id) ON DELETE CASCADE,
  field_id     UUID NOT NULL REFERENCES registration_form_fields(field_id) ON DELETE CASCADE,
  target_field VARCHAR(40) NOT NULL CHECK (target_field IN (
    'name', 'grade', 'oen', 'dateOfBirth', 'medicalNotes', 'address',
    'healthCardNumber', 'emergencyContact',
    'motherName', 'motherEmail', 'motherPhone',
    'fatherName', 'fatherEmail', 'fatherPhone'
  )),
  value_map    JSONB,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (form_id, field_id),
  UNIQUE (form_id, target_field)
);

CREATE INDEX idx_field_mappings_form ON registration_field_mappings (form_id);

CREATE TABLE password_reset_tokens (
  token                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id                UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  expires_at             TIMESTAMPTZ NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE classes (
  class_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                 school NOT NULL,
  grade                  "GRADE" NOT NULL,
  subject                TEXT NOT NULL,
  teacher_name           TEXT NOT NULL,
  teacher_id             UUID NOT NULL REFERENCES users(user_id),
  term_id                UUID REFERENCES terms(term_id),
  term_name              TEXT,
  school_year_id         UUID REFERENCES school_years(school_year_id),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  last_modified_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE school_assets (
  school_id              UUID PRIMARY KEY REFERENCES schools(school_id) ON DELETE CASCADE,
  school_code            school NOT NULL,
  logo_path              TEXT,
  principal_signature_path TEXT,
  school_stamp_path      TEXT,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE staff (
  staff_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                 school NOT NULL,
  full_name              TEXT,
  -- NULL on an entry linked to an account: the role is worked out from it.
  staff_role             TEXT,
  teaching_assignments   JSONB,
  homeroom_grade         TEXT,
  email                  TEXT,
  phone                  TEXT,
  preferred_contact      TEXT,
  phone_contact_hours    TEXT,
  email_contact_hours    TEXT,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  -- staff_account_link_migration.sql
  user_id                UUID REFERENCES users(user_id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX staff_school_user_key ON staff (school, user_id) WHERE user_id IS NOT NULL;

-- staff_directory_settings_migration.sql
CREATE TABLE staff_directory_settings (
  school               school PRIMARY KEY,
  visible_to_families  BOOLEAN NOT NULL DEFAULT TRUE,
  updated_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE patch_notes (
  patch_note_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  title                  TEXT NOT NULL,
  body                   TEXT NOT NULL,
  version                TEXT,
  category               TEXT,
  target_roles           TEXT[] NOT NULL,
  image_url              TEXT,
  tour_id                TEXT,
  published_at           TIMESTAMPTZ NOT NULL,
  auto_dismiss_at        TIMESTAMPTZ,
  created_by             UUID REFERENCES users(user_id),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW()
);

-- ─── Tier 2: Tables referencing Tier 1 ──────────────────────

CREATE TABLE class_students (
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (class_id, student_id)
);

CREATE TABLE class_teachers (
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  teacher_id             UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (class_id, teacher_id)
);

CREATE TABLE assessments (
  assessment_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  name                   TEXT NOT NULL,
  weight_percent         NUMERIC(5, 2),
  weight_points          NUMERIC(10, 2),
  parent_assessment_id   UUID REFERENCES assessments(assessment_id) ON DELETE CASCADE,
  is_parent              BOOLEAN DEFAULT FALSE,
  sort_order             INT DEFAULT 0,
  max_score              NUMERIC(10, 2),
  date                   DATE,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  last_modified_at       TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE student_assessments (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  assessment_id          UUID NOT NULL REFERENCES assessments(assessment_id) ON DELETE CASCADE,
  score                  NUMERIC(10, 2),
  status                 TEXT NOT NULL DEFAULT 'graded' CHECK (status IN ('graded', 'missing', 'excused')),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (student_id, assessment_id)
);

-- Left out of the class's pooled statistics (whole class when assessment_id is NULL).
CREATE TABLE class_stats_exclusions (
  exclusion_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id               UUID NOT NULL,
  student_id             UUID NOT NULL,
  assessment_id          UUID REFERENCES assessments(assessment_id) ON DELETE CASCADE,
  note                   TEXT,
  created_by             UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  FOREIGN KEY (class_id, student_id) REFERENCES class_students(class_id, student_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX class_stats_exclusions_whole_class
  ON class_stats_exclusions (class_id, student_id) WHERE assessment_id IS NULL;
CREATE UNIQUE INDEX class_stats_exclusions_per_assessment
  ON class_stats_exclusions (class_id, student_id, assessment_id) WHERE assessment_id IS NOT NULL;

CREATE TABLE student_excluded_assessments (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  assessment_id          UUID NOT NULL REFERENCES assessments(assessment_id) ON DELETE CASCADE,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (student_id, class_id, assessment_id)
);

CREATE TABLE general_attendance (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  attendance_date        DATE NOT NULL,
  status                 attendance_status,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (student_id, attendance_date)
);

CREATE TABLE class_attendance (
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  attendance_date        DATE NOT NULL,
  status                 attendance_status,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (class_id, student_id, attendance_date)
);

CREATE TABLE teacher_attendance (
  teacher_id             UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  attendance_date        DATE NOT NULL,
  status                 TEXT,
  school                 school NOT NULL,
  notes                  TEXT,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (teacher_id, attendance_date)
);

CREATE TABLE parent_students (
  parent_student_link_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  parent_id              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  parent_name            TEXT,
  parent_email           TEXT,
  parent_number          TEXT,
  relation               TEXT,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW()
);

CREATE TABLE report_cards (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  student_name           TEXT,
  grade                  "GRADE",
  file_path              TEXT,
  generated_at           TIMESTAMPTZ DEFAULT NOW(),
  school                 school NOT NULL,
  email_sent             BOOLEAN DEFAULT FALSE,
  email_sent_at          TIMESTAMPTZ,
  email_sent_by          UUID REFERENCES users(user_id),
  PRIMARY KEY (student_id, term)
);

CREATE TABLE report_card_feedback (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  work_habits            TEXT,
  behavior               TEXT,
  comment                TEXT,
  comment_details        JSONB,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  PRIMARY KEY (student_id, class_id, term)
);

CREATE TABLE progress_reports (
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  student_name           TEXT,
  grade                  "GRADE",
  file_path              TEXT,
  generated_at           TIMESTAMPTZ DEFAULT NOW(),
  school                 school NOT NULL,
  email_sent             BOOLEAN DEFAULT FALSE,
  email_sent_at          TIMESTAMPTZ,
  email_sent_by          UUID REFERENCES users(user_id),
  PRIMARY KEY (student_id, term)
);

CREATE TABLE progress_report_feedback (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  class_id               UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  core_standards         TEXT,
  work_habit             TEXT,
  behavior               TEXT,
  comment                TEXT,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, class_id, term)
);

CREATE TABLE report_emails (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  report_type            TEXT NOT NULL,
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  sent_by                UUID REFERENCES users(user_id),
  email_addresses        JSONB,
  custom_header          TEXT,
  custom_message         TEXT,
  file_path              TEXT,
  sent_at                TIMESTAMPTZ DEFAULT NOW(),
  cc_addresses           JSONB,
  school                 school NOT NULL
);

CREATE TABLE patch_note_dismissals (
  user_id                UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  last_seen_patch_note_id UUID REFERENCES patch_notes(patch_note_id),
  dismissed_at           TIMESTAMPTZ DEFAULT NOW()
);

-- Guided tours (user_tours_migration.sql)
CREATE TABLE user_tour_progress (
  user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  tour_id          TEXT NOT NULL,
  version          INT  NOT NULL DEFAULT 1,
  status           TEXT NOT NULL CHECK (status IN ('offered','in_progress','completed','dismissed')),
  step_index       INT  NOT NULL DEFAULT 0,
  step_id          TEXT,
  snoozed_until    TIMESTAMPTZ,
  first_offered_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at     TIMESTAMPTZ,
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, tour_id)
);

CREATE TABLE user_tour_events (
  event_id    BIGSERIAL PRIMARY KEY,
  user_id     UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  tour_id     TEXT NOT NULL,
  version     INT  NOT NULL DEFAULT 1,
  event       TEXT NOT NULL CHECK (event IN ('offered','started','step','paused','resumed','completed','dismissed','snoozed')),
  step_id     TEXT,
  step_index  INT,
  role        TEXT,
  platform    TEXT CHECK (platform IN ('web','app')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── JK Tables (Junior Kindergarten) ─────────────────────────

CREATE TABLE jk_skill_domains (
  domain_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_type          TEXT NOT NULL CHECK (document_type IN ('progress_report', 'report_card')),
  name                   TEXT NOT NULL,
  sort_order             INT DEFAULT 0,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(document_type, name, school)
);

CREATE TABLE jk_skills (
  skill_id               UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  domain_id              UUID NOT NULL REFERENCES jk_skill_domains(domain_id) ON DELETE CASCADE,
  name                   TEXT NOT NULL,
  description            TEXT,
  sort_order             INT DEFAULT 0,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(domain_id, name)
);

CREATE TABLE jk_skill_assessments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  skill_id               UUID NOT NULL REFERENCES jk_skills(skill_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  rating                 TEXT,
  school                 school NOT NULL,
  assessed_by            UUID REFERENCES users(user_id),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, skill_id, term)
);

CREATE TABLE jk_learning_skills (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  skill_name             TEXT NOT NULL,
  rating                 TEXT CHECK (rating IN ('E', 'G', 'S', 'N')),
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, term, skill_name)
);

CREATE TABLE jk_domain_comments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  domain_id              UUID NOT NULL REFERENCES jk_skill_domains(domain_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  comment                TEXT,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, domain_id, term)
);

CREATE TABLE jk_teacher_assistants (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  teacher_assistant_name TEXT,
  term                   TEXT NOT NULL,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  -- staff_signatures_migration.sql: the assistant is a co-teacher of the Kindergarten class
  teacher_assistant_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
  no_assistant           BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT jk_teacher_assistants_one_choice CHECK (NOT (no_assistant AND teacher_assistant_user_id IS NOT NULL)),
  UNIQUE(student_id, term)
);

CREATE TABLE jk_progress_report_comments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  section_type           TEXT NOT NULL CHECK (section_type IN ('academic_achievement', 'socio_emotional')),
  comment                TEXT,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, term, section_type)
);

-- ─── SK Tables (Senior Kindergarten) ─────────────────────────

CREATE TABLE sk_subjects (
  subject_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  document_type          TEXT NOT NULL CHECK (document_type IN ('progress_report', 'report_card')),
  name                   TEXT NOT NULL,
  sort_order             INT NOT NULL DEFAULT 0,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(document_type, name, school)
);

CREATE TABLE sk_standards (
  standard_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  subject_id             UUID NOT NULL REFERENCES sk_subjects(subject_id) ON DELETE CASCADE,
  name                   TEXT NOT NULL,
  description            TEXT,
  sort_order             INT NOT NULL DEFAULT 0,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(subject_id, name)
);

CREATE TABLE sk_standard_assessments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  standard_id            UUID NOT NULL REFERENCES sk_standards(standard_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  rating                 TEXT,
  school                 school NOT NULL,
  assessed_by            UUID REFERENCES users(user_id),
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, standard_id, term)
);

CREATE TABLE sk_subject_comments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  subject_id             UUID NOT NULL REFERENCES sk_subjects(subject_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  comment                TEXT,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, subject_id, term)
);

CREATE TABLE sk_teacher_assistants (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  teacher_assistant_name TEXT,
  term                   TEXT NOT NULL,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  -- staff_signatures_migration.sql: the assistant is a co-teacher of the Kindergarten class
  teacher_assistant_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
  no_assistant           BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT sk_teacher_assistants_one_choice CHECK (NOT (no_assistant AND teacher_assistant_user_id IS NOT NULL)),
  UNIQUE(student_id, term)
);

CREATE TABLE sk_progress_report_comments (
  id                     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id             UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  term                   TEXT NOT NULL,
  section_type           TEXT NOT NULL,
  comment                TEXT,
  school                 school NOT NULL,
  created_at             TIMESTAMPTZ DEFAULT NOW(),
  updated_at             TIMESTAMPTZ DEFAULT NOW(),
  UNIQUE(student_id, term, section_type)
);

-- ─── Indexes ─────────────────────────────────────────────────

CREATE INDEX idx_classes_school ON classes(school);
CREATE INDEX idx_classes_teacher_id ON classes(teacher_id);
CREATE INDEX idx_students_school ON students(school);
CREATE INDEX idx_assessments_class_id ON assessments(class_id);
CREATE INDEX idx_student_assessments_student ON student_assessments(student_id);
CREATE INDEX idx_parent_students_student ON parent_students(student_id);
CREATE INDEX idx_parent_students_parent ON parent_students(parent_id);
CREATE INDEX idx_terms_school ON terms(school);
CREATE INDEX idx_jk_skill_assessments_student_term ON jk_skill_assessments(student_id, term);
CREATE INDEX idx_jk_learning_skills_student_term ON jk_learning_skills(student_id, term);
CREATE INDEX idx_jk_domain_comments_student_term ON jk_domain_comments(student_id, term);
CREATE INDEX idx_jk_skills_domain ON jk_skills(domain_id);
CREATE INDEX idx_jk_progress_report_comments_student_term ON jk_progress_report_comments(student_id, term);
CREATE INDEX idx_sk_standard_assessments_student_term ON sk_standard_assessments(student_id, term);
CREATE INDEX idx_sk_subject_comments_student_term ON sk_subject_comments(student_id, term);
CREATE INDEX idx_sk_standards_subject ON sk_standards(subject_id);
CREATE INDEX idx_sk_progress_report_comments_student_term ON sk_progress_report_comments(student_id, term);
CREATE INDEX idx_class_teachers_teacher_id ON class_teachers(teacher_id);
-- School Calendar Feature Migration
-- Run this migration against your Supabase PostgreSQL database

CREATE TABLE IF NOT EXISTS school_calendar_events (
  event_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           public.school NOT NULL,
  school_id        UUID REFERENCES schools(school_id),
  title            VARCHAR(255) NOT NULL,
  category         VARCHAR(20) NOT NULL DEFAULT 'event'
                     CHECK (category IN ('event', 'holiday', 'pa-day', 'exam', 'other')),
  start_date       DATE NOT NULL,
  end_date         DATE,
  is_school_closed BOOLEAN NOT NULL DEFAULT false,
  staff_day        VARCHAR(10) NOT NULL DEFAULT 'off'
                     CONSTRAINT school_calendar_events_staff_day_check
                     CHECK (staff_day IN ('off', 'paid', 'work')),
  notes            TEXT,
  school_year_id   UUID REFERENCES school_years(school_year_id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT end_date_after_start CHECK (end_date IS NULL OR end_date >= start_date)
);

CREATE INDEX IF NOT EXISTS idx_calendar_events_school_date
  ON school_calendar_events(school, start_date);
-- Agenda Editor Feature Migration
-- Run this migration against your Supabase PostgreSQL database
-- Requires: school_calendar_migration.sql (Days to Remember pull from school_calendar_events)
-- Also create a private storage bucket named 'agendas' in Supabase.

CREATE TABLE IF NOT EXISTS agendas (
  agenda_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school               public.school NOT NULL,
  school_id            UUID REFERENCES schools(school_id),
  academic_year        VARCHAR(9) NOT NULL,
  title                VARCHAR(255) NOT NULL DEFAULT 'Student Agenda',
  start_month          SMALLINT NOT NULL DEFAULT 9 CHECK (start_month BETWEEN 1 AND 12),
  end_month            SMALLINT NOT NULL DEFAULT 6 CHECK (end_month BETWEEN 1 AND 12),
  footer_text          TEXT,
  include_notes_page   BOOLEAN NOT NULL DEFAULT true,
  evaluation_subjects  JSONB NOT NULL DEFAULT '[]'::jsonb,
  status               VARCHAR(20) NOT NULL DEFAULT 'draft'
                         CHECK (status IN ('draft', 'generating', 'generated', 'failed')),
  generated_file_path  TEXT,
  generated_page_count INTEGER,
  generated_at         TIMESTAMPTZ,
  generation_error     TEXT,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(school, academic_year)
);

CREATE INDEX IF NOT EXISTS idx_agendas_school ON agendas(school);

CREATE TABLE IF NOT EXISTS agenda_months (
  agenda_month_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agenda_id       UUID NOT NULL REFERENCES agendas(agenda_id) ON DELETE CASCADE,
  month           SMALLINT NOT NULL CHECK (month BETWEEN 1 AND 12),
  quotes          JSONB NOT NULL DEFAULT '[]'::jsonb,
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(agenda_id, month)
);

CREATE TABLE IF NOT EXISTS agenda_custom_pages (
  page_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  agenda_id    UUID NOT NULL REFERENCES agendas(agenda_id) ON DELETE CASCADE,
  anchor       VARCHAR(10) NOT NULL CHECK (anchor IN ('intro', 'month', 'closing')),
  anchor_month SMALLINT CHECK (anchor_month BETWEEN 1 AND 12),
  sort_order   INTEGER NOT NULL DEFAULT 0,
  title        VARCHAR(255),
  file_path    TEXT NOT NULL,
  file_type    VARCHAR(10) NOT NULL CHECK (file_type IN ('pdf', 'image')),
  mime_type    VARCHAR(100),
  page_count   INTEGER NOT NULL DEFAULT 1,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT anchor_month_required CHECK (anchor <> 'month' OR anchor_month IS NOT NULL)
);

CREATE INDEX IF NOT EXISTS idx_agenda_custom_pages_agenda
  ON agenda_custom_pages(agenda_id, anchor, anchor_month, sort_order);

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS fit_mode VARCHAR(10) NOT NULL DEFAULT 'contain'
  CHECK (fit_mode IN ('contain', 'cover'));

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS zoom NUMERIC(5,3) NOT NULL DEFAULT 1
  CHECK (zoom >= 0.2 AND zoom <= 4);
ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS offset_x NUMERIC(6,4) NOT NULL DEFAULT 0
  CHECK (offset_x >= -1 AND offset_x <= 1);
ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS offset_y NUMERIC(6,4) NOT NULL DEFAULT 0
  CHECK (offset_y >= -1 AND offset_y <= 1);

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS zoom_y NUMERIC(5,3)
  CHECK (zoom_y IS NULL OR (zoom_y >= 0.2 AND zoom_y <= 4));

ALTER TABLE agendas
  ADD COLUMN IF NOT EXISTS theme JSONB NOT NULL DEFAULT '{}'::jsonb;

-- ─── Schedule Planner (from schedule_planner_migration.sql) ─────────

-- Per-school planner defaults (one row per school)
CREATE TABLE IF NOT EXISTS planner_settings (
  planner_settings_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                   school NOT NULL,
  school_id                UUID REFERENCES schools(school_id),
  default_duration_minutes SMALLINT NOT NULL DEFAULT 40 CHECK (default_duration_minutes BETWEEN 5 AND 480),
  snap_minutes             SMALLINT NOT NULL DEFAULT 5 CHECK (snap_minutes IN (1, 5, 10, 15)),
  school_year_id           UUID REFERENCES school_years(school_year_id),
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT planner_settings_school_year_key UNIQUE (school, school_year_id)
);

-- Teacher profiles for the planner (user/staff links optional)
CREATE TABLE IF NOT EXISTS planner_teachers (
  planner_teacher_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school             school NOT NULL,
  school_id          UUID REFERENCES schools(school_id),
  user_id            UUID REFERENCES users(user_id) ON DELETE SET NULL,
  staff_id           UUID REFERENCES staff(staff_id) ON DELETE SET NULL,
  display_name       VARCHAR(255) NOT NULL,
  is_full_time       BOOLEAN NOT NULL DEFAULT true,
  max_weekly_minutes INTEGER CHECK (max_weekly_minutes IS NULL OR max_weekly_minutes > 0),
  daily_spare_minutes SMALLINT CHECK (daily_spare_minutes IS NULL OR daily_spare_minutes > 0),
  allowed_days       JSONB NOT NULL DEFAULT '[1,2,3,4,5]'::jsonb,
  excluded_windows   JSONB NOT NULL DEFAULT '[]'::jsonb,
  notes              TEXT,
  school_year_id     UUID REFERENCES school_years(school_year_id),
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(school, school_year_id, display_name)
);
CREATE INDEX IF NOT EXISTS idx_planner_teachers_school ON planner_teachers(school);
CREATE INDEX IF NOT EXISTS idx_planner_teachers_user ON planner_teachers(user_id);

-- Shared rooms (gym, lab, prayer hall)
CREATE TABLE IF NOT EXISTS planner_rooms (
  room_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  school_id     UUID REFERENCES schools(school_id),
  name          VARCHAR(255) NOT NULL,
  capacity_note VARCHAR(255),
  school_year_id UUID REFERENCES school_years(school_year_id),
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(school, school_year_id, name)
);
CREATE INDEX IF NOT EXISTS idx_planner_rooms_school ON planner_rooms(school);

-- Homeroom cohorts being scheduled (planner-owned, not the classes table)
CREATE TABLE IF NOT EXISTS planner_class_groups (
  class_group_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  school_id      UUID REFERENCES schools(school_id),
  name           VARCHAR(255) NOT NULL,
  grade          VARCHAR(20),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  school_year_id UUID REFERENCES school_years(school_year_id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(school, school_year_id, name)
);
CREATE INDEX IF NOT EXISTS idx_planner_class_groups_school ON planner_class_groups(school);

-- Course requirements per class group
CREATE TABLE IF NOT EXISTS planner_courses (
  course_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                school NOT NULL,
  school_id             UUID REFERENCES schools(school_id),
  class_group_id        UUID NOT NULL REFERENCES planner_class_groups(class_group_id) ON DELETE CASCADE,
  name                  VARCHAR(255) NOT NULL,
  sessions_per_week     SMALLINT NOT NULL CHECK (sessions_per_week BETWEEN 1 AND 20),
  duration_minutes      SMALLINT CHECK (duration_minutes IS NULL OR duration_minutes BETWEEN 5 AND 480),
  max_per_day           SMALLINT NOT NULL DEFAULT 1 CHECK (max_per_day BETWEEN 1 AND 20),
  assigned_teacher_id   UUID REFERENCES planner_teachers(planner_teacher_id) ON DELETE SET NULL,
  candidate_teacher_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  required_room_id      UUID REFERENCES planner_rooms(room_id) ON DELETE SET NULL,
  school_year_id        UUID REFERENCES school_years(school_year_id),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_planner_courses_group ON planner_courses(class_group_id);
CREATE INDEX IF NOT EXISTS idx_planner_courses_school ON planner_courses(school);

-- Per-day fillable time ranges (minutes from midnight, ISO weekday 1=Mon)
CREATE TABLE IF NOT EXISTS planner_day_templates (
  day_template_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_id       UUID REFERENCES schools(school_id),
  day_of_week     SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  fillable_ranges JSONB NOT NULL DEFAULT '[]'::jsonb,
  school_year_id  UUID REFERENCES school_years(school_year_id),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(school, school_year_id, day_of_week)
);

-- Fixed blocks (lunch, prayer, recess); empty class_group_ids = school-wide,
-- otherwise a JSONB array of the class_group_ids it applies to
CREATE TABLE IF NOT EXISTS planner_fixed_blocks (
  fixed_block_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_id       UUID REFERENCES schools(school_id),
  class_group_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  label          VARCHAR(255) NOT NULL,
  day_of_week    SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  start_min      SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min        SMALLINT NOT NULL CHECK (end_min > start_min AND end_min <= 1440),
  school_year_id UUID REFERENCES school_years(school_year_id),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_planner_fixed_blocks_school ON planner_fixed_blocks(school, day_of_week);

-- Named schedule drafts + the one published schedule per school.
-- sessions: [{courseId, courseName, classGroupId, teacherId, roomId,
--             day, startMin, endMin, pinned}]
CREATE TABLE IF NOT EXISTS planner_schedules (
  schedule_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_id       UUID REFERENCES schools(school_id),
  name            VARCHAR(255) NOT NULL,
  status          VARCHAR(20) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published')),
  sessions        JSONB NOT NULL DEFAULT '[]'::jsonb,
  diagnostics     JSONB,
  config_snapshot JSONB,
  share_token     UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  published_at    TIMESTAMPTZ,
  school_year_id  UUID REFERENCES school_years(school_year_id),
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_planner_schedules_school ON planner_schedules(school);
-- One published schedule per (school, year), not per school, so publishing
-- in a new year doesn't collide with an older year's published schedule.
CREATE UNIQUE INDEX IF NOT EXISTS uniq_planner_published_per_school_year
  ON planner_schedules(school, school_year_id) WHERE status = 'published';

-- Materialized on publish so the teacher widget and public page hit
-- indexed rows instead of scanning JSONB
CREATE TABLE IF NOT EXISTS planner_schedule_sessions (
  session_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id        UUID NOT NULL REFERENCES planner_schedules(schedule_id) ON DELETE CASCADE,
  school             school NOT NULL,
  school_id          UUID REFERENCES schools(school_id),
  class_group_id     UUID REFERENCES planner_class_groups(class_group_id) ON DELETE SET NULL,
  class_group_name   VARCHAR(255) NOT NULL,
  course_name        VARCHAR(255) NOT NULL,
  planner_teacher_id UUID REFERENCES planner_teachers(planner_teacher_id) ON DELETE SET NULL,
  teacher_user_id    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  teacher_name       VARCHAR(255) NOT NULL,
  room_name          VARCHAR(255),
  day_of_week        SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  start_min          SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min            SMALLINT NOT NULL CHECK (end_min > start_min AND end_min <= 1440),
  school_year_id     UUID REFERENCES school_years(school_year_id)
);
CREATE INDEX IF NOT EXISTS idx_pss_schedule ON planner_schedule_sessions(schedule_id);
CREATE INDEX IF NOT EXISTS idx_pss_teacher ON planner_schedule_sessions(teacher_user_id, day_of_week);

-- ─── Schedule Planner v3 (from schedule_planner_v3_migration.sql) ───────

ALTER TABLE planner_teachers
  ADD COLUMN IF NOT EXISTS max_days_per_week SMALLINT
  CHECK (max_days_per_week IS NULL OR max_days_per_week BETWEEN 1 AND 7);

-- ─── Schedule Planner v4 (from schedule_planner_v4_migration.sql) ───────

ALTER TABLE planner_teachers
  ADD COLUMN IF NOT EXISTS max_spares_per_day SMALLINT
  CHECK (max_spares_per_day IS NULL OR max_spares_per_day >= 0),
  ADD COLUMN IF NOT EXISTS avoid_adjacent_spares BOOLEAN;

-- ─── Schedule Planner v5 (from schedule_planner_v5_migration.sql) ───────

ALTER TABLE planner_courses
  ADD COLUMN IF NOT EXISTS max_repeat_days SMALLINT
  CHECK (max_repeat_days IS NULL OR max_repeat_days >= 0);

CREATE TABLE IF NOT EXISTS planner_period_rules (
  rule_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  school_id      UUID REFERENCES schools(school_id),
  school_year_id UUID REFERENCES school_years(school_year_id),
  teacher_id     UUID NOT NULL REFERENCES planner_teachers(planner_teacher_id) ON DELETE CASCADE,
  class_group_id UUID REFERENCES planner_class_groups(class_group_id) ON DELETE CASCADE,
  kind           VARCHAR(10) NOT NULL CHECK (kind IN ('teach', 'free')),
  start_min      SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min        SMALLINT NOT NULL CHECK (end_min > start_min AND end_min <= 1440),
  min_per_week   SMALLINT NOT NULL CHECK (min_per_week BETWEEN 1 AND 7),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT teach_rules_need_class CHECK (kind != 'teach' OR class_group_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS idx_planner_period_rules_school
  ON planner_period_rules(school, school_year_id);

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS show_page_number BOOLEAN NOT NULL DEFAULT true;

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS stamp_config JSONB NOT NULL DEFAULT '{}'::jsonb;

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS page_from INTEGER NOT NULL DEFAULT 0
  CHECK (page_from >= 0);

ALTER TABLE agenda_custom_pages
  ADD COLUMN IF NOT EXISTS excluded_pages JSONB NOT NULL DEFAULT '[]'::jsonb;

-- ─── Schedule Planner v6 (from schedule_planner_v6_migration.sql) ───────

CREATE TABLE IF NOT EXISTS planner_schedule_fixed_blocks (
  snapshot_block_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  schedule_id        UUID NOT NULL REFERENCES planner_schedules(schedule_id) ON DELETE CASCADE,
  school             school NOT NULL,
  school_id          UUID REFERENCES schools(school_id),
  class_group_ids    JSONB NOT NULL DEFAULT '[]'::jsonb,
  label              VARCHAR(255) NOT NULL,
  day_of_week        SMALLINT NOT NULL CHECK (day_of_week BETWEEN 1 AND 7),
  start_min          SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min            SMALLINT NOT NULL CHECK (end_min > start_min AND end_min <= 1440),
  school_year_id     UUID REFERENCES school_years(school_year_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_psfb_schedule ON planner_schedule_fixed_blocks(schedule_id);

-- ─── Schedule Planner v8 (from schedule_planner_v8_bell_times_migration.sql) ─

ALTER TABLE planner_schedules
  ADD COLUMN IF NOT EXISTS bell_times JSONB,
  ADD COLUMN IF NOT EXISTS source_schedule_id UUID
    REFERENCES planner_schedules(schedule_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS go_live_on DATE,
  ADD COLUMN IF NOT EXISTS go_live_status VARCHAR(16)
    CHECK (go_live_status IN ('pending', 'running', 'done', 'failed')),
  ADD COLUMN IF NOT EXISTS go_live_attempts SMALLINT NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS go_live_error TEXT,
  ADD COLUMN IF NOT EXISTS effective_from DATE,
  ADD COLUMN IF NOT EXISTS effective_to DATE;
CREATE INDEX IF NOT EXISTS idx_planner_schedules_go_live
  ON planner_schedules (go_live_on) WHERE go_live_status = 'pending';
CREATE UNIQUE INDEX IF NOT EXISTS uniq_planner_go_live_per_school_year
  ON planner_schedules (school, school_year_id) WHERE go_live_status IN ('pending', 'running');

-- ─── Schedule Planner v9 (from schedule_planner_v9_rules_migration.sql) ─

ALTER TABLE planner_courses
  ADD COLUMN IF NOT EXISTS class_group_ids UUID[],
  ADD COLUMN IF NOT EXISTS parallel_group VARCHAR(100);
ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_class_group_ids_owner_first
  CHECK (class_group_ids IS NULL OR class_group_ids[1] = class_group_id);
ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_parallel_group_not_blank
  CHECK (parallel_group IS NULL OR btrim(parallel_group) <> '');
ALTER TABLE planner_schedule_sessions
  ADD COLUMN IF NOT EXISTS class_group_ids UUID[],
  ADD COLUMN IF NOT EXISTS class_group_names TEXT[];

CREATE TABLE IF NOT EXISTS planner_rules (
  rule_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  school_id      UUID REFERENCES schools(school_id),
  school_year_id UUID NOT NULL REFERENCES school_years(school_year_id),
  kind           VARCHAR(32) NOT NULL
    CHECK (kind IN ('window', 'availability', 'spread', 'consecutive', 'load', 'same_time', 'order', 'avoid_after')),
  strength       VARCHAR(8) NOT NULL CHECK (strength IN ('must', 'prefer')),
  weight         SMALLINT CHECK (weight IS NULL OR weight >= 1),
  target         JSONB NOT NULL DEFAULT '{}'::jsonb,
  params         JSONB NOT NULL DEFAULT '{}'::jsonb,
  source         JSONB,
  text           TEXT,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_planner_rules_school ON planner_rules (school, school_year_id);
ALTER TABLE planner_rules ENABLE ROW LEVEL SECURITY;

-- Timetable bridge (timetable_bridge_migration.sql): the planner as a setup,
-- and backups of it before an import replaces it.
ALTER TABLE planner_teachers
  ADD COLUMN IF NOT EXISTS role TEXT,
  ADD COLUMN IF NOT EXISTS max_lessons_per_day INTEGER
    CHECK (max_lessons_per_day IS NULL OR max_lessons_per_day >= 1),
  ADD COLUMN IF NOT EXISTS max_lessons_per_week INTEGER
    CHECK (max_lessons_per_week IS NULL OR max_lessons_per_week >= 1);
ALTER TABLE planner_fixed_blocks ADD COLUMN IF NOT EXISTS break_key TEXT;
ALTER TABLE planner_day_templates ADD COLUMN IF NOT EXISTS label TEXT;
DO $$
DECLARE c record;
BEGIN
  FOR c IN
    SELECT conname FROM pg_constraint
    WHERE conrelid = 'planner_courses'::regclass AND contype = 'c'
      AND (pg_get_constraintdef(oid) LIKE '%sessions_per_week <= 20)%'
        OR pg_get_constraintdef(oid) LIKE '%max_per_day <= 20)%')
  LOOP
    EXECUTE format('ALTER TABLE planner_courses DROP CONSTRAINT %I', c.conname);
  END LOOP;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_sessions_per_week_range') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_sessions_per_week_range
      CHECK (sessions_per_week BETWEEN 1 AND 2000);
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'planner_courses_max_per_day_range') THEN
    ALTER TABLE planner_courses ADD CONSTRAINT planner_courses_max_per_day_range
      CHECK (max_per_day BETWEEN 1 AND 2000);
  END IF;
END $$;
CREATE TABLE IF NOT EXISTS planner_setup_backups (
  id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  school_year_id UUID NOT NULL REFERENCES school_years(school_year_id),
  setup          JSONB NOT NULL,
  reason         TEXT NOT NULL,
  created_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_planner_setup_backups_year
  ON planner_setup_backups (school, school_year_id, created_at DESC);
ALTER TABLE planner_setup_backups ENABLE ROW LEVEL SECURITY;

-- ─── Assessment Publishing (from assessment_publish_migration.sql) ─────

ALTER TABLE assessments ADD COLUMN IF NOT EXISTS is_published BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS published_at TIMESTAMPTZ;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS published_by UUID REFERENCES users(user_id);
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS publication_batch_id UUID;
ALTER TABLE assessments ADD COLUMN IF NOT EXISTS parent_comment TEXT;
CREATE INDEX IF NOT EXISTS idx_assessments_class_published ON assessments(class_id, is_published);

CREATE TABLE IF NOT EXISTS assessment_publication_batches (
  batch_id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id              UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  school                school NOT NULL,
  action                VARCHAR(10) NOT NULL CHECK (action IN ('publish', 'unpublish')),
  assessment_ids        UUID[] NOT NULL,
  batch_comment         TEXT,
  triggered_by          UUID REFERENCES users(user_id),
  student_warning_count INTEGER NOT NULL DEFAULT 0,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assessment_publication_batches_class
  ON assessment_publication_batches(class_id, created_at DESC);

CREATE TABLE IF NOT EXISTS assessment_publication_emails (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  batch_id        UUID NOT NULL REFERENCES assessment_publication_batches(batch_id) ON DELETE CASCADE,
  student_id      UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  sent_by         UUID REFERENCES users(user_id),
  email_addresses JSONB NOT NULL,
  assessment_ids  UUID[] NOT NULL,
  school          school NOT NULL,
  status          VARCHAR(10) NOT NULL DEFAULT 'sent'
                    CHECK (status IN ('sent', 'failed', 'skipped')),
  error_message   TEXT,
  sent_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_assessment_publication_emails_batch
  ON assessment_publication_emails(batch_id);

CREATE TABLE IF NOT EXISTS ai_weekly_summaries (
  id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  student_id   UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  week_start   DATE NOT NULL,
  content      TEXT NOT NULL,
  model        TEXT NOT NULL DEFAULT 'gpt-4o-mini',
  generated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (student_id, week_start)
);

ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ;

-- Mirrors staff_work_schedules_migration.sql + staff_pay_schedules_migration.sql
CREATE TABLE IF NOT EXISTS staff_work_schedules (
  user_id       UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  school        school NOT NULL,
  work_days     SMALLINT[] CHECK (
    work_days IS NULL OR (cardinality(work_days) > 0 AND work_days <@ ARRAY[1,2,3,4,5,6,7]::SMALLINT[])
  ),
  hours_per_day NUMERIC(4,2) CHECK (hours_per_day > 0 AND hours_per_day <= 24),
  updated_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_work_schedules_not_empty CHECK (work_days IS NOT NULL OR hours_per_day IS NOT NULL)
);

-- Mirrors staff_pay_schedules_migration.sql
CREATE TABLE IF NOT EXISTS staff_pay_schedules (
  school                   school PRIMARY KEY,
  frequency                TEXT NOT NULL CHECK (frequency IN ('MONTHLY', 'SEMI_MONTHLY', 'BIWEEKLY', 'WEEKLY')),
  pay_day_of_month         SMALLINT CHECK (pay_day_of_month BETWEEN 1 AND 31),
  second_pay_day_of_month  SMALLINT CHECK (second_pay_day_of_month BETWEEN 1 AND 31),
  anchor_pay_date          DATE,
  default_hours_per_day    NUMERIC(4,2) NOT NULL DEFAULT 7.5 CHECK (default_hours_per_day > 0 AND default_hours_per_day <= 24),
  work_day_start           TIME,
  updated_by               UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_pay_schedules_shape CHECK (
    (frequency = 'MONTHLY'      AND pay_day_of_month IS NOT NULL) OR
    (frequency = 'SEMI_MONTHLY' AND pay_day_of_month IS NOT NULL AND second_pay_day_of_month IS NOT NULL
                                AND second_pay_day_of_month <> pay_day_of_month) OR
    (frequency IN ('BIWEEKLY', 'WEEKLY') AND anchor_pay_date IS NOT NULL)
  )
);

ALTER TABLE teacher_attendance
  ADD COLUMN IF NOT EXISTS hours NUMERIC(4,2) CHECK (hours >= 0 AND hours <= 24);

-- ─── Finance / QuickBooks (from finance_qbo_migration.sql) ─────────────


-- ─── Connection: one QBO company (realm) per school, one school per realm ───
CREATE TABLE IF NOT EXISTS finance_qbo_connections (
  connection_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                  school NOT NULL UNIQUE,
  realm_id                TEXT NOT NULL UNIQUE CHECK (realm_id ~ '^[0-9]+$'),
  company_name            TEXT,
  -- AES-256-GCM under QBO_TOKEN_ENC_KEY. Never logged, never returned by the API.
  refresh_token           TEXT,
  refresh_token_version   INTEGER NOT NULL DEFAULT 0,
  access_token            TEXT,
  access_token_expires_at TIMESTAMPTZ,
  status                  VARCHAR(20) NOT NULL DEFAULT 'active'
                          CHECK (status IN ('active','needs_reconnect','disconnected')),
  -- Per-school knobs: QBO item ids, backfill start, subsidy note prefixes, grant label.
  settings                JSONB NOT NULL DEFAULT '{}'::jsonb,
  cdc_cursor              TIMESTAMPTZ,
  backfill_completed_at   TIMESTAMPTZ,
  last_success_at         TIMESTAMPTZ,
  last_error              TEXT,
  consecutive_failures    INTEGER NOT NULL DEFAULT 0,
  alerted_at              TIMESTAMPTZ,
  connected_by            UUID REFERENCES users(user_id) ON DELETE SET NULL,
  connected_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (school, realm_id)
);

-- ─── Families (SchoolMule side, per school year) ───
CREATE TABLE IF NOT EXISTS families (
  family_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                   school NOT NULL,
  school_year_id           UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  name                     TEXT NOT NULL,
  is_subsidy               BOOLEAN NOT NULL DEFAULT false,
  is_teacher               BOOLEAN NOT NULL DEFAULT false,
  expected_monthly_parent  NUMERIC(12,2),
  expected_monthly_subsidy NUMERIC(12,2),
  notes                    TEXT,
  roster_family_no         INTEGER,
  created_by               UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at               TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (school, family_id)                          -- target of the school-carrying FK below
);
CREATE INDEX IF NOT EXISTS idx_families_year ON families (school, school_year_id);
CREATE UNIQUE INDEX IF NOT EXISTS uq_families_roster_no
  ON families (school, school_year_id, roster_family_no) WHERE roster_family_no IS NOT NULL;

-- Which QBO customer bills the family, with date ranges so a mid-year switch
-- keeps old invoices attached and a re-used customer is never double counted.
CREATE TABLE IF NOT EXISTS family_customer_links (
  link_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           school NOT NULL,
  family_id        UUID NOT NULL,
  -- Denormalized from the family: families are per year, so "one open link per
  -- customer" must be per year too, or last year's links block this year's.
  school_year_id   UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  qbo_customer_id  TEXT NOT NULL CHECK (qbo_customer_id ~ '^[0-9]+$'),
  effective_from   DATE NOT NULL,
  effective_to     DATE,
  created_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (effective_to IS NULL OR effective_to >= effective_from),
  -- A link can only point at a family of the same school.
  FOREIGN KEY (school, family_id) REFERENCES families(school, family_id) ON DELETE CASCADE
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_fcl_open_per_family
  ON family_customer_links (family_id) WHERE effective_to IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_fcl_open_per_customer
  ON family_customer_links (school, school_year_id, qbo_customer_id) WHERE effective_to IS NULL;
CREATE INDEX IF NOT EXISTS idx_fcl_customer ON family_customer_links (school, qbo_customer_id);

-- Students are per-year rows, so UNIQUE(student_id) = one family per student per year.
CREATE TABLE IF NOT EXISTS family_students (
  family_id   UUID NOT NULL REFERENCES families(family_id) ON DELETE CASCADE,
  student_id  UUID NOT NULL UNIQUE REFERENCES students(student_id) ON DELETE CASCADE,
  added_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (family_id, student_id)
);

-- A student can only join a family of its own school and school year. The
-- insert SQL enforces this too; the trigger is defense in depth for the
-- seeder and rollover paths that write SQL directly.
CREATE OR REPLACE FUNCTION trg_family_students_same_year_fn() RETURNS trigger AS $$
BEGIN
  IF NOT EXISTS (
    SELECT 1 FROM students s JOIN families f ON f.family_id = NEW.family_id
    WHERE s.student_id = NEW.student_id
      AND s.school = f.school AND s.school_year_id = f.school_year_id
  ) THEN
    RAISE EXCEPTION 'student % is not in the same school and school year as family %', NEW.student_id, NEW.family_id
      USING ERRCODE = '23514';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_family_students_same_year ON family_students;
CREATE TRIGGER trg_family_students_same_year
  BEFORE INSERT OR UPDATE ON family_students
  FOR EACH ROW EXECUTE FUNCTION trg_family_students_same_year_fn();

CREATE TABLE IF NOT EXISTS family_contacts (
  contact_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  family_id   UUID NOT NULL REFERENCES families(family_id) ON DELETE CASCADE,
  name        TEXT,
  email       TEXT,
  phone       TEXT,
  relation    VARCHAR(20) CHECK (relation IS NULL OR relation IN ('mother','father','guardian','other')),
  is_primary  BOOLEAN NOT NULL DEFAULT false,
  user_id     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  source      VARCHAR(20) NOT NULL DEFAULT 'manual' CHECK (source IN ('roster','student_record','manual')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (name IS NOT NULL OR email IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_family_contacts_email   ON family_contacts (family_id, lower(email)) WHERE email IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_family_contacts_primary ON family_contacts (family_id) WHERE is_primary;
CREATE INDEX IF NOT EXISTS idx_family_contacts_email ON family_contacts (lower(email));
CREATE INDEX IF NOT EXISTS idx_family_contacts_user  ON family_contacts (user_id) WHERE user_id IS NOT NULL;

-- Append-only history of link/contact changes. No FK on family_id so it survives deletion.
CREATE TABLE IF NOT EXISTS family_link_audit (
  audit_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school              school NOT NULL,
  school_year_id      UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  family_id           UUID,
  family_name         TEXT NOT NULL,
  action              VARCHAR(30) NOT NULL CHECK (action IN (
                        'family_create','family_update','family_delete',
                        'customer_link','customer_unlink',
                        'student_add','student_remove',
                        'contact_add','contact_update','contact_remove',
                        'invoice_kind_override','seed',
                        'manual_credit_set','manual_credit_remove')),
  old_qbo_customer_id TEXT,
  new_qbo_customer_id TEXT,
  student_id          UUID,
  invoice_qbo_id      TEXT,
  details             JSONB,
  actor_user_id       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_family_link_audit_family ON family_link_audit (school, family_id, created_at DESC);

-- ─── QBO cache (read-only mirror; latest raw payload kept on each row) ───
CREATE TABLE IF NOT EXISTS qbo_customers (
  school               school NOT NULL,
  realm_id             TEXT NOT NULL,
  qbo_id               TEXT NOT NULL CHECK (qbo_id ~ '^[0-9]+$'),
  display_name         TEXT NOT NULL,
  fully_qualified_name TEXT,
  parent_qbo_id        TEXT,
  is_sub_customer      BOOLEAN NOT NULL DEFAULT false,
  active               BOOLEAN NOT NULL DEFAULT true,
  balance              NUMERIC(12,2),               -- display only; NEVER used in math
  emails               TEXT[] NOT NULL DEFAULT '{}',
  phone                TEXT,
  sync_token           INTEGER,
  last_updated_time    TIMESTAMPTZ NOT NULL,
  deleted_at           TIMESTAMPTZ,
  raw                  JSONB NOT NULL,
  synced_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (school, qbo_id),
  FOREIGN KEY (school, realm_id) REFERENCES finance_qbo_connections(school, realm_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_qbo_customers_name   ON qbo_customers (school, lower(display_name));
CREATE INDEX IF NOT EXISTS idx_qbo_customers_emails ON qbo_customers USING GIN (emails);

CREATE TABLE IF NOT EXISTS qbo_invoices (
  school             school NOT NULL,
  realm_id           TEXT NOT NULL,
  qbo_id             TEXT NOT NULL CHECK (qbo_id ~ '^[0-9]+$'),
  doc_number         TEXT,
  customer_qbo_id    TEXT NOT NULL,
  txn_date           DATE NOT NULL,
  due_date           DATE,
  month_key          DATE GENERATED ALWAYS AS (make_date(extract(year from txn_date)::int, extract(month from txn_date)::int, 1)) STORED,
  total_amt          NUMERIC(12,2) NOT NULL,
  balance            NUMERIC(12,2) NOT NULL,
  email_status       VARCHAR(20),
  private_note       TEXT,
  customer_memo      TEXT,
  recurring_ref      TEXT,
  sync_token         INTEGER,
  last_updated_time  TIMESTAMPTZ NOT NULL,
  is_voided          BOOLEAN NOT NULL DEFAULT false,
  deleted_at         TIMESTAMPTZ,
  -- Classification: derived on every upsert; a manual override wins.
  kind_auto          VARCHAR(20) NOT NULL CHECK (kind_auto IN ('parent','subsidy_grant','subsidy_school','other')),
  kind_override      VARCHAR(20) CHECK (kind_override IN ('parent','subsidy_grant','subsidy_school','other')),
  kind               VARCHAR(20) GENERATED ALWAYS AS (COALESCE(kind_override, kind_auto)) STORED,
  override_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  override_at        TIMESTAMPTZ,
  raw                JSONB NOT NULL,
  synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (school, qbo_id),
  FOREIGN KEY (school, realm_id) REFERENCES finance_qbo_connections(school, realm_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_qbo_invoices_customer_month ON qbo_invoices (school, customer_qbo_id, month_key);
CREATE INDEX IF NOT EXISTS idx_qbo_invoices_month ON qbo_invoices (school, month_key) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_qbo_invoices_open  ON qbo_invoices (school, due_date) WHERE balance > 0 AND deleted_at IS NULL;

CREATE TABLE IF NOT EXISTS qbo_invoice_lines (
  school          school NOT NULL,
  invoice_qbo_id  TEXT NOT NULL,
  line_num        INTEGER NOT NULL,
  line_id         TEXT,
  detail_type     TEXT,
  description     TEXT,
  amount          NUMERIC(12,2) NOT NULL DEFAULT 0,
  item_ref        TEXT,
  item_name       TEXT,
  qty             NUMERIC(12,4),
  unit_price      NUMERIC(12,2),
  student_hint    TEXT,
  PRIMARY KEY (school, invoice_qbo_id, line_num),
  FOREIGN KEY (school, invoice_qbo_id) REFERENCES qbo_invoices(school, qbo_id) ON DELETE CASCADE
);

CREATE TABLE IF NOT EXISTS qbo_payments (
  school             school NOT NULL,
  realm_id           TEXT NOT NULL,
  qbo_id             TEXT NOT NULL CHECK (qbo_id ~ '^[0-9]+$'),
  customer_qbo_id    TEXT NOT NULL,
  txn_date           DATE NOT NULL,
  total_amt          NUMERIC(12,2) NOT NULL,
  unapplied_amt      NUMERIC(12,2) NOT NULL DEFAULT 0,
  payment_method     TEXT,
  payment_ref_num    TEXT,
  private_note       TEXT,
  deposit_account    TEXT,
  sync_token         INTEGER,
  last_updated_time  TIMESTAMPTZ NOT NULL,
  deleted_at         TIMESTAMPTZ,
  raw                JSONB NOT NULL,
  synced_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  PRIMARY KEY (school, qbo_id),
  FOREIGN KEY (school, realm_id) REFERENCES finance_qbo_connections(school, realm_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_qbo_payments_customer ON qbo_payments (school, customer_qbo_id, txn_date);

-- Payment.Line[].LinkedTxn where TxnType = 'Invoice'. Rebuilt per payment on
-- every upsert. No FK to qbo_invoices: the invoice may be outside the window.
CREATE TABLE IF NOT EXISTS qbo_payment_applications (
  school          school NOT NULL,
  payment_qbo_id  TEXT NOT NULL,
  invoice_qbo_id  TEXT NOT NULL,
  amount          NUMERIC(12,2) NOT NULL,
  PRIMARY KEY (school, payment_qbo_id, invoice_qbo_id),
  FOREIGN KEY (school, payment_qbo_id) REFERENCES qbo_payments(school, qbo_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_qpa_invoice ON qbo_payment_applications (school, invoice_qbo_id);

-- ─── Sync outbox + run log ───
CREATE TABLE IF NOT EXISTS finance_sync_jobs (
  job_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  kind            VARCHAR(20) NOT NULL CHECK (kind IN ('backfill','cdc','manual')),
  state           VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','running','failed')),
  attempts        INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_error      TEXT,
  claimed_at      TIMESTAMPTZ,                    -- lease: a stale 'running' claim is reclaimed
  failed_at       TIMESTAMPTZ,                    -- when the job gave up; drives the retry cooldown
  requested_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
-- One live job per school regardless of kind, so a Sync-now during the
-- scheduled tick coalesces and a running backfill suppresses cdc enqueues.
CREATE UNIQUE INDEX IF NOT EXISTS idx_finance_sync_jobs_live  ON finance_sync_jobs (school) WHERE state IN ('pending','running');
CREATE INDEX IF NOT EXISTS idx_finance_sync_jobs_ready ON finance_sync_jobs (next_attempt_at) WHERE state = 'pending';

CREATE TABLE IF NOT EXISTS finance_sync_runs (
  run_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school             school NOT NULL,
  job_id             UUID,
  kind               VARCHAR(20) NOT NULL CHECK (kind IN ('backfill','cdc','manual')),
  mode               VARCHAR(20) NOT NULL CHECK (mode IN ('full','cdc')),
  status             VARCHAR(20) NOT NULL DEFAULT 'running' CHECK (status IN ('running','success','failed')),
  started_at         TIMESTAMPTZ NOT NULL DEFAULT now(),
  finished_at        TIMESTAMPTZ,
  cursor_from        TIMESTAMPTZ,
  cursor_to          TIMESTAMPTZ,
  customers_upserted INTEGER NOT NULL DEFAULT 0,
  invoices_upserted  INTEGER NOT NULL DEFAULT 0,
  payments_upserted  INTEGER NOT NULL DEFAULT 0,
  deleted_flagged    INTEGER NOT NULL DEFAULT 0,
  api_calls          INTEGER NOT NULL DEFAULT 0,
  error              TEXT,
  triggered_by       UUID REFERENCES users(user_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_finance_sync_runs_school ON finance_sync_runs (school, started_at DESC);

-- Manual prepaid credits (finance_manual_credits_migration.sql)
CREATE TABLE IF NOT EXISTS finance_manual_credits (
  credit_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_year_id  UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  family_id       UUID NOT NULL,
  month_key       CHAR(7) NOT NULL CHECK (month_key ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  amount          NUMERIC(12,2) NOT NULL CHECK (amount > 0),
  note            TEXT,
  qbo_deposit_id  TEXT CHECK (qbo_deposit_id IS NULL OR qbo_deposit_id ~ '^[0-9]+$'),
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (family_id, month_key),
  FOREIGN KEY (school, family_id) REFERENCES families(school, family_id) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS idx_finance_manual_credits_year ON finance_manual_credits (school, school_year_id);



-- messaging_migration.sql: parent–teacher conversations + email outbox
--
--


CREATE TABLE IF NOT EXISTS conversations (
  conversation_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           school NOT NULL,
  student_id       UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  class_id         UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  assessment_id    UUID REFERENCES assessments(assessment_id) ON DELETE SET NULL,
  title            TEXT NOT NULL,                 -- snapshot of the assessment name
  status           VARCHAR(10) NOT NULL DEFAULT 'open' CHECK (status IN ('open','resolved')),
  created_by       UUID REFERENCES users(user_id),
  resolved_by      UUID REFERENCES users(user_id),
  resolved_at      TIMESTAMPTZ,
  last_message_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_conversations_anchor
  ON conversations(student_id, class_id, assessment_id) WHERE assessment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_conversations_class   ON conversations(class_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_student ON conversations(student_id, last_message_at DESC);
CREATE INDEX IF NOT EXISTS idx_conversations_school  ON conversations(school, last_message_at DESC);

CREATE TABLE IF NOT EXISTS messages (
  message_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
  sender_id        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  sender_role      VARCHAR(10) NOT NULL,          -- PARENT | TEACHER | ADMIN, snapshot
  kind             VARCHAR(10) NOT NULL DEFAULT 'message' CHECK (kind IN ('message','system')),
  body             TEXT NOT NULL,                 -- plain text; system lines are English text
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at        TIMESTAMPTZ,
  deleted_at       TIMESTAMPTZ,
  deleted_by       UUID REFERENCES users(user_id)
);
CREATE INDEX IF NOT EXISTS idx_messages_conversation ON messages(conversation_id, created_at);

CREATE TABLE IF NOT EXISTS message_attachments (
  attachment_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  message_id       UUID NOT NULL REFERENCES messages(message_id) ON DELETE CASCADE,
  file_path        TEXT NOT NULL,                 -- <SCHOOL>/<conversation_id>/<message_id>/<uuid>.<ext>
  file_name        TEXT NOT NULL,                 -- original name, for display
  mime_type        TEXT NOT NULL,
  size_bytes       INTEGER NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_message_attachments_message ON message_attachments(message_id);

CREATE TABLE IF NOT EXISTS conversation_participants (
  conversation_id  UUID NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  last_read_at     TIMESTAMPTZ,
  last_emailed_at  TIMESTAMPTZ,
  muted            BOOLEAN NOT NULL DEFAULT FALSE,
  PRIMARY KEY (conversation_id, user_id)
);

CREATE TABLE IF NOT EXISTS message_email_jobs (
  job_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id  UUID NOT NULL REFERENCES conversations(conversation_id) ON DELETE CASCADE,
  recipient_id     UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  school           school NOT NULL,
  send_after       TIMESTAMPTZ NOT NULL,
  status           VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_message_email_jobs_pending
  ON message_email_jobs(conversation_id, recipient_id) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_message_email_jobs_due ON message_email_jobs(send_after) WHERE status = 'pending';


-- messaging_phase2_migration.sql: general conversations + guardian invites


ALTER TABLE conversations ALTER COLUMN class_id DROP NOT NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS teacher_id UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS kind VARCHAR(12) NOT NULL DEFAULT 'assessment'
  CHECK (kind IN ('assessment','general'));

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_conversations_anchor') THEN
    ALTER TABLE conversations ADD CONSTRAINT chk_conversations_anchor
      CHECK (class_id IS NOT NULL OR teacher_id IS NOT NULL);
  END IF;
END $$;

CREATE INDEX IF NOT EXISTS idx_conversations_teacher
  ON conversations(teacher_id, last_message_at DESC) WHERE teacher_id IS NOT NULL;

ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS invited_at TIMESTAMPTZ;
ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS invite_reminded_at TIMESTAMPTZ;
ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS invited_by UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS invite_conversation_id UUID REFERENCES conversations(conversation_id) ON DELETE SET NULL;



-- announcements_migration.sql: announcements, attachments, reads, email outbox


CREATE TABLE IF NOT EXISTS announcements (
  announcement_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           school NOT NULL,
  school_year_id   UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  scope            VARCHAR(8) NOT NULL CHECK (scope IN ('class','grade','school','custom')),
  class_id         UUID REFERENCES classes(class_id) ON DELETE CASCADE,
  grade            TEXT,
  title            TEXT NOT NULL,
  body             TEXT NOT NULL,
  author_id        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  author_role      VARCHAR(10) NOT NULL,
  published_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  pinned_until     DATE,
  edited_at        TIMESTAMPTZ,
  deleted_at       TIMESTAMPTZ,
  deleted_by       UUID REFERENCES users(user_id),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ack_requested    BOOLEAN NOT NULL DEFAULT FALSE,
  CONSTRAINT chk_announcements_scope CHECK (
    (scope = 'class'  AND class_id IS NOT NULL) OR
    (scope = 'grade'  AND grade IS NOT NULL) OR
    (scope = 'school') OR
    (scope = 'custom'))
);
CREATE INDEX IF NOT EXISTS idx_announcements_school_year ON announcements(school, school_year_id, published_at DESC);
CREATE INDEX IF NOT EXISTS idx_announcements_class ON announcements(class_id) WHERE class_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS announcement_attachments (
  attachment_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id  UUID NOT NULL REFERENCES announcements(announcement_id) ON DELETE CASCADE,
  file_path        TEXT NOT NULL,
  file_name        TEXT NOT NULL,
  mime_type        TEXT NOT NULL,
  size_bytes       INTEGER NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_announcement_attachments_announcement ON announcement_attachments(announcement_id);

-- Per-user state only; a row's existence grants nothing.
CREATE TABLE IF NOT EXISTS announcement_reads (
  announcement_id  UUID NOT NULL REFERENCES announcements(announcement_id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  read_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (announcement_id, user_id)
);

-- One row per (announcement, email). recipient_id is NULL for email-only guardians.
CREATE TABLE IF NOT EXISTS announcement_email_jobs (
  job_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  announcement_id  UUID NOT NULL REFERENCES announcements(announcement_id) ON DELETE CASCADE,
  recipient_id     UUID REFERENCES users(user_id) ON DELETE CASCADE,
  recipient_email  TEXT NOT NULL,
  kind             VARCHAR(8) NOT NULL CHECK (kind IN ('account','invite','signup')),
  school           school NOT NULL,
  send_after       TIMESTAMPTZ NOT NULL,
  status           VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','sent','skipped','failed')),
  attempts         INTEGER NOT NULL DEFAULT 0,
  last_error       TEXT,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_announcement_email_jobs_recipient
  ON announcement_email_jobs(announcement_id, LOWER(recipient_email));
CREATE INDEX IF NOT EXISTS idx_announcement_email_jobs_due ON announcement_email_jobs(send_after) WHERE status = 'pending';

-- announcements_v2_migration.sql: hand-picked audiences and acknowledgements
CREATE TABLE IF NOT EXISTS announcement_students (
  announcement_id  UUID NOT NULL REFERENCES announcements(announcement_id) ON DELETE CASCADE,
  student_id       UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  added_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (announcement_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_announcement_students_student ON announcement_students(student_id);

CREATE TABLE IF NOT EXISTS announcement_acks (
  announcement_id  UUID NOT NULL REFERENCES announcements(announcement_id) ON DELETE CASCADE,
  user_id          UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  acked_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (announcement_id, user_id)
);

-- Observe console (from observe_migration.sql)
CREATE TABLE IF NOT EXISTS request_events (
  event_id        BIGSERIAL PRIMARY KEY,
  ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  request_id      TEXT,
  user_id         UUID,
  school          TEXT,
  role            TEXT,
  impersonator_id UUID,
  method          TEXT NOT NULL,
  route           TEXT NOT NULL,
  path            TEXT NOT NULL,
  status          SMALLINT NOT NULL,
  duration_ms     INTEGER NOT NULL,
  ip              TEXT,
  user_agent      TEXT,
  error_message   TEXT
);
CREATE INDEX IF NOT EXISTS request_events_ts_idx       ON request_events (ts DESC);
CREATE INDEX IF NOT EXISTS request_events_user_ts_idx  ON request_events (user_id, ts DESC);
CREATE INDEX IF NOT EXISTS request_events_route_ts_idx ON request_events (route, ts DESC);
CREATE INDEX IF NOT EXISTS request_events_err_ts_idx   ON request_events (ts DESC) WHERE status >= 400;

CREATE TABLE IF NOT EXISTS error_events (
  event_id    BIGSERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  source      TEXT NOT NULL,
  request_id  TEXT,
  user_id     UUID,
  school      TEXT,
  route       TEXT,
  message     TEXT NOT NULL,
  stack       TEXT,
  fingerprint TEXT NOT NULL,
  context     JSONB
);
CREATE INDEX IF NOT EXISTS error_events_ts_idx    ON error_events (ts DESC);
CREATE INDEX IF NOT EXISTS error_events_fp_ts_idx ON error_events (fingerprint, ts DESC);

CREATE TABLE IF NOT EXISTS client_events (
  event_id    BIGSERIAL PRIMARY KEY,
  ts          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  user_id     UUID,
  school      TEXT,
  role        TEXT,
  kind        TEXT NOT NULL,
  message     TEXT NOT NULL,
  stack       TEXT,
  page        TEXT,
  user_agent  TEXT,
  request_id  TEXT,
  status      SMALLINT,
  fingerprint TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS client_events_ts_idx    ON client_events (ts DESC);
CREATE INDEX IF NOT EXISTS client_events_fp_ts_idx ON client_events (fingerprint, ts DESC);

CREATE TABLE IF NOT EXISTS login_events (
  event_id   BIGSERIAL PRIMARY KEY,
  ts         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  email      TEXT NOT NULL,
  user_id    UUID,
  school     TEXT,
  outcome    TEXT NOT NULL,
  ip         TEXT,
  user_agent TEXT
);
CREATE INDEX IF NOT EXISTS login_events_ts_idx ON login_events (ts DESC);

-- Observe alerts (from observe_alerts_migration.sql)
-- One row per incident. At most one is open at a time (alert_incidents_one_open),
-- which is also how two replicas agree on a single incident.
CREATE TABLE IF NOT EXISTS alert_incidents (
  incident_id           UUID PRIMARY KEY,   -- generated in the worker, so an incident opened while the database was down keeps its id
  status                TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  tier                  TEXT NOT NULL CHECK (tier IN ('critical', 'warning', 'info')),
  title                 TEXT NOT NULL,
  subject               TEXT,               -- fixed by the first email; every later email threads on it
  opened_at             TIMESTAMPTZ NOT NULL,
  last_trip_at          TIMESTAMPTZ NOT NULL,
  resolved_at           TIMESTAMPTZ,
  reopen_count          INTEGER NOT NULL DEFAULT 0,
  -- What has been sent. Each is claimed with a conditional UPDATE before the
  -- send, so only one replica sends it.
  notified_at           TIMESTAMPTZ,
  notified_tier         TEXT CHECK (notified_tier IN ('critical', 'warning', 'info')),
  last_reminder_at      TIMESTAMPTZ,
  reopen_pending        BOOLEAN NOT NULL DEFAULT FALSE,
  recovered_notified_at TIMESTAMPTZ,
  summarized_at         TIMESTAMPTZ,
  rules                 JSONB NOT NULL DEFAULT '{}'::jsonb,  -- { ruleId: { name, tier, firstAt, lastAt, peak, summary } }
  stats                 JSONB NOT NULL DEFAULT '{}'::jsonb,  -- totals while open: failed requests, people, top errors
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS alert_incidents_one_open ON alert_incidents ((TRUE)) WHERE status = 'open';
CREATE INDEX IF NOT EXISTS alert_incidents_opened_idx ON alert_incidents (opened_at DESC);
ALTER TABLE alert_incidents ENABLE ROW LEVEL SECURITY;

-- Every email and push attempt. Also the ledger behind the hourly email cap,
-- so deleting an incident from the console keeps its rows (incident_id NULL).
CREATE TABLE IF NOT EXISTS alert_notifications (
  notification_id BIGSERIAL PRIMARY KEY,
  incident_id     UUID REFERENCES alert_incidents(incident_id) ON DELETE SET NULL,  -- NULL for tests, summaries, deleted incidents
  ts              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  channel         TEXT NOT NULL CHECK (channel IN ('email', 'push')),
  kind            TEXT NOT NULL CHECK (kind IN ('opened', 'escalated', 'reminder', 'reopened', 'recovered', 'summary', 'test')),
  ok              BOOLEAN NOT NULL,
  recipients      INTEGER NOT NULL DEFAULT 0,
  subject         TEXT,
  error           TEXT
);
CREATE INDEX IF NOT EXISTS alert_notifications_ts_idx ON alert_notifications (ts DESC);
CREATE INDEX IF NOT EXISTS alert_notifications_incident_idx ON alert_notifications (incident_id, ts);
ALTER TABLE alert_notifications ENABLE ROW LEVEL SECURITY;

-- The owner's changes to a built-in rule. NULL means "the rule's default".
CREATE TABLE IF NOT EXISTS alert_rule_overrides (
  rule_id     TEXT PRIMARY KEY,
  enabled     BOOLEAN,
  mode        TEXT CHECK (mode IN ('live', 'watch')),
  params      JSONB,                -- only the numbers that differ from the default
  muted_until TIMESTAMPTZ,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE alert_rule_overrides ENABLE ROW LEVEL SECURITY;

-- When each rule tripped (at most every 15 minutes per rule), live or not:
-- "last tripped" in the console and the record a watch-only week is judged on.
CREATE TABLE IF NOT EXISTS alert_rule_trips (
  trip_id BIGSERIAL PRIMARY KEY,
  rule_id TEXT NOT NULL,
  ts      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  mode    TEXT NOT NULL CHECK (mode IN ('live', 'watch', 'muted')),
  value   DOUBLE PRECISION,
  summary TEXT
);
CREATE INDEX IF NOT EXISTS alert_rule_trips_rule_ts_idx ON alert_rule_trips (rule_id, ts DESC);
ALTER TABLE alert_rule_trips ENABLE ROW LEVEL SECURITY;

-- One row per server start, for the crash-loop rule.
CREATE TABLE IF NOT EXISTS alert_boots (
  boot_id   BIGSERIAL PRIMARY KEY,
  booted_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS alert_boots_at_idx ON alert_boots (booted_at DESC);
ALTER TABLE alert_boots ENABLE ROW LEVEL SECURITY;

CREATE INDEX IF NOT EXISTS users_last_seen_idx ON users (last_seen_at DESC) WHERE last_seen_at IS NOT NULL;

-- student_portal_01_accounts.sql: student accounts, per-year login links,
-- parental consent and the school's classroom settings (RLS is migration-only).
ALTER TABLE students ADD COLUMN IF NOT EXISTS student_email TEXT;
CREATE INDEX IF NOT EXISTS idx_students_student_email ON students (LOWER(student_email)) WHERE student_email IS NOT NULL;

CREATE TABLE IF NOT EXISTS student_accounts (
  user_id                 UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  school                  school NOT NULL,
  qr_secret_hash          TEXT,
  qr_issued_at            TIMESTAMPTZ,
  qr_voided_at            TIMESTAMPTZ,
  consent_by              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  consent_at              TIMESTAMPTZ,
  consent_notice_version  TEXT,
  created_by              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS student_account_links (
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  student_id      UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  school_year_id  UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  linked_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, school_year_id),
  CONSTRAINT uq_student_account_links_student UNIQUE (student_id)
);

CREATE TABLE IF NOT EXISTS school_classroom_settings (
  school                         school PRIMARY KEY,
  enabled                        BOOLEAN NOT NULL DEFAULT FALSE,
  login_from_grade               TEXT NOT NULL DEFAULT '1'
    CHECK (login_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8')),
  qr_until_grade                 TEXT NOT NULL DEFAULT '3'
    CHECK (qr_until_grade IN ('JK','SK','1','2','3','4','5','6','7','8')),
  student_email_from_grade       TEXT DEFAULT '1'
    CHECK (student_email_from_grade IS NULL OR student_email_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8')),
  parents_read_private_comments  BOOLEAN NOT NULL DEFAULT TRUE,
  summary_dow                    SMALLINT NOT NULL DEFAULT 5 CHECK (summary_dow BETWEEN 0 AND 6),
  student_photos                 BOOLEAN NOT NULL DEFAULT FALSE,
  consent_notice_version         TEXT NOT NULL DEFAULT '2026-10',
  updated_by                     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at                     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE registration_field_mappings
  DROP CONSTRAINT IF EXISTS registration_field_mappings_target_field_check;
ALTER TABLE registration_field_mappings
  ADD CONSTRAINT registration_field_mappings_target_field_check CHECK (target_field IN (
    'name', 'grade', 'oen', 'dateOfBirth', 'medicalNotes', 'address',
    'healthCardNumber', 'emergencyContact',
    'motherName', 'motherEmail', 'motherPhone',
    'fatherName', 'fatherEmail', 'fatherPhone',
    'studentEmail'
  ));

-- student_portal_02_identity_avatars.sql: class identity (NULL = subject
-- default), class options and archive, avatars and profile photos.
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS banner_key         TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS banner_path        TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS icon_key           TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS color              TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS accept_late        BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS email_new_posts    BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS show_class_average BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS on_report_card     BOOLEAN NOT NULL DEFAULT TRUE;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS report_teacher_name TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS progress_comments_only BOOLEAN NOT NULL DEFAULT FALSE;  -- progress_report_layout_migration.sql
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS progress_goals     TEXT;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS archived_at        TIMESTAMPTZ;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS archived_by        UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE classes  ADD COLUMN IF NOT EXISTS copied_from_class_id UUID REFERENCES classes(class_id) ON DELETE SET NULL;  -- class_copied_from_migration.sql
ALTER TABLE users    ADD COLUMN IF NOT EXISTS avatar     JSONB;
ALTER TABLE users    ADD COLUMN IF NOT EXISTS photo_path TEXT;
ALTER TABLE users    ADD COLUMN IF NOT EXISTS signature_path TEXT;  -- staff_signatures_migration.sql
ALTER TABLE students ADD COLUMN IF NOT EXISTS avatar     JSONB;

-- student_portal_03_announcement_students.sql: the 'student' email kind and
-- the per-post "email" switch.
ALTER TABLE announcement_email_jobs DROP CONSTRAINT IF EXISTS announcement_email_jobs_kind_check;
ALTER TABLE announcement_email_jobs ADD CONSTRAINT announcement_email_jobs_kind_check
  CHECK (kind IN ('account', 'invite', 'signup', 'student'));
ALTER TABLE announcements ADD COLUMN IF NOT EXISTS send_email BOOLEAN NOT NULL DEFAULT TRUE;


-- student_portal_20_classwork.sql: classwork topics, items, audiences and
-- attachments, plus the triggers that give every leaf assessment its item
-- (RLS and the one-time backfill are migration-only).
CREATE TABLE IF NOT EXISTS classwork_topics (
  topic_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id    UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 80),
  sort_order  INT NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_classwork_topics_class ON classwork_topics(class_id, sort_order);

CREATE TABLE IF NOT EXISTS classwork_items (
  item_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  class_id         UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  topic_id         UUID REFERENCES classwork_topics(topic_id) ON DELETE SET NULL,
  kind             TEXT NOT NULL CHECK (kind IN ('assessment', 'assignment', 'quiz', 'material')),
  title            TEXT,            -- unlinked items only; a linked item's name is assessments.name
  instructions     TEXT,
  due_at           TIMESTAMPTZ,
  submission_mode  TEXT NOT NULL DEFAULT 'none' CHECK (submission_mode IN ('file', 'text', 'done', 'none')),
  assessment_id    UUID REFERENCES assessments(assessment_id) ON DELETE SET NULL,
  status           TEXT NOT NULL DEFAULT 'posted' CHECK (status IN ('draft', 'scheduled', 'posted')),
  publish_at       TIMESTAMPTZ,
  posted_at        TIMESTAMPTZ,
  show_early       BOOLEAN NOT NULL DEFAULT FALSE,   -- plain assessments: visible before their date
  email_students   BOOLEAN NOT NULL DEFAULT TRUE,
  remind_students  BOOLEAN NOT NULL DEFAULT TRUE,
  audience         TEXT NOT NULL DEFAULT 'all' CHECK (audience IN ('all', 'some')),
  sort_order       INT NOT NULL DEFAULT 0,
  created_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  edited_at        TIMESTAMPTZ,
  deleted_at       TIMESTAMPTZ,
  CONSTRAINT chk_classwork_scheduled CHECK (status <> 'scheduled' OR publish_at IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_classwork_items_assessment ON classwork_items(assessment_id) WHERE assessment_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_classwork_items_class ON classwork_items(class_id, status) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_classwork_items_due ON classwork_items(due_at) WHERE deleted_at IS NULL AND due_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_classwork_items_publish ON classwork_items(publish_at) WHERE status = 'scheduled';

CREATE TABLE IF NOT EXISTS classwork_item_students (
  item_id     UUID NOT NULL REFERENCES classwork_items(item_id) ON DELETE CASCADE,
  student_id  UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  PRIMARY KEY (item_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_classwork_item_students_student ON classwork_item_students(student_id);

CREATE TABLE IF NOT EXISTS classwork_attachments (
  attachment_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id        UUID NOT NULL REFERENCES classwork_items(item_id) ON DELETE CASCADE,
  kind           TEXT NOT NULL CHECK (kind IN ('file', 'link')),
  file_path      TEXT,          -- bucket message-attachments, <SCHOOL>/classwork/<item_id>/<uuid><ext>
  file_name      TEXT,
  mime_type      TEXT,
  size_bytes     INT,
  url            TEXT,
  title          TEXT,
  sort_order     INT NOT NULL DEFAULT 0,
  created_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT chk_classwork_attachment_kind CHECK ((kind = 'file' AND file_path IS NOT NULL) OR (kind = 'link' AND url IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS idx_classwork_attachments_item ON classwork_attachments(item_id, sort_order);

-- One function for the three triggers. Each branch is at most two indexed
-- writes on classwork_items (by the partial unique index on assessment_id);
-- nothing in it can raise on a row main writes.
CREATE OR REPLACE FUNCTION classwork_sync_assessment_item() RETURNS trigger
SET search_path = public
AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    -- A turn-in item keeps its row: it takes the column's name (a linked
    -- item stores no title of its own), then the foreign key drops the link
    -- (assessment_id ON DELETE SET NULL). A plain assessment's row goes.
    UPDATE classwork_items SET title = COALESCE(NULLIF(OLD.name, ''), 'Untitled')
     WHERE assessment_id = OLD.assessment_id AND kind <> 'assessment' AND title IS NULL;
    DELETE FROM classwork_items WHERE assessment_id = OLD.assessment_id AND kind = 'assessment';
    RETURN OLD;
  END IF;
  IF COALESCE(NEW.is_parent, FALSE) THEN
    -- A brand-new category has no row to remove.
    IF TG_OP = 'UPDATE' THEN
      DELETE FROM classwork_items WHERE assessment_id = NEW.assessment_id AND kind = 'assessment';
      -- A turn-in item whose column became a category is no longer graded;
      -- it keeps the column's name.
      UPDATE classwork_items
         SET assessment_id = NULL, title = COALESCE(title, NULLIF(NEW.name, ''), 'Untitled'), edited_at = NOW()
       WHERE assessment_id = NEW.assessment_id;
    END IF;
  ELSIF NEW.class_id IS NOT NULL AND EXISTS (SELECT 1 FROM classes c WHERE c.class_id = NEW.class_id) THEN
    INSERT INTO classwork_items (class_id, kind, assessment_id, status, posted_at, submission_mode)
    VALUES (NEW.class_id, 'assessment', NEW.assessment_id, 'posted', NOW(), 'none')
    ON CONFLICT (assessment_id) WHERE assessment_id IS NOT NULL DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;

DROP TRIGGER IF EXISTS trg_classwork_item_insert ON assessments;
CREATE TRIGGER trg_classwork_item_insert AFTER INSERT ON assessments
  FOR EACH ROW EXECUTE FUNCTION classwork_sync_assessment_item();
DROP TRIGGER IF EXISTS trg_classwork_item_is_parent ON assessments;
CREATE TRIGGER trg_classwork_item_is_parent AFTER UPDATE OF is_parent ON assessments
  FOR EACH ROW WHEN (OLD.is_parent IS DISTINCT FROM NEW.is_parent) EXECUTE FUNCTION classwork_sync_assessment_item();
DROP TRIGGER IF EXISTS trg_classwork_item_delete ON assessments;
CREATE TRIGGER trg_classwork_item_delete BEFORE DELETE ON assessments
  FOR EACH ROW EXECUTE FUNCTION classwork_sync_assessment_item();


-- student_portal_21_submissions.sql: one submission per student × item and
-- its files (RLS is migration-only; the storage bucket is never seeded).
CREATE TABLE IF NOT EXISTS classwork_submissions (
  submission_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id             UUID NOT NULL REFERENCES classwork_items(item_id) ON DELETE CASCADE,
  student_id          UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  opened_at           TIMESTAMPTZ,
  turned_in_at        TIMESTAMPTZ,
  first_turned_in_at  TIMESTAMPTZ,
  is_late             BOOLEAN NOT NULL DEFAULT FALSE,
  text_answer         TEXT,
  text_saved_at       TIMESTAMPTZ,
  draft_score         NUMERIC(10, 2),
  draft_status        TEXT CHECK (draft_status IN ('graded', 'missing', 'excused')),
  feedback            TEXT,
  feedback_saved_at   TIMESTAMPTZ,
  graded_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  published_at        TIMESTAMPTZ,
  published_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_classwork_submission UNIQUE (item_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_classwork_submissions_student ON classwork_submissions(student_id);
CREATE INDEX IF NOT EXISTS idx_classwork_submissions_review ON classwork_submissions(item_id) WHERE turned_in_at IS NOT NULL AND published_at IS NULL;

CREATE TABLE IF NOT EXISTS submission_files (
  file_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  submission_id  UUID NOT NULL REFERENCES classwork_submissions(submission_id) ON DELETE CASCADE,
  file_path      TEXT NOT NULL,   -- bucket classwork-submissions, <SCHOOL>/<item_id>/<student_id>/<uuid><ext>
  file_name      TEXT NOT NULL,
  mime_type      TEXT NOT NULL,
  size_bytes     INT NOT NULL,
  uploaded_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_submission_files_submission ON submission_files(submission_id);

-- student_portal_22_messaging_students.sql: conversations that include the
-- student (new threads only) and the item anchor ("private comments").
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS includes_student BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE conversations ADD COLUMN IF NOT EXISTS classwork_item_id UUID REFERENCES classwork_items(item_id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_conversations_classwork_anchor
  ON conversations (student_id, classwork_item_id) WHERE classwork_item_id IS NOT NULL;

-- student_portal_23_classroom_emails.sql: parents' email choices and the
-- classroom email outbox (RLS is migration-only).
CREATE TABLE IF NOT EXISTS notification_prefs (
  user_id            UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  weekly_summary     BOOLEAN NOT NULL DEFAULT TRUE,
  summary_frequency  TEXT NOT NULL DEFAULT 'weekly' CHECK (summary_frequency IN ('weekly', 'daily')),
  summary_dow        SMALLINT CHECK (summary_dow BETWEEN 0 AND 6),
  missing_alerts     BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS classroom_email_jobs (
  job_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind             TEXT NOT NULL CHECK (kind IN ('new_work', 'due_reminder', 'graded', 'missing_alert', 'weekly_summary')),
  digest_key       TEXT NOT NULL,
  recipient_id     UUID REFERENCES users(user_id) ON DELETE CASCADE,
  recipient_email  TEXT NOT NULL,
  school           school NOT NULL,
  payload          JSONB NOT NULL DEFAULT '{}'::jsonb,
  send_after       TIMESTAMPTZ NOT NULL,
  status           VARCHAR(16) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts         INT NOT NULL DEFAULT 0,
  last_error       TEXT,
  sent_at          TIMESTAMPTZ,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_classroom_email_jobs_digest ON classroom_email_jobs (LOWER(recipient_email), kind, digest_key);
CREATE INDEX IF NOT EXISTS idx_classroom_email_jobs_due ON classroom_email_jobs (send_after) WHERE status = 'pending';

-- student_portal_30_quizzes.sql: quiz settings on the item, questions, one
-- attempt per student and its answers (RLS is migration-only).
ALTER TABLE classwork_items ADD COLUMN IF NOT EXISTS quiz_release TEXT NOT NULL DEFAULT 'after_review'
  CHECK (quiz_release IN ('after_review', 'on_submit'));
ALTER TABLE classwork_items ADD COLUMN IF NOT EXISTS quiz_shuffle BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE classwork_items ADD COLUMN IF NOT EXISTS quiz_show_answers BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS quiz_questions (
  question_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         UUID NOT NULL REFERENCES classwork_items(item_id) ON DELETE CASCADE,
  kind            TEXT NOT NULL CHECK (kind IN ('one', 'many', 'short', 'long')),
  prompt          TEXT NOT NULL,
  image_path      TEXT,
  options         JSONB NOT NULL DEFAULT '[]'::jsonb,
  correct         JSONB NOT NULL DEFAULT '[]'::jsonb,
  accepted        TEXT[] NOT NULL DEFAULT '{}',
  points          NUMERIC(6, 2) NOT NULL DEFAULT 1 CHECK (points >= 0),
  partial_credit  BOOLEAN NOT NULL DEFAULT FALSE,
  sort_order      INT NOT NULL DEFAULT 0,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_quiz_questions_item ON quiz_questions(item_id, sort_order);

CREATE TABLE IF NOT EXISTS quiz_attempts (
  attempt_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  item_id         UUID NOT NULL REFERENCES classwork_items(item_id) ON DELETE CASCADE,
  student_id      UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  question_order  UUID[] NOT NULL DEFAULT '{}',
  started_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  submitted_at    TIMESTAMPTZ,
  auto_score      NUMERIC(8, 2),
  CONSTRAINT uq_quiz_attempt UNIQUE (item_id, student_id)
);

CREATE TABLE IF NOT EXISTS quiz_answers (
  answer_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  attempt_id      UUID NOT NULL REFERENCES quiz_attempts(attempt_id) ON DELETE CASCADE,
  question_id     UUID NOT NULL REFERENCES quiz_questions(question_id) ON DELETE CASCADE,
  answer          JSONB,
  auto_points     NUMERIC(6, 2),
  teacher_points  NUMERIC(6, 2),
  teacher_note    TEXT,
  saved_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  graded_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  graded_at       TIMESTAMPTZ,
  CONSTRAINT uq_quiz_answer UNIQUE (attempt_id, question_id)
);
CREATE INDEX IF NOT EXISTS idx_quiz_answers_question ON quiz_answers(question_id);
ALTER TABLE classwork_submissions ADD COLUMN IF NOT EXISTS score_set_by_teacher BOOLEAN NOT NULL DEFAULT FALSE;
-- student_portal_31_draft_predates_work.sql (Fable I1): a draft made before
-- the work was taken back or turned in again is held until re-confirmed.
ALTER TABLE classwork_submissions ADD COLUMN IF NOT EXISTS draft_predates_work BOOLEAN NOT NULL DEFAULT FALSE;
-- student_invites_01.sql (student invitations), without RLS.

CREATE TABLE IF NOT EXISTS student_invites (
  invite_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school               school NOT NULL,
  -- SET NULL, not CASCADE: cancelling an unused invite deletes its login,
  -- and the row must survive so the old link can still say "cancelled".
  user_id              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  student_id           UUID NOT NULL REFERENCES students(student_id) ON DELETE CASCADE,
  school_year_id       UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  -- The address it went to (lowercased snapshot).
  email                TEXT NOT NULL,
  -- SHA-256 hex of the link's secret; kept after the invite ends so a dead
  -- link can still say why it is dead. The secret itself is never stored.
  token_hash           TEXT NOT NULL UNIQUE,
  expires_at           TIMESTAMPTZ NOT NULL,
  created_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  send_status          TEXT NOT NULL DEFAULT 'pending' CHECK (send_status IN ('pending','sent','failed')),
  sent_at              TIMESTAMPTZ,
  send_error           TEXT,
  -- Resend's id for the email, for bounce tracking later.
  provider_message_id  TEXT,
  ended_at             TIMESTAMPTZ,
  end_reason           TEXT CHECK (end_reason IN ('accepted','replaced','cancelled','email_changed','archived')),
  ended_by             UUID REFERENCES users(user_id) ON DELETE SET NULL,
  accepted_via         TEXT CHECK (accepted_via IN ('password','google'))
);
-- At most one open invite per login.
CREATE UNIQUE INDEX IF NOT EXISTS uq_student_invites_open ON student_invites (user_id) WHERE ended_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_student_invites_student ON student_invites (student_id, created_at DESC);

-- First sign-in by any method (password, Google or the QR card).
ALTER TABLE student_accounts ADD COLUMN IF NOT EXISTS activated_at  TIMESTAMPTZ;
ALTER TABLE student_accounts ADD COLUMN IF NOT EXISTS activated_via TEXT
  CHECK (activated_via IS NULL OR activated_via IN ('password','google','card'));
-- Sessions issued at or before this instant are refused (a changed address).
ALTER TABLE student_accounts ADD COLUMN IF NOT EXISTS sessions_revoked_at TIMESTAMPTZ;
-- The guardian "account ready" email goes once per login, ever.
ALTER TABLE student_accounts ADD COLUMN IF NOT EXISTS guardians_notified_at TIMESTAMPTZ;

ALTER TABLE school_classroom_settings ADD COLUMN IF NOT EXISTS student_email_domains TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE school_classroom_settings ADD COLUMN IF NOT EXISTS student_sign_in TEXT NOT NULL DEFAULT 'google_or_password'
  CHECK (student_sign_in IN ('google_or_password','google_only'));
-- parent_summary_01: the parents' weekly summary has its own switch.
ALTER TABLE school_classroom_settings ADD COLUMN IF NOT EXISTS parent_summary BOOLEAN NOT NULL DEFAULT FALSE;
-- reply_reminders_01: chasing unanswered conversations.
ALTER TABLE school_classroom_settings ADD COLUMN IF NOT EXISTS reply_reminders BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE school_classroom_settings ADD COLUMN IF NOT EXISTS parent_nudge BOOLEAN NOT NULL DEFAULT FALSE;

-- ============================================================
-- Student account requests (database/migrations/student_account_requests_01.sql)
-- ============================================================
CREATE TABLE IF NOT EXISTS student_account_requests (
  request_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       school NOT NULL,
  first_name   TEXT NOT NULL CHECK (char_length(first_name) BETWEEN 1 AND 60),
  last_name    TEXT NOT NULL CHECK (char_length(last_name) BETWEEN 1 AND 60),
  grade        TEXT NOT NULL CHECK (grade IN ('JK','SK','1','2','3','4','5','6','7','8')),
  email        TEXT NOT NULL CHECK (email = lower(email) AND char_length(email) <= 254),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','approved','declined')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  decided_at   TIMESTAMPTZ,
  decided_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  student_id   UUID REFERENCES students(student_id) ON DELETE SET NULL,
  user_id      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  CONSTRAINT student_account_requests_decided_ck CHECK ((status = 'pending') = (decided_at IS NULL))
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_student_account_requests_pending
  ON student_account_requests (school, lower(email)) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_student_account_requests_school
  ON student_account_requests (school, status, created_at DESC);

-- ============================================================
-- Email outbox (database/migrations/email_outbox_migration.sql)
-- ============================================================
CREATE TABLE IF NOT EXISTS email_outbox (
  id                  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind                TEXT NOT NULL,
  school              school NOT NULL,
  recipient_user_id   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  recipient_email     TEXT,
  subject_type        TEXT NOT NULL,
  subject_id          UUID,
  class_id            UUID REFERENCES classes(class_id) ON DELETE CASCADE,
  student_id          UUID REFERENCES students(student_id) ON DELETE CASCADE,
  dedupe_key          TEXT NOT NULL,
  coalesce_key        TEXT,
  payload             JSONB NOT NULL DEFAULT '{}'::jsonb,
  priority            SMALLINT NOT NULL DEFAULT 5,
  send_after          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status              TEXT NOT NULL DEFAULT 'pending'
                        CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts            INT NOT NULL DEFAULT 0,
  error_count         INT NOT NULL DEFAULT 0,
  last_error          TEXT,
  skip_reason         TEXT,
  merged_into         UUID REFERENCES email_outbox(id) ON DELETE SET NULL,
  provider_message_id TEXT,
  sent_content        JSONB,
  created_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  finished_at         TIMESTAMPTZ,
  CONSTRAINT email_outbox_recipient_ck CHECK (recipient_email IS NOT NULL OR status = 'skipped')
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_email_outbox_dedupe
  ON email_outbox (kind, LOWER(COALESCE(recipient_email, '')), dedupe_key);
CREATE INDEX IF NOT EXISTS idx_email_outbox_due ON email_outbox (priority, send_after) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_email_outbox_coalesce
  ON email_outbox (kind, LOWER(recipient_email), coalesce_key) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS idx_email_outbox_subject ON email_outbox (subject_type, subject_id);

-- database/migrations/honorific_gender_migration.sql
ALTER TABLE users    ADD COLUMN IF NOT EXISTS honorific TEXT CHECK (honorific IS NULL OR honorific IN ('Mr.', 'Ms.', 'Mrs.', 'Dr.'));
ALTER TABLE students ADD COLUMN IF NOT EXISTS gender    TEXT CHECK (gender IS NULL OR gender IN ('male', 'female'));

-- ============================================================
-- Report email runs (database/migrations/report_email_runs_migration.sql)
-- ============================================================
CREATE TABLE IF NOT EXISTS report_email_runs (
  run_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  report_type     TEXT NOT NULL CHECK (report_type IN ('progress_report', 'report_card')),
  term            TEXT NOT NULL,
  custom_header   TEXT,
  custom_message  TEXT,
  cc_addresses    JSONB NOT NULL DEFAULT '[]'::jsonb,
  recipients      TEXT NOT NULL DEFAULT 'guardians' CHECK (recipients IN ('guardians', 'chosen')),
  student_count   INT NOT NULL DEFAULT 0,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE report_emails ADD COLUMN IF NOT EXISTS run_id UUID REFERENCES report_email_runs(run_id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_report_emails_run_student
  ON report_emails (run_id, student_id) WHERE run_id IS NOT NULL;

-- Push notifications (database/migrations/push_notifications_migration.sql)

CREATE TABLE IF NOT EXISTS push_devices (
  token        TEXT PRIMARY KEY,
  user_id      UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  platform     TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  app_version  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS push_devices_user_idx ON push_devices (user_id);

CREATE TABLE IF NOT EXISTS push_preferences (
  user_id       UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  messages      BOOLEAN NOT NULL DEFAULT TRUE,
  announcements BOOLEAN NOT NULL DEFAULT TRUE,
  grades        BOOLEAN NOT NULL DEFAULT TRUE,
  classwork     BOOLEAN NOT NULL DEFAULT TRUE,
  reminders     BOOLEAN NOT NULL DEFAULT TRUE,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS push_jobs (
  job_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  kind         TEXT NOT NULL,
  category     TEXT NOT NULL CHECK (category IN ('messages', 'announcements', 'grades', 'classwork', 'reminders')),
  recipient_id UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  -- One notification per (kind, person, key): a re-run adds nothing, and a
  -- pending row absorbs repeats (`merged` counts them).
  dedupe_key   TEXT NOT NULL,
  title        TEXT NOT NULL,
  subtitle     TEXT,
  body         TEXT NOT NULL,
  -- The app screen a tap opens: the same path the email links to.
  path         TEXT NOT NULL,
  thread_key   TEXT,
  merged       INT NOT NULL DEFAULT 1,
  payload      JSONB NOT NULL DEFAULT '{}'::jsonb,
  send_after   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'sent', 'skipped', 'failed')),
  attempts     INT NOT NULL DEFAULT 0,
  last_error   TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  sent_at      TIMESTAMPTZ
);
CREATE UNIQUE INDEX IF NOT EXISTS push_jobs_dedupe_key ON push_jobs (kind, recipient_id, dedupe_key);
CREATE INDEX IF NOT EXISTS push_jobs_due_idx ON push_jobs (send_after) WHERE status = 'pending';
CREATE INDEX IF NOT EXISTS push_jobs_created_idx ON push_jobs (created_at);

CREATE TABLE IF NOT EXISTS push_tickets (
  ticket_id  TEXT PRIMARY KEY,
  token      TEXT NOT NULL REFERENCES push_devices(token) ON DELETE CASCADE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS push_tickets_created_idx ON push_tickets (created_at);

-- Who uses the app (database/migrations/app_usage_migration.sql)
CREATE TABLE IF NOT EXISTS app_usage (
  user_id       UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  platform      TEXT NOT NULL CHECK (platform IN ('ios', 'android')),
  app_version   TEXT,
  build         TEXT,
  first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, platform)
);



-- Saved student views (prod table; mirrored for account deletion, which removes a person's own views)
CREATE TABLE IF NOT EXISTS student_views (
  view_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  owner_user_id  UUID REFERENCES users(user_id) ON DELETE CASCADE,
  name           TEXT NOT NULL,
  description    TEXT NOT NULL DEFAULT '',
  is_shared      BOOLEAN NOT NULL DEFAULT FALSE,
  is_system      BOOLEAN NOT NULL DEFAULT FALSE,
  criteria       JSONB NOT NULL,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- database/migrations/class_comment_banks_migration.sql
-- Progress reports grouped under headings (progress_report_layout_migration.sql).
CREATE TABLE IF NOT EXISTS report_subject_layouts (
  school     school PRIMARY KEY,
  sections   JSONB NOT NULL,
  updated_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS class_comment_banks (
  class_id       UUID PRIMARY KEY REFERENCES classes(class_id) ON DELETE CASCADE,
  core_standards JSONB NOT NULL,
  work_habits    JSONB NOT NULL,
  cutoffs        JSONB NOT NULL,
  updated_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Report comment rules (report_comment_rules_migration.sql): word limits per
-- school and document, a term-wide review lock, and a class's exception to it.
CREATE TABLE IF NOT EXISTS report_comment_limits (
  school     school NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('report_card', 'progress_report')),
  min_words  INTEGER CHECK (min_words IS NULL OR min_words BETWEEN 1 AND 2000),
  max_words  INTEGER CHECK (max_words IS NULL OR max_words BETWEEN 1 AND 2000),
  updated_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school, kind),
  CHECK (min_words IS NULL OR max_words IS NULL OR min_words <= max_words)
);

CREATE TABLE IF NOT EXISTS report_comment_term_locks (
  term_id   UUID NOT NULL REFERENCES terms(term_id) ON DELETE CASCADE,
  kind      TEXT NOT NULL CHECK (kind IN ('report_card', 'progress_report')),
  locked_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  locked_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (term_id, kind)
);

CREATE TABLE IF NOT EXISTS report_comment_class_locks (
  class_id UUID NOT NULL REFERENCES classes(class_id) ON DELETE CASCADE,
  kind     TEXT NOT NULL CHECK (kind IN ('report_card', 'progress_report')),
  locked   BOOLEAN NOT NULL,
  set_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  set_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (class_id, kind)
);

-- Student soft delete (student_soft_delete_migration.sql): the table is
-- students_all and `students` is a view of the rows that aren't deleted. Last,
-- so every foreign key above was created against the table.
ALTER TABLE students RENAME TO students_all;
CREATE INDEX IF NOT EXISTS students_deleted_idx ON students_all (school, school_year_id, deleted_at DESC) WHERE deleted_at IS NOT NULL;
CREATE VIEW students WITH (security_invoker = true) AS
  SELECT * FROM students_all WHERE deleted_at IS NULL;

-- Modified marks (modified_marks_migration.sql): after the students_all rename
-- so the student FK targets the table.
CREATE TABLE IF NOT EXISTS modified_marks (
  student_id    UUID NOT NULL REFERENCES students_all(student_id) ON DELETE CASCADE,
  assessment_id UUID NOT NULL REFERENCES assessments(assessment_id) ON DELETE CASCADE,
  label         TEXT CONSTRAINT modified_marks_label_length CHECK (label IS NULL OR char_length(label) <= 80),
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (student_id, assessment_id)
);
CREATE INDEX IF NOT EXISTS modified_marks_assessment ON modified_marks (assessment_id);

-- Report Template Designer (report_templates_migration.sql): same DDL and
-- constraint names as the migration, after the students_all rename so the
-- field values FK targets the table. The Al Haadi assignment row it seeds is
-- left out (tables are truncated between tests anyway).
CREATE TABLE IF NOT EXISTS report_templates (
  template_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school               school NOT NULL,
  doc_type             TEXT NOT NULL CONSTRAINT report_templates_doc_type_check
                         CHECK (doc_type IN ('report_card', 'progress_report')),
  name                 TEXT NOT NULL CONSTRAINT report_templates_name_check
                         CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  base_key             TEXT,
  draft_doc            JSONB NOT NULL,
  draft_rev            INT NOT NULL DEFAULT 1,
  published_version_id UUID,
  archived_at          TIMESTAMPTZ,
  created_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by           UUID REFERENCES users(user_id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS report_templates_school_name_key
  ON report_templates (school, lower(name)) WHERE archived_at IS NULL;

CREATE TABLE IF NOT EXISTS report_template_versions (
  version_id     UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  template_id    UUID NOT NULL CONSTRAINT report_template_versions_template_id_fkey
                   REFERENCES report_templates(template_id) ON DELETE RESTRICT,
  version_no     INT NOT NULL,
  doc            JSONB NOT NULL,
  doc_sha256     TEXT,
  engine_version INT,
  note           TEXT,
  published_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  published_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT report_template_versions_template_version_key UNIQUE (template_id, version_no)
);
ALTER TABLE report_templates
  ADD CONSTRAINT report_templates_published_version_id_fkey
  FOREIGN KEY (published_version_id) REFERENCES report_template_versions(version_id);

CREATE OR REPLACE FUNCTION report_template_versions_immutable() RETURNS TRIGGER AS $$
BEGIN
  IF NEW.doc IS DISTINCT FROM OLD.doc
     OR NEW.doc_sha256 IS DISTINCT FROM OLD.doc_sha256
     OR NEW.template_id IS DISTINCT FROM OLD.template_id
     OR NEW.version_no IS DISTINCT FROM OLD.version_no THEN
    RAISE EXCEPTION 'report_template_versions are immutable (version %)', OLD.version_id
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NEW;
END;
$$ LANGUAGE plpgsql;
CREATE TRIGGER trg_report_template_versions_immutable
  BEFORE UPDATE ON report_template_versions
  FOR EACH ROW EXECUTE FUNCTION report_template_versions_immutable();

CREATE TABLE IF NOT EXISTS report_template_assignments (
  assignment_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  doc_type      TEXT NOT NULL CONSTRAINT report_template_assignments_doc_type_check
                  CHECK (doc_type IN ('report_card', 'progress_report')),
  template_id   UUID CONSTRAINT report_template_assignments_template_id_fkey
                  REFERENCES report_templates(template_id) ON DELETE RESTRICT,
  default_key   TEXT,
  grades        TEXT[],
  terms         TEXT[],
  priority      INT NOT NULL DEFAULT 100,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  CONSTRAINT report_template_assignments_target_check
    CHECK ((template_id IS NULL) <> (default_key IS NULL)),
  CONSTRAINT report_template_assignments_grades_check
    CHECK (grades IS NULL OR grades <@ ARRAY['JK', 'SK', '1', '2', '3', '4', '5', '6', '7', '8']::TEXT[])
);
CREATE INDEX IF NOT EXISTS report_template_assignments_school_doc_idx
  ON report_template_assignments (school, doc_type);
CREATE INDEX IF NOT EXISTS report_template_assignments_template_idx
  ON report_template_assignments (template_id) WHERE template_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS report_field_values (
  school     school NOT NULL,
  student_id UUID NOT NULL CONSTRAINT report_field_values_student_id_fkey
               REFERENCES students_all(student_id) ON DELETE CASCADE,
  doc_type   TEXT NOT NULL CONSTRAINT report_field_values_doc_type_check
               CHECK (doc_type IN ('report_card', 'progress_report')),
  term       TEXT NOT NULL,
  field_key  TEXT NOT NULL,
  value      TEXT,
  updated_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (student_id, doc_type, term, field_key)
);

ALTER TABLE report_cards
  ADD COLUMN template_version_id UUID CONSTRAINT report_cards_template_version_id_fkey REFERENCES report_template_versions(version_id),
  ADD COLUMN template_key TEXT,
  ADD COLUMN engine_version INT,
  ADD COLUMN render_warnings JSONB;
ALTER TABLE progress_reports
  ADD COLUMN template_version_id UUID CONSTRAINT progress_reports_template_version_id_fkey REFERENCES report_template_versions(version_id),
  ADD COLUMN template_key TEXT,
  ADD COLUMN engine_version INT,
  ADD COLUMN render_warnings JSONB;

-- Report generation runs (report_generation_runs_migration.sql): after the
-- students_all rename so the items FK targets the table.
CREATE TABLE IF NOT EXISTS report_generation_runs (
  run_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  school_year_id  UUID REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  report_type     TEXT NOT NULL CHECK (report_type IN ('progress_report', 'report_card')),
  term            TEXT NOT NULL,
  -- The date printed on a progress report; null for a report card.
  report_date     DATE,
  student_count   INT NOT NULL DEFAULT 0,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- When it was last queued (created, or Try again): a stalled run is one
  -- with nothing finished since the later of this and its last finished item.
  queued_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The worker serves the least recently served run next.
  last_served_at  TIMESTAMPTZ,
  finished_at     TIMESTAMPTZ,
  dismissed_at    TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_report_generation_runs_school
  ON report_generation_runs (school, report_type, term, created_at DESC);
-- The runs still open (the worker's sweep, the stuck-queue alert).
CREATE INDEX IF NOT EXISTS idx_report_generation_runs_open
  ON report_generation_runs (queued_at) WHERE finished_at IS NULL;
ALTER TABLE report_generation_runs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS report_generation_items (
  run_id         UUID NOT NULL REFERENCES report_generation_runs(run_id) ON DELETE CASCADE,
  student_id     UUID NOT NULL REFERENCES students_all(student_id) ON DELETE CASCADE,
  position       INT NOT NULL,
  status         TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'generated', 'failed', 'cancelled')),
  error          TEXT,
  attempts       INT NOT NULL DEFAULT 0,
  claimed_until  TIMESTAMPTZ,
  finished_at    TIMESTAMPTZ,
  PRIMARY KEY (run_id, student_id)
);
-- What the worker claims next.
CREATE INDEX IF NOT EXISTS idx_report_generation_items_pending
  ON report_generation_items (run_id, position) WHERE status = 'pending';
-- Who is waiting already (a second Generate, a report email send).
CREATE INDEX IF NOT EXISTS idx_report_generation_items_pending_student
  ON report_generation_items (student_id) WHERE status = 'pending';
ALTER TABLE report_generation_items ENABLE ROW LEVEL SECURITY;

-- Guardians: who put a row there, and addresses the office took off a student.
ALTER TABLE parent_students ADD COLUMN IF NOT EXISTS source TEXT CHECK (source IN ('file', 'typed'));
CREATE TABLE IF NOT EXISTS guardian_removals (
  student_id  UUID NOT NULL REFERENCES students_all(student_id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  removed_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  removed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (student_id, email)
);

-- Parent–teacher meetings (parent_teacher_meetings_migration.sql)
CREATE TABLE IF NOT EXISTS ptm_events (
  event_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school               school NOT NULL,
  school_year_id       UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  title                TEXT NOT NULL DEFAULT 'Parent–teacher meetings',
  -- draft: only the office sees it; scheduled: opens by itself at opens_at;
  -- open: families can book (until each day's cutoff).
  status               TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'scheduled', 'open')),
  slot_minutes         SMALLINT NOT NULL DEFAULT 10 CHECK (slot_minutes BETWEEN 5 AND 60),
  opens_at             TIMESTAMPTZ,
  opened_at            TIMESTAMPTZ,
  -- Families can book, change and cancel until this time (minutes after
  -- midnight) the evening before each day; NULL = until the meeting starts.
  cutoff_min           SMALLINT DEFAULT 1200 CHECK (cutoff_min IS NULL OR cutoff_min BETWEEN 0 AND 1439),
  use_grade_room       BOOLEAN NOT NULL DEFAULT TRUE,
  siblings_share       BOOLEAN NOT NULL DEFAULT TRUE,
  teachers_edit_hours  BOOLEAN NOT NULL DEFAULT TRUE,
  email_invite         BOOLEAN NOT NULL DEFAULT TRUE,
  email_last_call      BOOLEAN NOT NULL DEFAULT TRUE,
  last_call_at         TIMESTAMPTZ,
  last_call_sent_at    TIMESTAMPTZ,
  email_reminder       BOOLEAN NOT NULL DEFAULT TRUE,
  reminder_min         SMALLINT NOT NULL DEFAULT 1080 CHECK (reminder_min BETWEEN 0 AND 1439),
  email_teacher_list   BOOLEAN NOT NULL DEFAULT TRUE,
  allow_phone          BOOLEAN NOT NULL DEFAULT TRUE,
  -- ptm_teacher_updates_migration.sql
  email_teacher_updates BOOLEAN NOT NULL DEFAULT TRUE,
  created_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_by           UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at           TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at           TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_ptm_events_school_year ON ptm_events (school, school_year_id);
CREATE INDEX IF NOT EXISTS idx_ptm_events_due ON ptm_events (opens_at) WHERE status = 'scheduled';
CREATE INDEX IF NOT EXISTS idx_ptm_events_created_by ON ptm_events (created_by) WHERE created_by IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ptm_events_updated_by ON ptm_events (updated_by) WHERE updated_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ptm_days (
  day_id                UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id              UUID NOT NULL REFERENCES ptm_events(event_id) ON DELETE CASCADE,
  day_date              DATE NOT NULL,
  -- The school hours: every teacher's unless they have their own.
  start_min             SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min               SMALLINT NOT NULL CHECK (end_min BETWEEN 1 AND 1440),
  -- FALSE: a day only for the teachers given hours on it (a make-up day).
  everyone              BOOLEAN NOT NULL DEFAULT TRUE,
  reminder_sent_at      TIMESTAMPTZ,
  teacher_list_sent_at  TIMESTAMPTZ,
  created_at            TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ptm_days_window_ck CHECK (end_min > start_min),
  CONSTRAINT ptm_days_unique UNIQUE (event_id, day_date)
);

-- A teacher's own settings for one event (created on first edit).
CREATE TABLE IF NOT EXISTS ptm_teachers (
  event_id      UUID NOT NULL REFERENCES ptm_events(event_id) ON DELETE CASCADE,
  teacher_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  taking_part   BOOLEAN NOT NULL DEFAULT TRUE,
  slot_minutes  SMALLINT CHECK (slot_minutes IS NULL OR slot_minutes BETWEEN 5 AND 60),
  room          TEXT,
  call_from     TEXT CONSTRAINT ptm_teachers_call_from_ck CHECK (call_from IS NULL OR length(call_from) BETWEEN 7 AND 40),
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (event_id, teacher_id)
);
CREATE INDEX IF NOT EXISTS idx_ptm_teachers_teacher ON ptm_teachers (teacher_id);

-- A teacher's own hours on one day. No row = the day's default (school
-- hours on an everyone day, not working on a day just for some teachers).
CREATE TABLE IF NOT EXISTS ptm_teacher_days (
  day_id      UUID NOT NULL REFERENCES ptm_days(day_id) ON DELETE CASCADE,
  teacher_id  UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  works       BOOLEAN NOT NULL,
  start_min   SMALLINT CHECK (start_min IS NULL OR start_min BETWEEN 0 AND 1439),
  end_min     SMALLINT CHECK (end_min IS NULL OR end_min BETWEEN 1 AND 1440),
  PRIMARY KEY (day_id, teacher_id),
  CONSTRAINT ptm_teacher_days_window_ck CHECK (
    (start_min IS NULL AND end_min IS NULL) OR (start_min IS NOT NULL AND end_min IS NOT NULL AND end_min > start_min))
);
CREATE INDEX IF NOT EXISTS idx_ptm_teacher_days_teacher ON ptm_teacher_days (teacher_id);

-- Breaks: teacher_id NULL is everyone's (Maghrib); a teacher's own break;
-- kind 'closed' is a time the teacher closed from My Meetings.
CREATE TABLE IF NOT EXISTS ptm_breaks (
  break_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  day_id      UUID NOT NULL REFERENCES ptm_days(day_id) ON DELETE CASCADE,
  teacher_id  UUID REFERENCES users(user_id) ON DELETE CASCADE,
  start_min   SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min     SMALLINT NOT NULL CHECK (end_min BETWEEN 1 AND 1440),
  label       TEXT,
  kind        TEXT NOT NULL DEFAULT 'break' CHECK (kind IN ('break', 'closed')),
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ptm_breaks_window_ck CHECK (end_min > start_min)
);
CREATE INDEX IF NOT EXISTS idx_ptm_breaks_day ON ptm_breaks (day_id);
CREATE INDEX IF NOT EXISTS idx_ptm_breaks_teacher ON ptm_breaks (teacher_id) WHERE teacher_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_ptm_breaks_created_by ON ptm_breaks (created_by) WHERE created_by IS NOT NULL;

CREATE TABLE IF NOT EXISTS ptm_bookings (
  booking_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  event_id     UUID NOT NULL REFERENCES ptm_events(event_id) ON DELETE CASCADE,
  day_id       UUID NOT NULL REFERENCES ptm_days(day_id) ON DELETE CASCADE,
  teacher_id   UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  start_min    SMALLINT NOT NULL CHECK (start_min BETWEEN 0 AND 1439),
  end_min      SMALLINT NOT NULL CHECK (end_min BETWEEN 1 AND 1440),
  booked_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  by_office    BOOLEAN NOT NULL DEFAULT FALSE,
  -- ptm_phone_calls_migration.sql
  mode         TEXT NOT NULL DEFAULT 'in_person' CONSTRAINT ptm_bookings_mode_ck CHECK (mode IN ('in_person', 'phone')),
  phone        TEXT,
  -- Bumped on every move, for calendar updates (ICS SEQUENCE).
  sequence     INT NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT ptm_bookings_window_ck CHECK (end_min > start_min),
  CONSTRAINT ptm_bookings_phone_ck CHECK (mode <> 'phone' OR (phone IS NOT NULL AND length(phone) BETWEEN 7 AND 40)),
  -- One family per teacher time (overlaps are checked in the transaction).
  CONSTRAINT ptm_bookings_teacher_time UNIQUE (teacher_id, day_id, start_min)
);
CREATE INDEX IF NOT EXISTS idx_ptm_bookings_event ON ptm_bookings (event_id, day_id);
CREATE INDEX IF NOT EXISTS idx_ptm_bookings_day ON ptm_bookings (day_id);
CREATE INDEX IF NOT EXISTS idx_ptm_bookings_booked_by ON ptm_bookings (booked_by) WHERE booked_by IS NOT NULL;

-- The children a meeting is about: one meeting per child per teacher.
CREATE TABLE IF NOT EXISTS ptm_booking_students (
  booking_id  UUID NOT NULL REFERENCES ptm_bookings(booking_id) ON DELETE CASCADE,
  event_id    UUID NOT NULL REFERENCES ptm_events(event_id) ON DELETE CASCADE,
  teacher_id  UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  student_id  UUID NOT NULL REFERENCES students_all(student_id) ON DELETE CASCADE,
  PRIMARY KEY (booking_id, student_id),
  CONSTRAINT ptm_booking_students_once UNIQUE (event_id, teacher_id, student_id)
);
CREATE INDEX IF NOT EXISTS idx_ptm_booking_students_student ON ptm_booking_students (student_id);
CREATE INDEX IF NOT EXISTS idx_ptm_booking_students_teacher ON ptm_booking_students (teacher_id);

ALTER TABLE ptm_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_teachers ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_teacher_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_breaks ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_bookings ENABLE ROW LEVEL SECURITY;
ALTER TABLE ptm_booking_students ENABLE ROW LEVEL SECURITY;


-- Student custom fields (student_custom_fields_migration.sql): the school's
-- field list, the values on the student, custom fields and gender as import
-- targets, and whether an import created its student. After the students_all
-- rename, so the view is re-made to show the new column.
CREATE TABLE IF NOT EXISTS student_custom_fields (
  field_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  label       VARCHAR(80) NOT NULL CHECK (btrim(label) <> ''),
  field_type  VARCHAR(10) NOT NULL
              CHECK (field_type IN ('text', 'textarea', 'number', 'date', 'select', 'boolean')),
  options     JSONB,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ,
  deleted_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  CONSTRAINT student_custom_fields_options_ck CHECK (
    (field_type = 'select' AND options IS NOT NULL AND jsonb_typeof(options) = 'array')
    OR (field_type <> 'select' AND options IS NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_student_custom_fields_label
  ON student_custom_fields (school, lower(btrim(label))) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS idx_student_custom_fields_order
  ON student_custom_fields (school, sort_order);
ALTER TABLE student_custom_fields ENABLE ROW LEVEL SECURITY;

ALTER TABLE students_all
  ADD COLUMN IF NOT EXISTS custom_fields JSONB NOT NULL DEFAULT '{"values":{},"notes":[]}'::jsonb;
CREATE OR REPLACE VIEW students WITH (security_invoker = true) AS
  SELECT * FROM students_all WHERE deleted_at IS NULL;

ALTER TABLE registration_field_mappings
  ADD COLUMN IF NOT EXISTS custom_field_id UUID
  REFERENCES student_custom_fields(field_id) ON DELETE CASCADE;
ALTER TABLE registration_field_mappings
  DROP CONSTRAINT IF EXISTS registration_field_mappings_target_field_check;
ALTER TABLE registration_field_mappings
  ADD CONSTRAINT registration_field_mappings_target_field_check CHECK (target_field IN (
    'name', 'grade', 'oen', 'dateOfBirth', 'medicalNotes', 'address',
    'healthCardNumber', 'emergencyContact',
    'motherName', 'motherEmail', 'motherPhone',
    'fatherName', 'fatherEmail', 'fatherPhone',
    'studentEmail', 'gender', 'custom'
  ));
ALTER TABLE registration_field_mappings
  ADD CONSTRAINT registration_field_mappings_custom_ck
  CHECK ((target_field = 'custom') = (custom_field_id IS NOT NULL));
ALTER TABLE registration_field_mappings
  DROP CONSTRAINT IF EXISTS registration_field_mappings_form_id_target_field_key;
CREATE UNIQUE INDEX IF NOT EXISTS uq_field_mappings_form_target
  ON registration_field_mappings (form_id, target_field) WHERE target_field <> 'custom';
CREATE UNIQUE INDEX IF NOT EXISTS uq_field_mappings_form_custom
  ON registration_field_mappings (form_id, custom_field_id) WHERE custom_field_id IS NOT NULL;

ALTER TABLE registration_form_submissions
  ADD COLUMN IF NOT EXISTS import_created_student BOOLEAN NOT NULL DEFAULT FALSE;

-- Certificate send log (student_view_emails_migration.sql). It was missing
-- here; the import undo checks it among the tables that depend on a student,
-- so undo could not be exercised against this schema without it.
CREATE TABLE IF NOT EXISTS student_view_emails (
  id              UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  view_id         UUID NOT NULL REFERENCES student_views(view_id) ON DELETE CASCADE,
  student_id      UUID NOT NULL REFERENCES students_all(student_id),
  sent_by         UUID REFERENCES users(user_id),
  email_addresses JSONB NOT NULL,
  cc_addresses    JSONB,
  custom_header   TEXT,
  custom_message  TEXT,
  metric          NUMERIC,
  school          school NOT NULL,
  sent_at         TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_student_view_emails_view ON student_view_emails(view_id);
CREATE INDEX IF NOT EXISTS idx_student_view_emails_student ON student_view_emails(student_id);
ALTER TABLE student_view_emails ENABLE ROW LEVEL SECURITY;

-- Audit log and AI usage counters (audit_and_ai_usage_migration.sql).
CREATE TABLE IF NOT EXISTS audit_log (
  audit_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  ts                  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  school              school NOT NULL,
  school_year_id      UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  actor_user_id       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  actor_view          TEXT,
  source              TEXT NOT NULL CHECK (source IN ('ui', 'assistant', 'system')),
  action              TEXT NOT NULL,
  entity_type         TEXT NOT NULL,
  entity_id           UUID,
  summary             TEXT NOT NULL,
  changes             JSONB NOT NULL DEFAULT '[]'::jsonb,
  request_id          TEXT,
  assistant_action_id UUID
);
CREATE INDEX IF NOT EXISTS audit_log_school_ts ON audit_log (school, ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_entity ON audit_log (school, entity_type, entity_id, ts DESC);
CREATE INDEX IF NOT EXISTS audit_log_assistant_action ON audit_log (assistant_action_id) WHERE assistant_action_id IS NOT NULL;
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS ai_usage_daily (
  user_id             UUID NOT NULL,
  day                 DATE NOT NULL,
  feature             TEXT NOT NULL,
  school              school NOT NULL,
  requests            INTEGER NOT NULL DEFAULT 0,
  input_tokens        BIGINT NOT NULL DEFAULT 0,
  cached_input_tokens BIGINT NOT NULL DEFAULT 0,
  output_tokens       BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (user_id, day, feature)
);
CREATE INDEX IF NOT EXISTS ai_usage_daily_school_day ON ai_usage_daily (school, day);
ALTER TABLE ai_usage_daily ENABLE ROW LEVEL SECURITY;

-- Timetable generator rate limit counters (timetable_limits_migration.sql).
CREATE TABLE IF NOT EXISTS timetable_limit_counters (
  key          TEXT        NOT NULL,
  window_start TIMESTAMPTZ NOT NULL,
  count        INTEGER     NOT NULL DEFAULT 0,
  PRIMARY KEY (key, window_start)
);
CREATE INDEX IF NOT EXISTS timetable_limit_counters_window_start
  ON timetable_limit_counters (window_start);
ALTER TABLE timetable_limit_counters ENABLE ROW LEVEL SECURITY;

-- Timetable generator free workspaces and their email codes
-- (timetable_workspaces_migration.sql).
CREATE EXTENSION IF NOT EXISTS citext;
CREATE TABLE IF NOT EXISTS timetable_workspaces (
  id                UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email             CITEXT      NOT NULL UNIQUE,
  school_name       TEXT,
  person_name       TEXT,
  role              TEXT,
  template          TEXT        NOT NULL DEFAULT 'school',
  setup             JSONB,
  marketing_consent BOOLEAN     NOT NULL DEFAULT false,
  consent_at        TIMESTAMPTZ,
  runs_used         INTEGER     NOT NULL DEFAULT 0 CHECK (runs_used >= 0),
  token_hash        TEXT        UNIQUE,
  token_expires_at  TIMESTAMPTZ,
  created_ip        INET,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  last_active_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
  move_requested_at TIMESTAMPTZ,
  wants_more_at     TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS timetable_workspaces_created_at
  ON timetable_workspaces (created_at DESC);
CREATE TABLE IF NOT EXISTS timetable_email_codes (
  id          UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  email       CITEXT      NOT NULL UNIQUE,
  code_hash   TEXT        NOT NULL,
  attempts    INTEGER     NOT NULL DEFAULT 0,
  expires_at  TIMESTAMPTZ NOT NULL,
  created_ip  INET,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timetable_email_codes_expires_at
  ON timetable_email_codes (expires_at);
ALTER TABLE timetable_workspaces ENABLE ROW LEVEL SECURITY;
ALTER TABLE timetable_email_codes ENABLE ROW LEVEL SECURITY;

-- Timetable generator builds and the timetables they made
-- (timetable_runs_migration.sql).
CREATE TABLE IF NOT EXISTS timetable_runs (
  id             UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id   UUID        NOT NULL REFERENCES timetable_workspaces(id) ON DELETE CASCADE,
  status         TEXT        NOT NULL CHECK (status IN ('ok', 'infeasible', 'error', 'busy', 'timeout', 'limit')),
  counted        BOOLEAN     NOT NULL DEFAULT false,
  setup_snapshot JSONB,
  options        JSONB,
  explanation    JSONB,
  elapsed_ms     INTEGER,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timetable_runs_workspace
  ON timetable_runs (workspace_id, created_at DESC);
CREATE TABLE IF NOT EXISTS timetable_schedules (
  id               UUID        PRIMARY KEY DEFAULT gen_random_uuid(),
  workspace_id     UUID        NOT NULL REFERENCES timetable_workspaces(id) ON DELETE CASCADE,
  run_id           UUID        NOT NULL REFERENCES timetable_runs(id) ON DELETE CASCADE,
  option_index     INTEGER     NOT NULL,
  title            TEXT        NOT NULL,
  sessions         JSONB       NOT NULL,
  share_token_hash TEXT        UNIQUE,
  -- timetable_share_migration.sql
  share_version    INTEGER     NOT NULL DEFAULT 0 CHECK (share_version >= 0),
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS timetable_schedules_workspace
  ON timetable_schedules (workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS timetable_schedules_run
  ON timetable_schedules (run_id);
ALTER TABLE timetable_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE timetable_schedules ENABLE ROW LEVEL SECURITY;

-- Timetable generator free timetables used, kept after a workspace is deleted
-- (timetable_email_runs_migration.sql). Keyed by a hash of the email only.
CREATE TABLE IF NOT EXISTS timetable_email_runs (
  email_key  TEXT        PRIMARY KEY,
  runs_used  INTEGER     NOT NULL CHECK (runs_used >= 0),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE timetable_email_runs ENABLE ROW LEVEL SECURITY;

-- School asset history (school_asset_versions_migration.sql). The private
-- storage bucket is not mirrored here: storage is mocked in tests.
CREATE TABLE IF NOT EXISTS school_asset_versions (
  version_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school_id         UUID NOT NULL REFERENCES schools(school_id) ON DELETE CASCADE,
  school            school NOT NULL,
  asset_type        TEXT NOT NULL CHECK (asset_type IN ('logo', 'principal_signature', 'school_stamp')),
  storage_path      TEXT NOT NULL,
  live_ext          TEXT NOT NULL,
  content_type      TEXT,
  byte_size         INTEGER,
  replaced_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  replaced_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  reason            TEXT NOT NULL CHECK (reason IN ('replaced', 'deleted', 'restored_over')),
  source_action_id  UUID
);
CREATE INDEX IF NOT EXISTS school_asset_versions_lookup ON school_asset_versions (school_id, asset_type, replaced_at DESC);
ALTER TABLE school_asset_versions ENABLE ROW LEVEL SECURITY;

-- Muley, the assistant (assistant_core_migration.sql).
CREATE TABLE IF NOT EXISTS ai_assistant_settings (
  school                    school PRIMARY KEY,
  enabled                   BOOLEAN NOT NULL DEFAULT FALSE,
  role_teacher              BOOLEAN NOT NULL DEFAULT FALSE,
  role_admin                BOOLEAN NOT NULL DEFAULT FALSE,
  role_parent               BOOLEAN NOT NULL DEFAULT FALSE,
  allow_writes              BOOLEAN NOT NULL DEFAULT FALSE,  -- proposals at all
  allow_outward             BOOLEAN NOT NULL DEFAULT FALSE,  -- publish, announce, message
  self_serve                BOOLEAN NOT NULL DEFAULT FALSE,  -- the school's full admin may change the role switches
  transcript_retention_days SMALLINT NOT NULL DEFAULT 90 CHECK (transcript_retention_days BETWEEN 7 AND 365),
  updated_by                UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at                TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at                TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS assistant_notice_acceptances (
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  view            TEXT NOT NULL CHECK (view IN ('STAFF', 'PARENT')),
  notice_version  INTEGER NOT NULL CHECK (notice_version > 0),
  accepted_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, view, notice_version)
);

CREATE TABLE IF NOT EXISTS assistant_conversations (
  conversation_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                 school NOT NULL,
  user_id                UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  view                   TEXT NOT NULL CHECK (view IN ('ADMIN', 'TEACHER', 'PARENT')),
  school_year_id         UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  title                  TEXT,
  refs                   JSONB NOT NULL DEFAULT '{}'::jsonb,
  active_turn_id         UUID,
  active_turn_started_at TIMESTAMPTZ,
  created_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_message_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS assistant_conversations_owner
  ON assistant_conversations (user_id, view, last_message_at DESC);
CREATE INDEX IF NOT EXISTS assistant_conversations_retention
  ON assistant_conversations (school, last_message_at);

CREATE TABLE IF NOT EXISTS assistant_messages (
  message_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id     UUID NOT NULL REFERENCES assistant_conversations(conversation_id) ON DELETE CASCADE,
  seq                 INTEGER NOT NULL,
  turn_id             UUID,
  role                TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'tool', 'event')),
  content             TEXT,
  tool_calls          JSONB,   -- assistant: [{ id, name, args }]
  tool_call_id        TEXT,    -- tool: the call this answers
  tool_name           TEXT,
  display             JSONB,   -- what the person saw beside the text: { traces, cards, choices }
  model               TEXT,
  input_tokens        INTEGER,
  cached_input_tokens INTEGER,
  output_tokens       INTEGER,
  created_at          TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (conversation_id, seq)
);

CREATE TABLE IF NOT EXISTS assistant_attachments (
  attachment_id  TEXT PRIMARY KEY,
  school         public.school NOT NULL,
  user_id        UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  storage_path   TEXT NOT NULL,
  file_name      TEXT NOT NULL,
  content_type   TEXT NOT NULL,
  byte_size      INTEGER NOT NULL CHECK (byte_size > 0),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS assistant_attachments_created ON assistant_attachments (created_at);
CREATE INDEX IF NOT EXISTS assistant_attachments_owner ON assistant_attachments (user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS assistant_actions (
  action_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  conversation_id UUID REFERENCES assistant_conversations(conversation_id) ON DELETE SET NULL,
  school          school NOT NULL,
  school_year_id  UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  user_id         UUID REFERENCES users(user_id) ON DELETE SET NULL,
  kind            TEXT NOT NULL,
  tier            TEXT NOT NULL CHECK (tier IN ('reversible', 'outward')),
  status          TEXT NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'applying', 'applied', 'undoing', 'undone', 'rejected', 'expired', 'failed')),
  title           TEXT NOT NULL,
  args            JSONB NOT NULL,
  preview         JSONB NOT NULL,
  before_state    JSONB NOT NULL,
  before_applied  JSONB,
  after_state     JSONB,
  args_hash       TEXT NOT NULL,
  tool_call_id    TEXT,
  apply_key       TEXT,
  undo_key        TEXT,
  result          JSONB,
  error_code      TEXT,
  error_message   TEXT,
  expires_at      TIMESTAMPTZ NOT NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  applied_at      TIMESTAMPTZ,
  applied_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  undone_at       TIMESTAMPTZ,
  undone_by       UUID REFERENCES users(user_id) ON DELETE SET NULL
);
CREATE UNIQUE INDEX IF NOT EXISTS assistant_actions_toolcall
  ON assistant_actions (conversation_id, tool_call_id) WHERE tool_call_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS assistant_actions_school ON assistant_actions (school, created_at DESC);
CREATE INDEX IF NOT EXISTS assistant_actions_user ON assistant_actions (user_id, created_at DESC);

ALTER TABLE ai_assistant_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_conversations ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_messages ENABLE ROW LEVEL SECURITY;
ALTER TABLE assistant_actions ENABLE ROW LEVEL SECURITY;

-- Payments: a school's Stripe connection (payments_stripe_connect_migration.sql).
CREATE TABLE IF NOT EXISTS payment_accounts (
  payment_account_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                school NOT NULL,
  livemode              BOOLEAN NOT NULL,
  stripe_account_id     TEXT NOT NULL UNIQUE CHECK (stripe_account_id ~ '^acct_[A-Za-z0-9]+$'),
  status                VARCHAR(20) NOT NULL DEFAULT 'onboarding'
                        CHECK (status IN ('onboarding','pending','active','restricted','disconnected')),
  card_payments_status  VARCHAR(20),
  payouts_status        VARCHAR(20),
  requirements_due      INTEGER NOT NULL DEFAULT 0,
  requirements_past_due BOOLEAN NOT NULL DEFAULT false,
  display_name          TEXT,
  country               CHAR(2) NOT NULL DEFAULT 'ca',
  default_currency      CHAR(3) NOT NULL DEFAULT 'cad',
  activated_at          TIMESTAMPTZ,
  last_synced_at        TIMESTAMPTZ,
  last_error            TEXT,
  connected_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
  connected_at          TIMESTAMPTZ NOT NULL DEFAULT now(),
  disconnected_at       TIMESTAMPTZ,
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (school, livemode)
);
ALTER TABLE payment_accounts ENABLE ROW LEVEL SECURITY;

-- Payments: Stripe events inbox (payments_stripe_events_migration.sql).
CREATE TABLE IF NOT EXISTS stripe_events (
  event_id          TEXT PRIMARY KEY CHECK (event_id ~ '^evt_[A-Za-z0-9_]+$'),
  livemode          BOOLEAN NOT NULL,
  type              TEXT NOT NULL,
  stripe_account_id TEXT,
  object_id         TEXT,
  stripe_created_at TIMESTAMPTZ,
  state             VARCHAR(20) NOT NULL DEFAULT 'queued'
                    CHECK (state IN ('queued','running','done','failed')),
  attempts          INTEGER NOT NULL DEFAULT 0,
  next_attempt_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
  claimed_at        TIMESTAMPTZ,
  last_error        TEXT,
  received_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  processed_at      TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS idx_stripe_events_ready
  ON stripe_events (livemode, next_attempt_at) WHERE state IN ('queued','running');
ALTER TABLE stripe_events ENABLE ROW LEVEL SECURITY;

-- Payments: the payment field and the ledger (payments_form_charges_migration.sql).
ALTER TABLE registration_form_fields DROP CONSTRAINT IF EXISTS registration_form_fields_field_type_check;
ALTER TABLE registration_form_fields ADD CONSTRAINT registration_form_fields_field_type_check
  CHECK (field_type IN ('text','email','phone','date','select','radio','textarea','payment'));
ALTER TABLE registration_form_fields ADD COLUMN IF NOT EXISTS payment_config JSONB;

CREATE TABLE IF NOT EXISTS charges (
  charge_id             UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school                school NOT NULL,
  livemode              BOOLEAN NOT NULL,
  source_type           VARCHAR(30) NOT NULL DEFAULT 'form_submission' CHECK (source_type IN ('form_submission')),
  submission_id         UUID UNIQUE REFERENCES registration_form_submissions(submission_id) ON DELETE RESTRICT,
  form_id               UUID REFERENCES registration_forms(form_id) ON DELETE RESTRICT,
  field_id              UUID,
  student_id            UUID REFERENCES students_all(student_id) ON DELETE SET NULL,
  payer_email           TEXT,
  description           TEXT NOT NULL,
  currency              CHAR(3) NOT NULL DEFAULT 'cad',
  amount_cents          INTEGER NOT NULL CHECK (amount_cents > 0),
  amount_paid_cents     INTEGER NOT NULL DEFAULT 0,
  amount_refunded_cents INTEGER NOT NULL DEFAULT 0,
  status                VARCHAR(20) NOT NULL DEFAULT 'unpaid'
                        CHECK (status IN ('unpaid','partially_paid','paid','partially_refunded','refunded','waived')),
  chosen_method         VARCHAR(10) NOT NULL DEFAULT 'card' CHECK (chosen_method IN ('card','offline')),
  paid_at               TIMESTAMPTZ,
  accounting_code       TEXT,
  public_token          UUID NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  payment_account_id    UUID REFERENCES payment_accounts(payment_account_id) ON DELETE SET NULL,
  checkout_session_id   TEXT,
  checkout_url          TEXT,
  checkout_expires_at   TIMESTAMPTZ,
  checkout_attempts     INTEGER NOT NULL DEFAULT 0,
  reminder_sent_at      TIMESTAMPTZ,
  link_sent_at          TIMESTAMPTZ,
  dispute_status        VARCHAR(30),
  created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_charges_school ON charges (school, livemode, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_charges_form ON charges (form_id);
CREATE INDEX IF NOT EXISTS idx_charges_checkout ON charges (checkout_session_id) WHERE checkout_session_id IS NOT NULL;
ALTER TABLE charges ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS charge_lines (
  line_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_id    UUID NOT NULL REFERENCES charges(charge_id) ON DELETE CASCADE,
  item_id      TEXT,
  label        TEXT NOT NULL,
  amount_cents INTEGER NOT NULL CHECK (amount_cents > 0),
  sort_order   INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_charge_lines_charge ON charge_lines (charge_id);
ALTER TABLE charge_lines ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS charge_payments (
  payment_id                 UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  charge_id                  UUID NOT NULL REFERENCES charges(charge_id) ON DELETE CASCADE,
  school                     school NOT NULL,
  kind                       VARCHAR(10) NOT NULL CHECK (kind IN ('card','cash','cheque','other','waiver','refund')),
  amount_cents               INTEGER NOT NULL CHECK (amount_cents >= 0),
  status                     VARCHAR(10) NOT NULL DEFAULT 'succeeded' CHECK (status IN ('pending','succeeded','failed','voided')),
  stripe_checkout_session_id TEXT UNIQUE,
  stripe_payment_intent_id   TEXT,
  stripe_charge_id           TEXT,
  stripe_refund_id           TEXT UNIQUE,
  card_brand                 TEXT,
  card_last4                 TEXT,
  wallet                     TEXT,
  stripe_fee_cents           INTEGER,
  note                       TEXT,
  recorded_by                UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at                 TIMESTAMPTZ NOT NULL DEFAULT now(),
  voided_at                  TIMESTAMPTZ,
  voided_by                  UUID REFERENCES users(user_id) ON DELETE SET NULL
);
CREATE INDEX IF NOT EXISTS idx_charge_payments_charge ON charge_payments (charge_id, created_at);
CREATE INDEX IF NOT EXISTS idx_charge_payments_intent ON charge_payments (stripe_payment_intent_id) WHERE stripe_payment_intent_id IS NOT NULL;
ALTER TABLE charge_payments ENABLE ROW LEVEL SECURITY;

-- Payments: requests and the child link (payments_requests_migration.sql).

CREATE TABLE IF NOT EXISTS payment_requests (
  request_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          school NOT NULL,
  livemode        BOOLEAN NOT NULL,
  school_year_id  UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  title           TEXT NOT NULL,
  -- Shown to families in the email and on their payment page.
  description     TEXT,
  currency        CHAR(3) NOT NULL DEFAULT 'cad',
  amount_cents    INTEGER NOT NULL CHECK (amount_cents > 0),
  due_date        DATE,
  allow_offline   BOOLEAN NOT NULL DEFAULT true,
  accounting_code TEXT,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_payment_requests_school ON payment_requests (school, livemode, created_at DESC);
ALTER TABLE payment_requests ENABLE ROW LEVEL SECURITY;

ALTER TABLE charges DROP CONSTRAINT IF EXISTS charges_source_type_check;
ALTER TABLE charges ADD CONSTRAINT charges_source_type_check
  CHECK (source_type IN ('form_submission','request'));
ALTER TABLE charges ADD COLUMN IF NOT EXISTS request_id UUID REFERENCES payment_requests(request_id) ON DELETE RESTRICT;
-- A student is asked once per request.
CREATE UNIQUE INDEX IF NOT EXISTS uq_charges_request_student ON charges (request_id, student_id)
  WHERE request_id IS NOT NULL AND student_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_charges_student ON charges (student_id) WHERE student_id IS NOT NULL;

ALTER TABLE registration_form_submissions
  ADD COLUMN IF NOT EXISTS student_id UUID REFERENCES students_all(student_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS submitted_by UUID REFERENCES users(user_id) ON DELETE SET NULL;

-- Payments: tax, and responses the office entered (payments_tax_migration.sql).
CREATE TABLE IF NOT EXISTS tax_rates (
  tax_rate_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  name        TEXT NOT NULL,
  rate_milli  INTEGER NOT NULL CHECK (rate_milli > 0 AND rate_milli <= 100000),
  archived_at TIMESTAMPTZ,
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_tax_rates_name ON tax_rates (school, lower(name)) WHERE archived_at IS NULL;
ALTER TABLE tax_rates ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS payment_settings (
  school     school PRIMARY KEY,
  tax_number TEXT,
  updated_by UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE payment_settings ENABLE ROW LEVEL SECURITY;

ALTER TABLE charge_lines
  ADD COLUMN IF NOT EXISTS tax_cents      INTEGER NOT NULL DEFAULT 0,
  ADD COLUMN IF NOT EXISTS tax_name       TEXT,
  ADD COLUMN IF NOT EXISTS tax_rate_milli INTEGER,
  ADD COLUMN IF NOT EXISTS tax_included   BOOLEAN NOT NULL DEFAULT false;
ALTER TABLE charges ADD COLUMN IF NOT EXISTS tax_cents INTEGER NOT NULL DEFAULT 0;

ALTER TABLE payment_requests
  ADD COLUMN IF NOT EXISTS tax_rate_id UUID REFERENCES tax_rates(tax_rate_id) ON DELETE SET NULL,
  ADD COLUMN IF NOT EXISTS tax_mode VARCHAR(10) NOT NULL DEFAULT 'added' CHECK (tax_mode IN ('added','included'));

ALTER TABLE registration_form_submissions
  ADD COLUMN IF NOT EXISTS entered_by UUID REFERENCES users(user_id) ON DELETE SET NULL;

-- Shop: the catalogue (shop_catalogue_migration.sql).
CREATE TABLE IF NOT EXISTS shop_settings (
  school              school PRIMARY KEY,
  is_open             BOOLEAN NOT NULL DEFAULT false,   -- no control for it in this slice
  name                TEXT,                              -- null: "<School name> Shop"
  intro               TEXT,
  closed_message      TEXT,
  who_can_order       VARCHAR(10) NOT NULL DEFAULT 'anyone' CHECK (who_can_order IN ('anyone','families')),
  offer_pickup        BOOLEAN NOT NULL DEFAULT true,
  offer_send_home     BOOLEAN NOT NULL DEFAULT true,
  pickup_note         TEXT,
  allow_offline       BOOLEAN NOT NULL DEFAULT true,     -- pay at the office
  hold_days           INTEGER NOT NULL DEFAULT 7 CHECK (hold_days BETWEEN 1 AND 60),
  notify_mode         VARCHAR(10) NOT NULL DEFAULT 'each' CHECK (notify_mode IN ('each','daily')),
  notify_extra_emails TEXT[] NOT NULL DEFAULT '{}',
  tax_mode            VARCHAR(10) NOT NULL DEFAULT 'added' CHECK (tax_mode IN ('added','included')),
  next_order_number   INTEGER NOT NULL DEFAULT 1001,
  updated_by          UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at          TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE shop_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_categories (
  category_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  name        TEXT NOT NULL,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_categories_name ON shop_categories (school, lower(name));
ALTER TABLE shop_categories ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_products (
  product_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            school NOT NULL,
  category_id       UUID REFERENCES shop_categories(category_id) ON DELETE SET NULL,
  name              TEXT NOT NULL,
  description       TEXT,
  status            VARCHAR(10) NOT NULL DEFAULT 'draft' CHECK (status IN ('draft','active','archived')),
  price_cents       INTEGER CHECK (price_cents IS NULL OR price_cents BETWEEN 50 AND 1000000),
  tax_rate_id       UUID REFERENCES tax_rates(tax_rate_id) ON DELETE SET NULL,
  who_can_order     VARCHAR(10) NOT NULL DEFAULT 'shop' CHECK (who_can_order IN ('shop','families')),
  has_sizes         BOOLEAN NOT NULL DEFAULT false,
  max_per_order     INTEGER NOT NULL DEFAULT 10 CHECK (max_per_order BETWEEN 1 AND 99),
  order_by          DATE,
  availability_note TEXT,
  sort_order        INTEGER NOT NULL DEFAULT 0,
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_products_school ON shop_products (school, status, sort_order);
ALTER TABLE shop_products ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_product_images (
  image_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  path       TEXT NOT NULL,           -- the large copy, inside the bucket
  thumb_path TEXT NOT NULL,
  alt        TEXT,
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_product_images_product ON shop_product_images (product_id, sort_order);
ALTER TABLE shop_product_images ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_variants (
  variant_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  product_id  UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  label       TEXT NOT NULL,
  price_cents INTEGER CHECK (price_cents IS NULL OR price_cents BETWEEN 50 AND 1000000),
  stock_qty   INTEGER CHECK (stock_qty IS NULL OR stock_qty >= 0),
  is_hidden   BOOLEAN NOT NULL DEFAULT false,
  sort_order  INTEGER NOT NULL DEFAULT 0,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_variants_label ON shop_variants (product_id, lower(label));
ALTER TABLE shop_variants ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_stock_movements (
  movement_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  variant_id    UUID NOT NULL REFERENCES shop_variants(variant_id) ON DELETE CASCADE,
  delta         INTEGER NOT NULL,          -- 0 when counting starts or stops
  resulting_qty INTEGER,                   -- null when the size is no longer counted
  reason        VARCHAR(12) NOT NULL CHECK (reason IN ('set','delivery','count','correction','order','cancel','expire','refund','swap')),
  note          TEXT,
  order_id      UUID,                      -- slice 2
  user_id       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_stock_movements_variant ON shop_stock_movements (variant_id, created_at DESC);
ALTER TABLE shop_stock_movements ENABLE ROW LEVEL SECURITY;

-- Shop: orders (shop_orders_migration.sql).
CREATE TABLE IF NOT EXISTS shop_orders (
  order_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         school NOT NULL,
  livemode       BOOLEAN NOT NULL,
  order_number   INTEGER NOT NULL,
  public_token   UUID NOT NULL UNIQUE,        -- the same token as its charge: /pay/<token>
  client_key     UUID NOT NULL,
  status         VARCHAR(20) NOT NULL CHECK (status IN ('awaiting_payment','new','ready','handed_over','cancelled')),
  method         VARCHAR(10) NOT NULL CHECK (method IN ('card','office')),
  fulfilment     VARCHAR(10) NOT NULL CHECK (fulfilment IN ('pickup','send_home')),
  buyer_name     TEXT NOT NULL,
  buyer_email    TEXT NOT NULL,
  buyer_phone    TEXT,
  parent_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL,
  student_name   TEXT,                        -- typed by a guest
  student_grade  TEXT,
  note           TEXT,
  tax_mode       VARCHAR(10) NOT NULL CHECK (tax_mode IN ('added','included')),
  subtotal_cents INTEGER NOT NULL,            -- the lines, before tax added on top
  tax_cents      INTEGER NOT NULL DEFAULT 0,
  total_cents    INTEGER NOT NULL CHECK (total_cents > 0),
  charge_id      UUID REFERENCES charges(charge_id) ON DELETE SET NULL,
  pay_by         TIMESTAMPTZ,                 -- card: cancelled if unpaid after this
  hold_until     TIMESTAMPTZ,                 -- office: enforced from slice 3
  cancelled_at   TIMESTAMPTZ,
  cancel_reason  VARCHAR(20),
  created_at     TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_orders_number ON shop_orders (school, livemode, order_number);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_orders_client_key ON shop_orders (school, client_key);
CREATE INDEX IF NOT EXISTS idx_shop_orders_school ON shop_orders (school, livemode, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_shop_orders_pay_by ON shop_orders (pay_by) WHERE status = 'awaiting_payment';
ALTER TABLE shop_orders ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_order_lines (
  line_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id         UUID NOT NULL REFERENCES shop_orders(order_id) ON DELETE CASCADE,
  product_id       UUID REFERENCES shop_products(product_id) ON DELETE SET NULL,
  variant_id       UUID REFERENCES shop_variants(variant_id) ON DELETE SET NULL,
  product_name     TEXT NOT NULL,             -- copies, so editing a product never rewrites an order
  variant_label    TEXT,                      -- null for a product without sizes
  image_path       TEXT,                      -- the cover's thumbnail at the time
  unit_price_cents INTEGER NOT NULL,
  quantity         INTEGER NOT NULL CHECK (quantity BETWEEN 1 AND 99),
  amount_cents     INTEGER NOT NULL,
  tax_cents        INTEGER NOT NULL DEFAULT 0,
  tax_name         TEXT,
  tax_rate_milli   INTEGER,
  tax_included     BOOLEAN NOT NULL DEFAULT false,
  student_id       UUID REFERENCES students_all(student_id) ON DELETE SET NULL,
  student_name     TEXT,                      -- the child's name at the time
  handed_over_qty  INTEGER NOT NULL DEFAULT 0, -- slice 3
  sort_order       INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_order ON shop_order_lines (order_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_variant ON shop_order_lines (variant_id);
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_product ON shop_order_lines (product_id);
ALTER TABLE shop_order_lines ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS shop_order_events (
  event_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  order_id   UUID NOT NULL REFERENCES shop_orders(order_id) ON DELETE CASCADE,
  kind       VARCHAR(30) NOT NULL,            -- placed, paid, cancelled, email_sent, ...
  detail     JSONB NOT NULL DEFAULT '{}',
  user_id    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_order_events_order ON shop_order_events (order_id, created_at);
ALTER TABLE shop_order_events ENABLE ROW LEVEL SECURITY;

-- What an order took from stock, to give back exactly that when it is cancelled.
CREATE INDEX IF NOT EXISTS idx_shop_stock_movements_order ON shop_stock_movements (order_id) WHERE order_id IS NOT NULL;

-- The ledger: a third source, and lines that carry a quantity and a photo.
ALTER TABLE charges DROP CONSTRAINT IF EXISTS charges_source_type_check;
ALTER TABLE charges ADD CONSTRAINT charges_source_type_check
  CHECK (source_type IN ('form_submission','request','shop_order'));
ALTER TABLE charges ADD COLUMN IF NOT EXISTS shop_order_id UUID REFERENCES shop_orders(order_id) ON DELETE SET NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_charges_shop_order ON charges (shop_order_id) WHERE shop_order_id IS NOT NULL;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS quantity INTEGER NOT NULL DEFAULT 1;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS unit_amount_cents INTEGER;
ALTER TABLE charge_lines ADD COLUMN IF NOT EXISTS image_path TEXT;

-- Shop: the office's tools (shop_office_migration.sql).
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS office_note   TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS ready_at      TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS reminded_at   TIMESTAMPTZ;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS cancel_note   TEXT;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS cancelled_by  UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS handed_over_at TIMESTAMPTZ;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS handed_over_by UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS last_summary_at TIMESTAMPTZ;
CREATE INDEX IF NOT EXISTS idx_shop_orders_hold ON shop_orders (hold_until) WHERE status IN ('new','ready') AND method = 'office';

-- Shop: office extras (shop_extras_migration.sql).
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS banner_path TEXT;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS banner_small_path TEXT;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS low_stock_alerts BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS low_stock_at INTEGER NOT NULL DEFAULT 3 CHECK (low_stock_at BETWEEN 1 AND 50);
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS channel VARCHAR(10) NOT NULL DEFAULT 'online' CHECK (channel IN ('online','counter'));
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS placed_by UUID REFERENCES users(user_id) ON DELETE SET NULL;
ALTER TABLE shop_orders ALTER COLUMN buyer_email DROP NOT NULL;

-- Shop: options, and limits on who can buy (shop_options_migration.sql; its
-- backfill has nothing to do on an empty schema).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS options JSONB NOT NULL DEFAULT '[]';
ALTER TABLE shop_variants ADD COLUMN IF NOT EXISTS option_values TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shop_product_images ADD COLUMN IF NOT EXISTS option_index INTEGER;
ALTER TABLE shop_product_images ADD COLUMN IF NOT EXISTS option_value TEXT;
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS grades TEXT[] NOT NULL DEFAULT '{}';
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS limit_qty INTEGER CHECK (limit_qty IS NULL OR limit_qty BETWEEN 1 AND 99);
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS limit_per VARCHAR(10) CHECK (limit_per IS NULL OR limit_per IN ('student','family'));
CREATE INDEX IF NOT EXISTS idx_shop_orders_parent ON shop_orders (parent_user_id, school, livemode) WHERE parent_user_id IS NOT NULL;

-- Shop: bundles (shop_bundles_migration.sql).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'product' CHECK (kind IN ('product','bundle'));
CREATE TABLE IF NOT EXISTS shop_bundle_items (
  item_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  bundle_id  UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE CASCADE,
  product_id UUID NOT NULL REFERENCES shop_products(product_id) ON DELETE RESTRICT,
  quantity   INTEGER NOT NULL DEFAULT 1 CHECK (quantity BETWEEN 1 AND 10),
  sort_order INTEGER NOT NULL DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_shop_bundle_items_bundle ON shop_bundle_items (bundle_id, sort_order);
CREATE INDEX IF NOT EXISTS idx_shop_bundle_items_product ON shop_bundle_items (product_id);
ALTER TABLE shop_bundle_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS kind VARCHAR(10) NOT NULL DEFAULT 'item' CHECK (kind IN ('item','bundle','part'));
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS parent_line_id UUID REFERENCES shop_order_lines(line_id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_shop_order_lines_parent ON shop_order_lines (parent_line_id) WHERE parent_line_id IS NOT NULL;

-- Shop: discounts (shop_discounts_migration.sql).
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS staff_price_cents INTEGER CHECK (staff_price_cents IS NULL OR staff_price_cents BETWEEN 50 AND 1000000);
ALTER TABLE shop_products ADD COLUMN IF NOT EXISTS discountable BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE shop_variants ADD COLUMN IF NOT EXISTS staff_price_cents INTEGER CHECK (staff_price_cents IS NULL OR staff_price_cents BETWEEN 50 AND 1000000);
ALTER TABLE shop_settings ADD COLUMN IF NOT EXISTS sibling_percent INTEGER CHECK (sibling_percent IS NULL OR sibling_percent BETWEEN 1 AND 90);

CREATE TABLE IF NOT EXISTS shop_discount_codes (
  code_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           school NOT NULL,
  code             VARCHAR(20) NOT NULL,                 -- stored in capitals
  kind             VARCHAR(10) NOT NULL CHECK (kind IN ('percent','amount')),
  percent          INTEGER CHECK (percent IS NULL OR percent BETWEEN 1 AND 100),
  amount_cents     INTEGER CHECK (amount_cents IS NULL OR amount_cents >= 50),
  product_ids      UUID[] NOT NULL DEFAULT '{}',         -- empty: everything that can be discounted
  starts_on        DATE,
  ends_on          DATE,
  min_subtotal_cents INTEGER CHECK (min_subtotal_cents IS NULL OR min_subtotal_cents > 0),
  max_uses         INTEGER CHECK (max_uses IS NULL OR max_uses > 0),
  once_per_family  BOOLEAN NOT NULL DEFAULT false,
  active           BOOLEAN NOT NULL DEFAULT true,
  note             TEXT,                                 -- for the office only
  created_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS uq_shop_discount_codes ON shop_discount_codes (school, code);
ALTER TABLE shop_discount_codes ENABLE ROW LEVEL SECURITY;

ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_code_id UUID REFERENCES shop_discount_codes(code_id) ON DELETE SET NULL;
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_code VARCHAR(20);          -- the code as it was, kept if the code is deleted
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0;   -- everything that came off, all lines
ALTER TABLE shop_orders ADD COLUMN IF NOT EXISTS staff_user_id UUID REFERENCES users(user_id) ON DELETE SET NULL;  -- a staff member's own order
CREATE INDEX IF NOT EXISTS idx_shop_orders_code ON shop_orders (discount_code_id) WHERE discount_code_id IS NOT NULL;

ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS list_amount_cents INTEGER;      -- what the line would have cost; null: nothing came off
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS discount_cents INTEGER NOT NULL DEFAULT 0;
ALTER TABLE shop_order_lines ADD COLUMN IF NOT EXISTS discount_label TEXT;            -- "Staff price", "Sibling 10%", "WELCOME10", or two joined with " + "


-- ─── School bells (school_bells_migration.sql) ───────────────

-- One row per school, made on the first write. No row = bells on, rev 1.
CREATE TABLE IF NOT EXISTS school_bell_settings (
  school       public.school PRIMARY KEY,
  enabled      BOOLEAN NOT NULL DEFAULT TRUE,   -- FALSE: every bell is paused
  rev          BIGINT  NOT NULL DEFAULT 1,      -- bumped by every bell, day, sound or settings write
  updated_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Times are minutes from midnight in the school's time zone.
CREATE TABLE IF NOT EXISTS school_bells (
  bell_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          public.school NOT NULL,
  label           TEXT NOT NULL DEFAULT '' CHECK (char_length(label) <= 60),
  time_min        SMALLINT NOT NULL CHECK (time_min BETWEEN 0 AND 1439),
  days            SMALLINT[] NOT NULL                            -- ISO weekdays, Monday = 1
                    CHECK (cardinality(days) BETWEEN 1 AND 7 AND days <@ ARRAY[1,2,3,4,5,6,7]::SMALLINT[]),
  sound           TEXT NOT NULL DEFAULT 'builtin:bell',          -- 'builtin:<key>' or a school_bell_sounds id
  ring_seconds    SMALLINT CHECK (ring_seconds IS NULL OR ring_seconds IN (5,10,15,20,30,45,60)),  -- NULL: play once
  enabled         BOOLEAN NOT NULL DEFAULT TRUE,
  from_timetable  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at      TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_school_bells_school ON school_bells (school, time_min);

-- One date's own bells. silent: no bells that day; otherwise `bells` is the
-- whole list: [{ "timeMin": 495, "label": "", "sound": "builtin:bell", "ringSeconds": null }]
CREATE TABLE IF NOT EXISTS school_bell_days (
  school      public.school NOT NULL,
  day_date    DATE NOT NULL,
  silent      BOOLEAN NOT NULL DEFAULT FALSE,
  bells       JSONB NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(bells) = 'array'),
  note        TEXT CHECK (note IS NULL OR char_length(note) <= 120),
  updated_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (school, day_date)
);

-- A school's own sounds; the files are in the private bell-sounds bucket.
CREATE TABLE IF NOT EXISTS school_bell_sounds (
  sound_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        public.school NOT NULL,
  name          TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 60),
  storage_path  TEXT NOT NULL,                                   -- <SCHOOL>/<sound_id>.<ext>
  mime          TEXT NOT NULL,
  bytes         INTEGER NOT NULL,
  -- school_bells_sounds_v2_migration.sql: the file's length as measured at
  -- upload, and the part that plays (NULL start = file start, NULL end = file end).
  duration_ms   INTEGER CONSTRAINT school_bell_sounds_duration_check CHECK (duration_ms IS NULL OR duration_ms > 0),
  start_ms      INTEGER CONSTRAINT school_bell_sounds_start_check CHECK (start_ms IS NULL OR start_ms >= 0),
  end_ms        INTEGER,
  created_by    UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT school_bell_sounds_range_check CHECK (end_ms IS NULL OR end_ms > COALESCE(start_ms, 0))
);
CREATE INDEX IF NOT EXISTS idx_school_bell_sounds_school ON school_bell_sounds (school);

-- A tablet or computer by the speakers. Paired with a short code, then known
-- by a random token kept only as a hash; deleting the row revokes it.
CREATE TABLE IF NOT EXISTS school_bell_devices (
  device_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            public.school NOT NULL,
  name              TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 40),
  pair_code_hash    TEXT,                                        -- sha256; cleared when used
  pair_expires_at   TIMESTAMPTZ,
  token_hash        TEXT,                                        -- sha256 of the device token; NULL until paired
  paired_at         TIMESTAMPTZ,
  platform          TEXT,                                        -- 'web' | 'ios' | 'android'
  app_version       TEXT,
  last_seen_at      TIMESTAMPTZ,
  status            JSONB NOT NULL DEFAULT '{}'::jsonb,          -- the device's last report
  first_started_at  TIMESTAMPTZ,                                 -- alerts start once it has run
  command           JSONB,                                       -- { id, kind, sound, ringSeconds, expiresAt, by }
  command_result    JSONB,                                       -- { id, state, at }
  unhealthy_since   TIMESTAMPTZ,
  alert_open        BOOLEAN NOT NULL DEFAULT FALSE,
  last_alert_at     TIMESTAMPTZ,
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_school_bell_devices_school ON school_bell_devices (school);
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_bell_devices_token ON school_bell_devices (token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_bell_devices_code  ON school_bell_devices (pair_code_hash) WHERE pair_code_hash IS NOT NULL;

ALTER TABLE school_bell_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bells         ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_days     ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_sounds   ENABLE ROW LEVEL SECURITY;
ALTER TABLE school_bell_devices  ENABLE ROW LEVEL SECURITY;

-- ─── Staff check-in (staff_check_in_migration.sql) ───────────────
CREATE TABLE IF NOT EXISTS staff_check_in_events (
  event_id           UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school             public.school NOT NULL,
  user_id            UUID NOT NULL REFERENCES users(user_id),
  work_date          DATE NOT NULL,
  occurred_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  action             TEXT NOT NULL CHECK (action IN ('in', 'out', 'absent')),
  outcome            TEXT NOT NULL DEFAULT 'accepted' CHECK (outcome IN ('accepted', 'refused')),
  network            TEXT NOT NULL CHECK (network IN ('school', 'waived', 'refused', 'not_checked')),
  -- The address tested: an exact IPv4 address or an IPv6 /64. Never a full IPv6 address.
  network_key        TEXT,
  source             TEXT NOT NULL CHECK (source IN ('app', 'web', 'office')),
  corrects_event_id  UUID REFERENCES staff_check_in_events(event_id),
  voids              BOOLEAN NOT NULL DEFAULT FALSE,
  -- The office member who made a fix.
  recorded_by        UUID REFERENCES users(user_id),
  -- The staff member's own note (an absence), or the office's reason for a fix.
  note               TEXT,
  created_at         TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_events_refused CHECK ((outcome = 'refused') = (network = 'refused')),
  CONSTRAINT staff_check_in_events_office CHECK (
    source <> 'office' OR (recorded_by IS NOT NULL AND note IS NOT NULL AND length(btrim(note)) > 0)
  ),
  CONSTRAINT staff_check_in_events_fix CHECK ((corrects_event_id IS NULL AND NOT voids) OR source = 'office'),
  CONSTRAINT staff_check_in_events_void CHECK (NOT voids OR corrects_event_id IS NOT NULL)
);
CREATE INDEX IF NOT EXISTS staff_check_in_events_day_idx ON staff_check_in_events (school, work_date, user_id, occurred_at);
CREATE INDEX IF NOT EXISTS staff_check_in_events_user_idx ON staff_check_in_events (user_id, work_date);

-- Append-only, in the database and not just in code. TRUNCATE (tests) still works.
CREATE OR REPLACE FUNCTION staff_check_in_events_append_only() RETURNS trigger AS $$
BEGIN
  -- Erasing seeded test accounts (the Playground reset) says so for its own
  -- transaction: SET LOCAL staff_check_in.erase_test_data = 'on'. The app never does.
  IF TG_OP = 'DELETE' AND current_setting('staff_check_in.erase_test_data', true) = 'on' THEN
    RETURN OLD;
  END IF;
  RAISE EXCEPTION 'staff_check_in_events is append-only: add a correcting row instead';
END;
$$ LANGUAGE plpgsql;
DROP TRIGGER IF EXISTS staff_check_in_events_no_change ON staff_check_in_events;
CREATE TRIGGER staff_check_in_events_no_change
  BEFORE UPDATE OR DELETE ON staff_check_in_events
  FOR EACH ROW EXECUTE FUNCTION staff_check_in_events_append_only();

-- The school's networks. Saving the first one turns the network check on.
CREATE TABLE IF NOT EXISTS staff_check_in_networks (
  network_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       public.school NOT NULL,
  label        TEXT NOT NULL CHECK (length(btrim(label)) BETWEEN 1 AND 80),
  network_key  TEXT NOT NULL,
  family       TEXT NOT NULL CHECK (family IN ('v4', 'v6')),
  created_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (school, network_key)
);

-- When staff are expected in, and the reminders. No row = the defaults:
-- the school start time from the pay schedule, 10 minutes' grace, a
-- morning reminder, no leaving reminder.
CREATE TABLE IF NOT EXISTS staff_check_in_settings (
  school                 public.school PRIMARY KEY,
  expected_rule          TEXT NOT NULL DEFAULT 'school_start' CHECK (expected_rule IN ('school_start', 'fixed', 'first_class')),
  expected_time          TIME,
  grace_minutes          INT NOT NULL DEFAULT 10 CHECK (grace_minutes BETWEEN 0 AND 120),
  morning_reminder       BOOLEAN NOT NULL DEFAULT TRUE,
  leaving_reminder_time  TIME,
  updated_by             UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at             TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_settings_fixed CHECK (expected_rule <> 'fixed' OR expected_time IS NOT NULL)
);

-- One person's own expected time: a set time, or their first class in the
-- published timetable. Overrides the school's rule.
CREATE TABLE IF NOT EXISTS staff_expected_times (
  user_id        UUID PRIMARY KEY REFERENCES users(user_id) ON DELETE CASCADE,
  school         public.school NOT NULL,
  rule           TEXT NOT NULL CHECK (rule IN ('fixed', 'first_class')),
  expected_time  TIME,
  updated_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_expected_times_fixed CHECK ((rule = 'fixed') = (expected_time IS NOT NULL))
);

-- Days the school Wi-Fi isn't needed to check in (it's down, staff are on a
-- trip): taps are taken from anywhere and marked as such.
CREATE TABLE IF NOT EXISTS staff_check_in_wifi_free_days (
  free_day_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school       public.school NOT NULL,
  start_date   DATE NOT NULL,
  end_date     DATE NOT NULL,
  reason       TEXT CHECK (reason IS NULL OR length(reason) <= 200),
  created_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT staff_check_in_wifi_free_days_range CHECK (end_date >= start_date AND end_date - start_date <= 31)
);
CREATE INDEX IF NOT EXISTS staff_check_in_wifi_free_days_school_idx ON staff_check_in_wifi_free_days (school, start_date, end_date);

-- First and last seen on the school network (SchoolMule opened there). History only.
CREATE TABLE IF NOT EXISTS staff_seen_days (
  user_id     UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  work_date   DATE NOT NULL,
  school      public.school NOT NULL,
  first_seen  TIMESTAMPTZ NOT NULL,
  last_seen   TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (user_id, work_date)
);
CREATE INDEX IF NOT EXISTS staff_seen_days_school_idx ON staff_seen_days (school, work_date);

-- One row per reminder sent, so a restart or a second server never sends it twice.
CREATE TABLE IF NOT EXISTS staff_check_in_reminders (
  user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  work_date  DATE NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('morning', 'leaving')),
  sent_at    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, work_date, kind)
);

-- The API reads these with the service connection; nothing reads them
-- through Supabase's public API.
ALTER TABLE staff_check_in_events         ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_networks       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_settings       ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_expected_times          ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_wifi_free_days ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_seen_days               ENABLE ROW LEVEL SECURITY;
ALTER TABLE staff_check_in_reminders      ENABLE ROW LEVEL SECURITY;

-- ─── General attendance writes through to class attendance (class_attendance_general_sync_migration.sql) ───

-- Production's attendance tables have no timestamps: match it, so a query that writes one fails here too.
ALTER TABLE general_attendance DROP COLUMN IF EXISTS created_at, DROP COLUMN IF EXISTS updated_at;
ALTER TABLE class_attendance   DROP COLUMN IF EXISTS created_at, DROP COLUMN IF EXISTS updated_at;

ALTER TABLE class_attendance ADD COLUMN IF NOT EXISTS from_general     BOOLEAN NOT NULL DEFAULT FALSE;  -- status came from General Attendance
ALTER TABLE class_attendance ADD COLUMN IF NOT EXISTS teacher_status attendance_status;               -- while from_general: the teacher's own mark underneath
ALTER TABLE class_attendance ADD CONSTRAINT class_attendance_teacher_status_only_general CHECK (from_general OR teacher_status IS NULL);
CREATE INDEX IF NOT EXISTS class_attendance_from_general_idx ON class_attendance (student_id, attendance_date) WHERE from_general;
CREATE INDEX IF NOT EXISTS class_students_student_idx ON class_students (student_id);

-- ─── Certificate Templates (certificate_templates_migration.sql) ───
CREATE TABLE IF NOT EXISTS certificate_templates (
  template_id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      school NOT NULL,
  name        TEXT NOT NULL CONSTRAINT certificate_templates_name_check
                CHECK (char_length(btrim(name)) BETWEEN 1 AND 100),
  design      JSONB NOT NULL,
  is_default  BOOLEAN NOT NULL DEFAULT FALSE,
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS certificate_templates_school_name_key ON certificate_templates (school, lower(name));
CREATE UNIQUE INDEX IF NOT EXISTS certificate_templates_one_default ON certificate_templates (school) WHERE is_default;
ALTER TABLE student_views ADD COLUMN IF NOT EXISTS certificate_template_id UUID REFERENCES certificate_templates(template_id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS student_views_certificate_template_idx ON student_views (certificate_template_id) WHERE certificate_template_id IS NOT NULL;
ALTER TABLE certificate_templates ENABLE ROW LEVEL SECURITY;

-- ═══ form_files_signatures_migration.sql ═══
-- form_files_signatures_migration.sql
--
-- Forms: file upload, tick box and signature fields.
--
--   registration_form_fields.help_text   instructions under a question
--   registration_form_files              one row per file a family uploads. No
--                                        submission_id until the form is sent.
--   registration_form_signatures         what was signed, by whom, when, and the
--                                        exact wording. Never updated.
--   registration_file_deletions          stored files to delete. Filled by a
--                                        trigger, so every way of deleting a
--                                        response or form removes its files.
--   form-files                           a private bucket
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses it;
-- this closes the Data API path).

BEGIN;

ALTER TABLE registration_form_fields DROP CONSTRAINT IF EXISTS registration_form_fields_field_type_check;
ALTER TABLE registration_form_fields ADD CONSTRAINT registration_form_fields_field_type_check
  CHECK (field_type IN ('text','email','phone','date','select','radio','textarea','payment','file','checkbox','signature'));
ALTER TABLE registration_form_fields ADD COLUMN IF NOT EXISTS help_text TEXT;

ALTER TABLE registration_form_submissions ADD COLUMN IF NOT EXISTS answers_edited_at TIMESTAMPTZ;
ALTER TABLE registration_form_submissions ADD COLUMN IF NOT EXISTS answers_edited_by UUID REFERENCES users(user_id) ON DELETE SET NULL;

-- ─── Files ───
CREATE TABLE IF NOT EXISTS registration_form_files (
  file_id        UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  form_id        UUID NOT NULL REFERENCES registration_forms(form_id) ON DELETE CASCADE,
  -- The question it answers. Not a foreign key: the file outlives the question.
  field_id       UUID NOT NULL,
  field_label    TEXT NOT NULL,
  submission_id  UUID REFERENCES registration_form_submissions(submission_id) ON DELETE CASCADE,
  file_name      TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type   TEXT NOT NULL,
  size_bytes     BIGINT NOT NULL CHECK (size_bytes > 0),
  storage_path   TEXT NOT NULL UNIQUE,
  -- SHA-256 of the secret only the uploading browser holds.
  secret_hash    CHAR(64) NOT NULL,
  status         VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','uploaded')),
  sort_order     INTEGER NOT NULL DEFAULT 0,
  ip_address     INET,
  created_at     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  uploaded_at    TIMESTAMPTZ,
  CHECK (submission_id IS NULL OR status = 'uploaded')
);
CREATE INDEX IF NOT EXISTS idx_form_files_submission ON registration_form_files(submission_id) WHERE submission_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_form_files_form ON registration_form_files(form_id);
CREATE INDEX IF NOT EXISTS idx_form_files_unsent ON registration_form_files(created_at) WHERE submission_id IS NULL;

-- ─── Signatures ───
CREATE TABLE IF NOT EXISTS registration_form_signatures (
  signature_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school         public.school NOT NULL,
  submission_id  UUID NOT NULL REFERENCES registration_form_submissions(submission_id) ON DELETE CASCADE,
  field_id       UUID NOT NULL,
  field_label    TEXT NOT NULL,
  signer_name    TEXT NOT NULL CHECK (char_length(signer_name) BETWEEN 1 AND 200),
  method         VARCHAR(5) NOT NULL CHECK (method IN ('drawn','typed')),
  -- { width, height, strokes: [[x, y, x, y, …], …] } when drawn.
  drawing        JSONB,
  signed_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- The form as the family saw it, and what they had answered.
  wording        JSONB NOT NULL,
  wording_hash   CHAR(64) NOT NULL,
  signed_answers JSONB NOT NULL,
  ip_address     INET,
  UNIQUE (submission_id, field_id),
  CHECK ((method = 'drawn') = (drawing IS NOT NULL))
);

CREATE OR REPLACE FUNCTION refuse_form_signature_change() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  RAISE EXCEPTION 'A form signature can never be changed';
END $$;
DROP TRIGGER IF EXISTS trg_form_signature_immutable ON registration_form_signatures;
CREATE TRIGGER trg_form_signature_immutable BEFORE UPDATE ON registration_form_signatures
  FOR EACH ROW EXECUTE FUNCTION refuse_form_signature_change();

-- ─── Stored files to delete ───
CREATE TABLE IF NOT EXISTS registration_file_deletions (
  storage_path  TEXT PRIMARY KEY,
  not_before    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- An upload link lives two hours, so a file removed at once is removed again after this.
  final_after   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS idx_file_deletions_due ON registration_file_deletions(not_before);

CREATE OR REPLACE FUNCTION queue_form_file_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.registration_file_deletions (storage_path, final_after)
  VALUES (OLD.storage_path, OLD.created_at + INTERVAL '3 hours')
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_form_file_deleted ON registration_form_files;
CREATE TRIGGER trg_form_file_deleted AFTER DELETE ON registration_form_files
  FOR EACH ROW EXECUTE FUNCTION queue_form_file_deletion();

ALTER TABLE registration_form_files ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_form_signatures ENABLE ROW LEVEL SECURITY;
ALTER TABLE registration_file_deletions ENABLE ROW LEVEL SECURITY;

-- ─── The private bucket (Supabase only; the test database has no storage schema) ───
-- 50 MB is the most the Free plan allows. On Pro: raise the project's global
-- limit, this number and FORM_UPLOAD_MAX_MB together.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('form-files', 'form-files', false, 52428800)
    ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;
  END IF;
END $$;

COMMIT;

-- ─── Absence reasons and notes (attendance_reasons_migration.sql) ───
CREATE TABLE IF NOT EXISTS attendance_reasons (
  reason_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school     public.school NOT NULL,
  label      TEXT NOT NULL CHECK (char_length(btrim(label)) BETWEEN 1 AND 60),
  excused    BOOLEAN NOT NULL,
  sort_order INTEGER NOT NULL DEFAULT 0,
  retired_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE UNIQUE INDEX IF NOT EXISTS attendance_reasons_label_key ON attendance_reasons (school, lower(btrim(label)));
ALTER TABLE attendance_reasons ENABLE ROW LEVEL SECURITY;

ALTER TABLE general_attendance
  ADD COLUMN IF NOT EXISTS reason_id UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS note      TEXT;
ALTER TABLE class_attendance
  ADD COLUMN IF NOT EXISTS reason_id         UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS note              TEXT,
  ADD COLUMN IF NOT EXISTS teacher_reason_id UUID REFERENCES attendance_reasons(reason_id),
  ADD COLUMN IF NOT EXISTS teacher_note      TEXT;

DO $$
BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'general_attendance_reason_only_away') THEN
    ALTER TABLE general_attendance ADD CONSTRAINT general_attendance_reason_only_away
      CHECK ((reason_id IS NULL AND note IS NULL) OR COALESCE(status IN ('ABSENT', 'LATE'), FALSE));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'class_attendance_reason_only_away') THEN
    ALTER TABLE class_attendance ADD CONSTRAINT class_attendance_reason_only_away
      CHECK ((reason_id IS NULL AND note IS NULL) OR COALESCE(status IN ('ABSENT', 'LATE'), FALSE));
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'class_attendance_teacher_reason_only_away') THEN
    ALTER TABLE class_attendance ADD CONSTRAINT class_attendance_teacher_reason_only_away
      CHECK ((teacher_reason_id IS NULL AND teacher_note IS NULL)
             OR (from_general AND COALESCE(teacher_status IN ('ABSENT', 'LATE'), FALSE)));
  END IF;
END $$;

-- Whether a reason is in use, and the days that carry one.
CREATE INDEX IF NOT EXISTS general_attendance_reason_idx ON general_attendance (reason_id) WHERE reason_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS class_attendance_reason_idx ON class_attendance (reason_id) WHERE reason_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS class_attendance_teacher_reason_idx ON class_attendance (teacher_reason_id) WHERE teacher_reason_id IS NOT NULL;

-- ─── The default list ───
CREATE OR REPLACE FUNCTION add_default_attendance_reasons() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.attendance_reasons (school, label, excused, sort_order)
  SELECT NEW.school_code, d.label, d.excused, d.n
    FROM (VALUES (0, 'Sick', TRUE), (1, 'Medical appointment', TRUE), (2, 'Family reason', TRUE),
                 (3, 'Religious holiday', TRUE), (4, 'Travel', FALSE), (5, 'Weather or transport', TRUE),
                 (6, 'Other', FALSE), (7, 'Unexplained', FALSE)) AS d(n, label, excused)
  ON CONFLICT DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_school_attendance_reasons ON schools;
CREATE TRIGGER trg_school_attendance_reasons AFTER INSERT ON schools
  FOR EACH ROW EXECUTE FUNCTION add_default_attendance_reasons();

-- The schools already here, once: a school with a list keeps it as it is.
INSERT INTO attendance_reasons (school, label, excused, sort_order)
SELECT s.school_code, d.label, d.excused, d.n
  FROM schools s
 CROSS JOIN (VALUES (0, 'Sick', TRUE), (1, 'Medical appointment', TRUE), (2, 'Family reason', TRUE),
                    (3, 'Religious holiday', TRUE), (4, 'Travel', FALSE), (5, 'Weather or transport', TRUE),
                    (6, 'Other', FALSE), (7, 'Unexplained', FALSE)) AS d(n, label, excused)
 WHERE NOT EXISTS (SELECT 1 FROM attendance_reasons r WHERE r.school = s.school_code)
ON CONFLICT DO NOTHING;

-- ═══ media_library_migration.sql ═══
-- media_library_migration.sql
--
-- Media Library: a shared photo and file drive for each school's staff.
--
--   media_library_settings    on or off, the storage limit and the space used,
--                             per school. No row means off.
--   media_library_folders     the folder tree
--   media_library_items       one row per file: up to three stored objects (the
--                             untouched original, a screen copy, a thumbnail)
--   media_library_deletions   stored objects to erase. Filled by a trigger, so
--                             every way of deleting an item removes its objects.
--   media_library_downloads   estimated bytes downloaded, per school and month
--   media-library             a private bucket
--
-- Entirely additive and safe to re-run. RLS on (the backend role bypasses it;
-- this closes the Data API path).


CREATE TABLE IF NOT EXISTS media_library_settings (
  school       public.school PRIMARY KEY,
  enabled      BOOLEAN NOT NULL DEFAULT FALSE,
  limit_bytes  BIGINT NOT NULL DEFAULT 53687091200 CHECK (limit_bytes > 0), -- 50 GB
  -- Originals, copies, uploads under way and trash. Kept by trg_media_item_space.
  used_bytes   BIGINT NOT NULL DEFAULT 0,
  updated_at   TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- ─── Folders ───
CREATE TABLE IF NOT EXISTS media_library_folders (
  folder_id   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      public.school NOT NULL,
  parent_id   UUID,
  name        TEXT NOT NULL CHECK (char_length(name) BETWEEN 1 AND 120),
  created_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at  TIMESTAMPTZ,
  deleted_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  -- The folder this one went to the trash with; null when it was deleted itself.
  trash_root  UUID,
  UNIQUE (school, folder_id),
  CHECK (parent_id IS DISTINCT FROM folder_id),
  -- (school, …): a folder can never sit in another school's folder.
  FOREIGN KEY (school, parent_id) REFERENCES media_library_folders (school, folder_id) ON DELETE SET NULL (parent_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_key ON media_library_folders
  (school, COALESCE(parent_id, '00000000-0000-0000-0000-000000000000'::uuid), lower(name)) WHERE deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_folders_parent_idx ON media_library_folders (school, parent_id);
CREATE INDEX IF NOT EXISTS media_folders_trash_idx ON media_library_folders (deleted_at) WHERE deleted_at IS NOT NULL;

-- ─── Files ───
CREATE TABLE IF NOT EXISTS media_library_items (
  item_id          UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           public.school NOT NULL,
  folder_id        UUID,
  uploaded_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  -- Made up by the device for one picked file: asking again gives the same row.
  client_key       UUID NOT NULL,
  status           VARCHAR(10) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'ready')),
  kind             VARCHAR(10) NOT NULL CHECK (kind IN ('photo', 'pdf', 'document')),
  file_name        TEXT NOT NULL CHECK (char_length(file_name) BETWEEN 1 AND 255),
  content_type     TEXT NOT NULL,
  width            INTEGER,
  height           INTEGER,
  original_path    TEXT NOT NULL UNIQUE,
  size_bytes       BIGINT NOT NULL CHECK (size_bytes > 0),
  view_path        TEXT UNIQUE,
  view_bytes       BIGINT NOT NULL DEFAULT 0 CHECK (view_bytes >= 0),
  thumb_path       TEXT UNIQUE,
  thumb_bytes      BIGINT NOT NULL DEFAULT 0 CHECK (thumb_bytes >= 0),
  -- Read links, kept so a browser sees the same address and uses its cache.
  thumb_link       TEXT,
  thumb_link_until TIMESTAMPTZ,
  view_link        TEXT,
  view_link_until  TIMESTAMPTZ,
  caption          TEXT CHECK (char_length(caption) BETWEEN 1 AND 500),
  -- The clock where the photo was taken, and that clock's offset when known.
  taken_at         TIMESTAMP,
  taken_offset     SMALLINT CHECK (taken_offset BETWEEN -840 AND 840),
  taken_source     VARCHAR(6) CHECK (taken_source IN ('photo', 'manual')),
  -- taken_at, or the time it was added on the school's clock.
  sorted_at        TIMESTAMP NOT NULL,
  pinned           BOOLEAN NOT NULL DEFAULT FALSE,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_ticket_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at       TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  deleted_at       TIMESTAMPTZ,
  deleted_by       UUID REFERENCES users(user_id) ON DELETE SET NULL,
  trash_root       UUID,
  UNIQUE (uploaded_by, client_key),
  CHECK ((taken_at IS NULL) = (taken_source IS NULL)),
  FOREIGN KEY (school, folder_id) REFERENCES media_library_folders (school, folder_id) ON DELETE SET NULL (folder_id)
);
CREATE INDEX IF NOT EXISTS media_items_taken_idx ON media_library_items (school, folder_id, pinned, sorted_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_added_idx ON media_library_items (school, folder_id, pinned, created_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_name_idx  ON media_library_items (school, folder_id, pinned, lower(file_name), item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_size_idx  ON media_library_items (school, folder_id, pinned, size_bytes, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_person_idx ON media_library_items (uploaded_by, school) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_folder_idx ON media_library_items (folder_id);
CREATE INDEX IF NOT EXISTS media_items_trash_idx ON media_library_items (school, deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_items_pending_idx ON media_library_items (last_ticket_at) WHERE status = 'pending';

-- ─── Stored objects to erase ───
CREATE TABLE IF NOT EXISTS media_library_deletions (
  storage_path  TEXT PRIMARY KEY,
  not_before    TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  -- An upload link lives two hours, so an object removed before that is removed again after it.
  final_after   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  attempts      INTEGER NOT NULL DEFAULT 0,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
CREATE INDEX IF NOT EXISTS media_deletions_due_idx ON media_library_deletions (not_before);

CREATE OR REPLACE FUNCTION queue_media_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.media_library_deletions (storage_path, final_after)
  SELECT p, OLD.last_ticket_at + INTERVAL '3 hours'
    FROM unnest(ARRAY[OLD.original_path, OLD.view_path, OLD.thumb_path]) AS p
   WHERE p IS NOT NULL
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_media_item_deleted ON media_library_items;
CREATE TRIGGER trg_media_item_deleted AFTER DELETE ON media_library_items
  FOR EACH ROW EXECUTE FUNCTION queue_media_deletion();

-- The space used follows the rows: one statement-level update per change.
CREATE OR REPLACE FUNCTION count_media_space() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.media_library_settings s SET used_bytes = s.used_bytes + d.bytes
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes) AS bytes FROM new_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes - d.bytes)
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes) AS bytes FROM old_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSE
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes + d.bytes)
      FROM (SELECT n.school, SUM(n.size_bytes + n.view_bytes + n.thumb_bytes - o.size_bytes - o.view_bytes - o.thumb_bytes) AS bytes
              FROM new_rows n JOIN old_rows o USING (item_id) GROUP BY n.school) d
     WHERE s.school = d.school AND d.bytes <> 0;
  END IF;
  RETURN NULL;
END $$;
DROP TRIGGER IF EXISTS trg_media_space_insert ON media_library_items;
CREATE TRIGGER trg_media_space_insert AFTER INSERT ON media_library_items
  REFERENCING NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();
DROP TRIGGER IF EXISTS trg_media_space_delete ON media_library_items;
CREATE TRIGGER trg_media_space_delete AFTER DELETE ON media_library_items
  REFERENCING OLD TABLE AS old_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();
DROP TRIGGER IF EXISTS trg_media_space_update ON media_library_items;
CREATE TRIGGER trg_media_space_update AFTER UPDATE ON media_library_items
  REFERENCING OLD TABLE AS old_rows NEW TABLE AS new_rows FOR EACH STATEMENT EXECUTE FUNCTION count_media_space();

-- ─── Estimated downloads ───
CREATE TABLE IF NOT EXISTS media_library_downloads (
  school  public.school NOT NULL,
  month   DATE NOT NULL,
  bytes   BIGINT NOT NULL DEFAULT 0,
  PRIMARY KEY (school, month)
);

ALTER TABLE media_library_settings ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_folders ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_deletions ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_downloads ENABLE ROW LEVEL SECURITY;

-- Every school off, except the test school.
INSERT INTO media_library_settings (school, enabled)
SELECT school_code, TRUE FROM schools WHERE school_code::text = 'PLAYGROUND'
ON CONFLICT (school) DO NOTHING;

-- ─── The private bucket (Supabase only; the test database has no storage schema) ───
-- 100 MB a file. The project's own limit (Storage → Settings) applies too: 50 MB
-- at most on Free. Raise that one, this one and MEDIA_LIBRARY_MAX_MB together.
DO $$
BEGIN
  IF to_regclass('storage.buckets') IS NOT NULL THEN
    INSERT INTO storage.buckets (id, name, public, file_size_limit)
    VALUES ('media-library', 'media-library', false, 104857600)
    ON CONFLICT (id) DO UPDATE SET public = false, file_size_limit = EXCLUDED.file_size_limit;
  END IF;
END $$;

-- ═══ media_library_drive_migration.sql ═══
-- media_library_drive_migration.sql
--
-- Media Library, the Drive-like part: Undo, "Select all", Recent and Pinned.
--
--   placed_at                 when a file or folder last arrived where it is
--                             (added, moved, restored). "Select all" names a
--                             moment, and what arrived after it is left alone.
--   media_library_changes     what one move, pin, rename or delete changed and
--                             how it was before, so Undo reverses exactly that.
--                             Cleared after two days (services/media/cleanup.js).
--
-- After media_library_migration.sql. Entirely additive and safe to re-run.


ALTER TABLE media_library_items   ADD COLUMN IF NOT EXISTS placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
ALTER TABLE media_library_folders ADD COLUMN IF NOT EXISTS placed_at TIMESTAMPTZ NOT NULL DEFAULT NOW();

-- Recent and Pinned read across folders.
CREATE INDEX IF NOT EXISTS media_items_recent_idx ON media_library_items (school, created_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL;
CREATE INDEX IF NOT EXISTS media_items_pinned_idx ON media_library_items (school, sorted_at, item_id) WHERE status = 'ready' AND deleted_at IS NULL AND pinned;

CREATE TABLE IF NOT EXISTS media_library_changes (
  change_id       UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school          public.school NOT NULL,
  user_id         UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  action          VARCHAR(10) NOT NULL CHECK (action IN ('move', 'pin', 'unpin', 'trash', 'rename')),
  -- Only what really changed, side by side with how it was. No foreign keys:
  -- a file erased meanwhile is simply not found again.
  item_ids        UUID[] NOT NULL DEFAULT '{}',
  item_folders    UUID[] NOT NULL DEFAULT '{}',
  folder_ids      UUID[] NOT NULL DEFAULT '{}',
  folder_parents  UUID[] NOT NULL DEFAULT '{}',
  -- move: where to (null is the top level). made_folder: made for this move.
  to_folder       UUID,
  made_folder     UUID,
  -- rename: of the one file or folder.
  old_name        TEXT,
  new_name        TEXT,
  created_at      TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  undone_at       TIMESTAMPTZ
);
CREATE INDEX IF NOT EXISTS media_changes_age_idx ON media_library_changes (created_at);
ALTER TABLE media_library_changes ENABLE ROW LEVEL SECURITY;


-- ═══ media_library_sharing_migration.sql ═══
-- media_library_sharing_migration.sql
--
-- Media Library sharing: people see only what they own or what has been shared
-- with them (media.manage sees everything).
--
--   media_library_shares    who may see a folder (with everything in it) or a
--                           file, and how much they may do. user_id null is all
--                           staff, later ones too. via 'link': they opened a
--                           link that any staff member may use.
--   media_library_hidden    what someone took off their own Shared with me
--   link_open               any staff member with the link may view it
--
-- Two people may each have a top-level folder of the same name: neither sees
-- the other's. After media_library_drive_migration.sql. Safe to re-run.

BEGIN;

ALTER TABLE media_library_folders ADD COLUMN IF NOT EXISTS link_open BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE media_library_items   ADD COLUMN IF NOT EXISTS link_open BOOLEAN NOT NULL DEFAULT FALSE;

CREATE TABLE IF NOT EXISTS media_library_shares (
  share_id    UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school      public.school NOT NULL,
  folder_id   UUID REFERENCES media_library_folders(folder_id) ON DELETE CASCADE,
  item_id     UUID REFERENCES media_library_items(item_id) ON DELETE CASCADE,
  user_id     UUID REFERENCES users(user_id) ON DELETE CASCADE,
  level       SMALLINT NOT NULL CHECK (level BETWEEN 1 AND 3), -- 1 view, 2 add, 3 edit
  via         VARCHAR(6) NOT NULL DEFAULT 'person' CHECK (via IN ('person', 'link')),
  shared_by   UUID REFERENCES users(user_id) ON DELETE SET NULL,
  shared_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CHECK (num_nonnulls(folder_id, item_id) = 1),
  CHECK (via = 'person' OR (user_id IS NOT NULL AND level = 1))
);
CREATE UNIQUE INDEX IF NOT EXISTS media_shares_folder_key ON media_library_shares
  (folder_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE folder_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_shares_item_key ON media_library_shares
  (item_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE item_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS media_shares_person_idx ON media_library_shares (school, user_id);

CREATE TABLE IF NOT EXISTS media_library_hidden (
  user_id    UUID NOT NULL REFERENCES users(user_id) ON DELETE CASCADE,
  -- A folder or a file; cleared when it is shared with them again.
  thing_id   UUID NOT NULL,
  hidden_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (user_id, thing_id)
);

ALTER TABLE media_library_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_hidden ENABLE ROW LEVEL SECURITY;

DROP INDEX IF EXISTS media_folders_name_key;
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_in_key ON media_library_folders
  (school, parent_id, lower(name)) WHERE deleted_at IS NULL AND parent_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS media_folders_name_top_key ON media_library_folders
  (school, created_by, lower(name)) WHERE deleted_at IS NULL AND parent_id IS NULL;

COMMIT;

-- ═══ media_library_videos_migration.sql ═══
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

-- ═══ media_library_families_migration.sql ═══
-- media_library_families_migration.sql
--
-- Albums: a Media Library folder shared with families.
--
--   media_library_settings   families_enabled, a school's own switch for this
--   media_library_albums     one row per folder that was ever shared with
--                            families: title, message, cover, who sees it.
--                            stopped_at: not shared (any more).
--   media_library_album_items  what staff decided about a photo or video in an
--                            album. No row, or one from before it last arrived
--                            in the album, means it waits for review.
--   media_library_items      family_*: the copy of a photo that families
--                            download, without place or camera details
--   notification_prefs       photo_albums: a parent's own switch for the email
--
-- After media_library_videos_migration.sql. Additive, safe to re-run.


ALTER TABLE media_library_settings  ADD COLUMN IF NOT EXISTS families_enabled BOOLEAN NOT NULL DEFAULT FALSE;
ALTER TABLE media_library_downloads ADD COLUMN IF NOT EXISTS family_bytes BIGINT NOT NULL DEFAULT 0;
ALTER TABLE notification_prefs      ADD COLUMN IF NOT EXISTS photo_albums BOOLEAN NOT NULL DEFAULT TRUE;

ALTER TABLE media_library_items
  ADD COLUMN IF NOT EXISTS family_path  TEXT UNIQUE,
  ADD COLUMN IF NOT EXISTS family_bytes BIGINT NOT NULL DEFAULT 0 CHECK (family_bytes >= 0);

CREATE TABLE IF NOT EXISTS media_library_albums (
  album_id         UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school           public.school NOT NULL,
  school_year_id   UUID REFERENCES school_years(school_year_id) ON DELETE SET NULL,
  folder_id        UUID NOT NULL UNIQUE REFERENCES media_library_folders(folder_id) ON DELETE CASCADE,
  with_subfolders  BOOLEAN NOT NULL DEFAULT FALSE,
  title            VARCHAR(120) NOT NULL,
  message          VARCHAR(1000),
  cover_item_id    UUID REFERENCES media_library_items(item_id) ON DELETE SET NULL,
  scope            VARCHAR(6) NOT NULL CHECK (scope IN ('school', 'grade', 'class')),
  grades           TEXT[] NOT NULL DEFAULT '{}',
  class_ids        UUID[] NOT NULL DEFAULT '{}',
  shared_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  shared_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  stopped_at       TIMESTAMPTZ,
  -- Rises each time it is shared again after a stop: families hear of it once each time.
  share_no         INTEGER NOT NULL DEFAULT 1,
  -- Families are told once the copies are ready: asked at tell_asked_at, done at told_at.
  tell_asked_at    TIMESTAMPTZ,
  tell_kind        VARCHAR(4) CHECK (tell_kind IN ('new', 'more')),
  told_at          TIMESTAMPTZ,
  CHECK (scope <> 'grade' OR cardinality(grades) > 0),
  CHECK (scope <> 'class' OR cardinality(class_ids) > 0)
);
CREATE INDEX IF NOT EXISTS media_albums_school_idx ON media_library_albums (school) WHERE stopped_at IS NULL;

CREATE TABLE IF NOT EXISTS media_library_album_items (
  album_id    UUID NOT NULL REFERENCES media_library_albums(album_id) ON DELETE CASCADE,
  item_id     UUID NOT NULL REFERENCES media_library_items(item_id) ON DELETE CASCADE,
  state       VARCHAR(6) NOT NULL CHECK (state IN ('shown', 'hidden')),
  decided_at  TIMESTAMPTZ NOT NULL DEFAULT clock_timestamp(),
  decided_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  PRIMARY KEY (album_id, item_id)
);
CREATE INDEX IF NOT EXISTS media_album_items_item_idx ON media_library_album_items (item_id);

ALTER TABLE media_library_albums ENABLE ROW LEVEL SECURITY;
ALTER TABLE media_library_album_items ENABLE ROW LEVEL SECURITY;

CREATE OR REPLACE FUNCTION queue_media_deletion() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  INSERT INTO public.media_library_deletions (storage_path, final_after)
  SELECT p, OLD.last_ticket_at + INTERVAL '3 hours'
    FROM unnest(ARRAY[OLD.original_path, OLD.view_path, OLD.thumb_path, OLD.play_path, OLD.family_path]) AS p
   WHERE p IS NOT NULL
  ON CONFLICT (storage_path) DO NOTHING;
  RETURN NULL;
END $$;

CREATE OR REPLACE FUNCTION count_media_space() RETURNS trigger
LANGUAGE plpgsql SET search_path = '' AS $$
BEGIN
  IF TG_OP = 'INSERT' THEN
    UPDATE public.media_library_settings s SET used_bytes = s.used_bytes + d.bytes
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes + family_bytes) AS bytes FROM new_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSIF TG_OP = 'DELETE' THEN
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes - d.bytes)
      FROM (SELECT school, SUM(size_bytes + view_bytes + thumb_bytes + play_bytes + family_bytes) AS bytes FROM old_rows GROUP BY school) d
     WHERE s.school = d.school;
  ELSE
    UPDATE public.media_library_settings s SET used_bytes = GREATEST(0, s.used_bytes + d.bytes)
      FROM (SELECT n.school, SUM(n.size_bytes + n.view_bytes + n.thumb_bytes + n.play_bytes + n.family_bytes
                               - o.size_bytes - o.view_bytes - o.thumb_bytes - o.play_bytes - o.family_bytes) AS bytes
              FROM new_rows n JOIN old_rows o USING (item_id) GROUP BY n.school) d
     WHERE s.school = d.school AND d.bytes <> 0;
  END IF;
  RETURN NULL;
END $$;

-- ============================================================
-- Tuition statements (database/migrations/tuition_statements_migration.sql)
-- ============================================================
CREATE TABLE IF NOT EXISTS tuition_statement_settings (
  school            school PRIMARY KEY,
  -- NULL means the default: the school's own email (schools.email).
  contact_email     TEXT,
  subject_template  TEXT,
  body_template     TEXT,
  footer_note       TEXT,
  -- { schoolYearId, from, to, includeEarlier }: where the page starts next time.
  last_period       JSONB,
  updated_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at        TIMESTAMPTZ NOT NULL DEFAULT NOW()
);
ALTER TABLE tuition_statement_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS tuition_statement_runs (
  run_id            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school            school NOT NULL,
  school_year_id    UUID NOT NULL REFERENCES school_years(school_year_id) ON DELETE CASCADE,
  from_month        CHAR(7) NOT NULL CHECK (from_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  to_month          CHAR(7) NOT NULL CHECK (to_month ~ '^[0-9]{4}-(0[1-9]|1[0-2])$'),
  period_label      TEXT NOT NULL,
  -- { includeEarlier, scope }
  options           JSONB NOT NULL DEFAULT '{}'::jsonb,
  subject_template  TEXT NOT NULL,
  body_template     TEXT NOT NULL,
  contact_email     TEXT,
  footer_note       TEXT,
  as_of             TIMESTAMPTZ,
  family_count      INT NOT NULL DEFAULT 0,
  owing_count       INT NOT NULL DEFAULT 0,
  paid_count        INT NOT NULL DEFAULT 0,
  total_owing       NUMERIC(12,2) NOT NULL DEFAULT 0,
  created_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  created_at        TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  cancelled_at      TIMESTAMPTZ,
  cancelled_by      UUID REFERENCES users(user_id) ON DELETE SET NULL,
  deleted_at        TIMESTAMPTZ,
  deleted_by        UUID REFERENCES users(user_id) ON DELETE SET NULL,
  CHECK (from_month <= to_month)
);
CREATE INDEX IF NOT EXISTS idx_tuition_statement_runs_school
  ON tuition_statement_runs (school, school_year_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_tuition_statement_runs_period
  ON tuition_statement_runs (school, school_year_id, from_month, to_month);
CREATE INDEX IF NOT EXISTS idx_tuition_statement_runs_created_by
  ON tuition_statement_runs (created_by) WHERE created_by IS NOT NULL;
ALTER TABLE tuition_statement_runs ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS tuition_statement_items (
  item_id      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  run_id       UUID NOT NULL REFERENCES tuition_statement_runs(run_id) ON DELETE CASCADE,
  school       school NOT NULL,
  -- No foreign key: the history outlives a deleted family (families are per year).
  family_id    UUID NOT NULL,
  family_name  TEXT NOT NULL,
  status       TEXT NOT NULL CHECK (status IN ('owing', 'paid', 'credit')),
  owing        NUMERIC(12,2) NOT NULL DEFAULT 0,
  -- The addresses the statement was sent to, as reviewed.
  recipients   JSONB NOT NULL DEFAULT '[]'::jsonb,
  snapshot     JSONB NOT NULL,
  hash         TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE (run_id, family_id)
);
CREATE INDEX IF NOT EXISTS idx_tuition_statement_items_family
  ON tuition_statement_items (school, family_id);
ALTER TABLE tuition_statement_items ENABLE ROW LEVEL SECURITY;

-- ═══ list_import_migration.sql ═══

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
  kind        TEXT NOT NULL CHECK (kind IN ('students', 'staff', 'parents', 'classes', 'unknown', 'skip')),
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
  entity    TEXT NOT NULL CHECK (entity IN ('student', 'user', 'class', 'guardian_added', 'guardian_linked')),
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

-- high_school_02_settings.sql
CREATE TABLE IF NOT EXISTS school_secondary_settings (
  school                  school PRIMARY KEY,
  enabled                 BOOLEAN NOT NULL DEFAULT FALSE,
  top_grade               TEXT NOT NULL DEFAULT '12' CHECK (top_grade IN ('9','10','11','12')),
  ministry_school_number  TEXT,
  board_name              TEXT,
  board_number            TEXT,
  families_see            TEXT NOT NULL DEFAULT 'emailed' CHECK (families_see IN ('emailed', 'locked', 'never')),
  -- The school asked SchoolMule to confirm it can grant credits.
  credit_requested_at     TIMESTAMPTZ,
  credit_requested_by     UUID REFERENCES users(user_id) ON DELETE SET NULL,
  enabled_at              TIMESTAMPTZ,
  enabled_by              UUID REFERENCES users(user_id) ON DELETE SET NULL,
  updated_at              TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_by              UUID REFERENCES users(user_id) ON DELETE SET NULL
);
ALTER TABLE school_secondary_settings ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS school_credit_authority (
  authority_id  UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  school        school NOT NULL,
  granted_on    DATE NOT NULL,
  ended_on      DATE CHECK (ended_on >= granted_on),
  note          TEXT,
  confirmed_by  UUID REFERENCES users(user_id) ON DELETE SET NULL,
  confirmed_at  TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  ended_by      UUID REFERENCES users(user_id) ON DELETE SET NULL
);
ALTER TABLE school_credit_authority ENABLE ROW LEVEL SECURITY;
CREATE INDEX IF NOT EXISTS idx_school_credit_authority_school ON school_credit_authority (school, granted_on DESC);
-- At most one open period per school.
CREATE UNIQUE INDEX IF NOT EXISTS uq_school_credit_authority_open ON school_credit_authority (school) WHERE ended_on IS NULL;

ALTER TABLE school_classroom_settings
  DROP CONSTRAINT IF EXISTS school_classroom_settings_login_from_grade_check,
  DROP CONSTRAINT IF EXISTS school_classroom_settings_qr_until_grade_check,
  DROP CONSTRAINT IF EXISTS school_classroom_settings_student_email_from_grade_check,
  ADD CONSTRAINT school_classroom_settings_login_from_grade_check
    CHECK (login_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12')),
  ADD CONSTRAINT school_classroom_settings_qr_until_grade_check
    CHECK (qr_until_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12')),
  ADD CONSTRAINT school_classroom_settings_student_email_from_grade_check
    CHECK (student_email_from_grade IS NULL OR student_email_from_grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12'));

ALTER TABLE student_account_requests
  DROP CONSTRAINT IF EXISTS student_account_requests_grade_check,
  ADD CONSTRAINT student_account_requests_grade_check
    CHECK (grade IN ('JK','SK','1','2','3','4','5','6','7','8','9','10','11','12'));

ALTER TABLE report_template_assignments
  DROP CONSTRAINT IF EXISTS report_template_assignments_grades_check,
  ADD CONSTRAINT report_template_assignments_grades_check
    CHECK (grades IS NULL OR grades <@ ARRAY['JK','SK','1','2','3','4','5','6','7','8','9','10','11','12']::TEXT[]);
