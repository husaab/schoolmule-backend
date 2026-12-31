-- billing_migration.sql
--
-- Schools paying SchoolMule by card, through Stripe Billing.
--
--   schools          the plan a school pays for, as Stripe last told us, and
--                    the owner's own say: a school let off paying, or a price
--                    of its own. Every school there today keeps the defaults,
--                    which say nothing about paying, so nothing changes for it.
--                    Also the start of billing for a school that was here
--                    before sign-up opened (a founder school), which the owner
--                    decides school by school.
--   billing_price_schedule  what such a school agreed to pay, month by month.
--   billing_events   Stripe's events by their id, so each one is handled once.
--                    What an event said is not kept, only what became of it.
--   billing_locks    one row while somebody opens a school's payment page.
--   billing_notices  which billing emails a school was sent. `kind` names the
--                    occasion too (trial_ending:2027-01-28), so an email goes
--                    once for each, and again after the owner extends a trial.
--
-- One Stripe customer or subscription can never belong to two schools.
-- The other billing_* and stripe_* names in this database (payment_accounts,
-- stripe_events) are families paying schools, which this doesn't touch.
--
-- Safe to run again. Entirely additive. Apply BEFORE the backend that reads it:
-- sign-in reads these columns.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS billing_exempt         BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS plan                   TEXT,
  ADD COLUMN IF NOT EXISTS billing_interval       TEXT,
  ADD COLUMN IF NOT EXISTS stripe_customer_id     TEXT,
  -- When the owner last made us forget the school's customer: the next one is made anew.
  ADD COLUMN IF NOT EXISTS stripe_customer_forgotten_at TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS stripe_subscription_id TEXT,
  -- Stripe's own word: active, trialing, past_due, unpaid, canceled, paused.
  ADD COLUMN IF NOT EXISTS subscription_status    TEXT,
  -- When the first payment for this subscription went through: a plan chosen in
  -- the free trial isn't charged until that ends, and lifts no limit until then.
  ADD COLUMN IF NOT EXISTS subscription_first_paid_at TIMESTAMPTZ,
  -- When this subscription ended in Stripe; NULL while it goes on.
  ADD COLUMN IF NOT EXISTS subscription_ended_at  TIMESTAMPTZ,
  -- The school's first payment ever, whatever subscription it has now; never
  -- cleared: the trial limits don't come back to a school that has paid.
  ADD COLUMN IF NOT EXISTS billing_first_paid_at  TIMESTAMPTZ,
  -- The end of the last period that was paid for. Not current_period_end, which
  -- Stripe moves on when it sends an invoice, paid or not.
  ADD COLUMN IF NOT EXISTS billing_paid_to        TIMESTAMPTZ,
  -- When the plan ends or renews (services/billing/subscriptions.js).
  ADD COLUMN IF NOT EXISTS current_period_end     TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS cancel_at_period_end   BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS past_due_since         TIMESTAMPTZ,
  -- What the owner has set for the next time the school chooses a custom plan.
  ADD COLUMN IF NOT EXISTS custom_monthly_cents   INTEGER,
  -- What Stripe charges it now, each time, before tax and discount: the prices
  -- in our code and custom_monthly_cents can change without that changing.
  ADD COLUMN IF NOT EXISTS subscription_amount_cents  INTEGER,
  ADD COLUMN IF NOT EXISTS subscription_interval      TEXT,
  -- The coupon in words, from its own fields: "20% off".
  ADD COLUMN IF NOT EXISTS subscription_discount_note TEXT,
  -- A founder school pays nothing and is never asked to, until the owner starts
  -- billing for it: the price is agreed, in billing_price_schedule.
  ADD COLUMN IF NOT EXISTS billing_started_at     TIMESTAMPTZ,
  -- Such a school is never made read-only for not paying, unless the owner says so
  -- here. Since when: it has its days of grace from then.
  ADD COLUMN IF NOT EXISTS billing_enforced       BOOLEAN NOT NULL DEFAULT FALSE,
  ADD COLUMN IF NOT EXISTS billing_enforced_at    TIMESTAMPTZ;

ALTER TABLE schools
  DROP CONSTRAINT IF EXISTS schools_plan_check,
  DROP CONSTRAINT IF EXISTS schools_billing_interval_check,
  DROP CONSTRAINT IF EXISTS schools_custom_monthly_cents_check;
ALTER TABLE schools
  ADD CONSTRAINT schools_plan_check CHECK (plan IS NULL OR plan IN ('small', 'medium', 'large', 'custom')),
  ADD CONSTRAINT schools_billing_interval_check CHECK (billing_interval IS NULL OR billing_interval IN ('month', 'year')),
  ADD CONSTRAINT schools_custom_monthly_cents_check CHECK (custom_monthly_cents IS NULL OR custom_monthly_cents BETWEEN 100 AND 8000000);

CREATE UNIQUE INDEX IF NOT EXISTS schools_stripe_customer_idx ON schools (stripe_customer_id) WHERE stripe_customer_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS schools_stripe_subscription_idx ON schools (stripe_subscription_id) WHERE stripe_subscription_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS billing_price_schedule (
  school        TEXT NOT NULL,
  -- The 1st of a month. This price counts from then until the next line.
  starts_on     DATE NOT NULL CONSTRAINT billing_price_schedule_first_check CHECK (EXTRACT(DAY FROM starts_on) = 1),
  -- Before tax; NULL: not billed.
  monthly_cents INTEGER CONSTRAINT billing_price_schedule_cents_check CHECK (monthly_cents BETWEEN 100 AND 8000000),
  PRIMARY KEY (school, starts_on)
);
ALTER TABLE billing_price_schedule ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS billing_events (
  event_id    TEXT PRIMARY KEY,
  type        TEXT,
  -- Whose it turned out to be; NULL when it was nobody's.
  school      TEXT,
  received_at TIMESTAMPTZ DEFAULT NOW(),
  -- NULL: not handled yet, or it failed and Stripe will send it again.
  handled_at  TIMESTAMPTZ,
  error       TEXT
);
ALTER TABLE billing_events ENABLE ROW LEVEL SECURITY;

CREATE TABLE IF NOT EXISTS billing_notices (
  school  TEXT NOT NULL,
  kind    TEXT NOT NULL,
  -- The Toronto day.
  sent_on DATE NOT NULL,
  PRIMARY KEY (school, kind)
);
ALTER TABLE billing_notices ENABLE ROW LEVEL SECURITY;

-- Who is opening a school's payment page now (services/billing/locks.js): one at
-- a time, so that a school can't be sold two plans. A row that ran out counts for
-- nothing. A table and not an advisory lock: behind a connection pooler a
-- session's lock may be let go of early, or never.
CREATE TABLE IF NOT EXISTS billing_locks (
  school     TEXT PRIMARY KEY,
  holder     UUID NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL
);
ALTER TABLE billing_locks ENABLE ROW LEVEL SECURITY;

COMMIT;
