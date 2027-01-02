-- signup_source_migration.sql
--
-- Where a school that starts itself on /start came from, for Observe → Schools
-- → Sign-ups and the owner's "New school" email:
--   heard_from  the founder's own answer to "How did you hear about SchoolMule?"
--               (optional; a word from services/schoolSignup/source.js)
--   came_from   the word after ?from= in the link they followed, such as
--               schoolmule.ca/start?from=ofis
--
-- Only adds two empty columns. Safe to run again. Run before the backend that writes them.

ALTER TABLE school_signups
  ADD COLUMN IF NOT EXISTS heard_from TEXT,
  ADD COLUMN IF NOT EXISTS came_from TEXT;
