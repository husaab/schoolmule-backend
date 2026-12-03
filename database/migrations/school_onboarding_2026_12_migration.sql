-- School onboarding (2026-12-02): Observe → Schools, the public signup
-- directory, uploaded school logos, and "Set a password" in Settings.
--
-- 1. schools.signup_listed / signup_position: which schools the public /signup
--    directory shows, in what order (dense 1..n among listed schools; the
--    Observe → Schools API keeps it dense). PLAYGROUND stays unlisted.
-- 2. schools.logo_path / logo_email_path: the logo the platform owner uploaded
--    in Observe, in the public school-assets bucket (<CODE>/brand/logo.webp and
--    <CODE>/brand/logo-email.png). NULL = the built-in file, else an initial.
-- 3. users.password_set_at: when the person chose the password they sign in
--    with. NULL = no password they know (an invite not taken up yet, or an
--    account opened or taken up with Google/Apple, whose password is a random
--    hash). Settings offers "Set a password" (no current password) for NULL.
--    Backfill: accounts without a Google/Apple link chose their password;
--    linked ones can't be told apart, so they count as not knowing it, which
--    only means Settings offers them "Set a password" behind a fresh sign-in.
--
-- Idempotent.

ALTER TABLE schools
  ADD COLUMN IF NOT EXISTS signup_listed boolean NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS signup_position integer,
  ADD COLUMN IF NOT EXISTS logo_path text,
  ADD COLUMN IF NOT EXISTS logo_email_path text;

-- Today's static directory order (schoolmule/src/lib/schoolUtils.ts
-- SIGNUP_SCHOOLS), leaving #2 for Greenhill Islamic School.
UPDATE schools SET signup_listed = true,
  signup_position = CASE school_code::text
    WHEN 'ALHAADIACADEMY' THEN 1
    WHEN 'JCC' THEN 3
    WHEN 'ALZAHRAINSTITUTE' THEN 4
    WHEN 'PETERBOROUGHMONTESSORI' THEN 5
    WHEN 'BLISSCARMANPS' THEN 6
  END
WHERE school_code::text IN ('ALHAADIACADEMY', 'JCC', 'ALZAHRAINSTITUTE', 'PETERBOROUGHMONTESSORI', 'BLISSCARMANPS')
  AND signup_position IS NULL;

ALTER TABLE users ADD COLUMN IF NOT EXISTS password_set_at timestamptz;

UPDATE users
SET password_set_at = COALESCE(last_modified_at, created_at)
WHERE password_set_at IS NULL
  AND password <> '!'
  AND google_sub IS NULL
  AND apple_sub IS NULL;
