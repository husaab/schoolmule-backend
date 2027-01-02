-- ============================================================
-- Finance → Tuition → Statements: email each family a PDF of what it owes
-- for a period (a month, a run of months, a term, the year).
--
--   tuition_statement_settings  one row per school: the contact email, the
--                               subject and message, the footer note, and the
--                               last period used. No row = every default.
--   tuition_statement_runs      one row per Send: the period, the options,
--                               the words used, who sent it, the totals at
--                               send time. Cancel and Remove set a flag.
--   tuition_statement_items     one row per family in a send: the statement
--                               snapshot (everything the PDF and the email
--                               print), so what was reviewed is what goes
--                               out and the history prints it as it was sent.
--
-- Each email is an email_outbox row (kind 'tuition_statement', subject
-- 'tuition_statement_item' + item_id), one per address, as report emails do.
-- No money is written here and nothing reaches QuickBooks.
--
-- Additive only and safe to re-run. Requires email_outbox_migration.sql and
-- finance_qbo_migration.sql. Apply BEFORE the backend that reads it.
-- ============================================================
BEGIN;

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

COMMIT;
