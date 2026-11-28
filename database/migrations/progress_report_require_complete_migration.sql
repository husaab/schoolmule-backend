-- Progress report feedback: every field before it saves (2026-11-28).
--
-- report_comment_limits.require_complete: on the progress_report row, a
-- teacher can't save a student's progress report feedback (grades 1-8) until
-- Core Standards, Work Habits, Behavior and the comment are all filled in (a
-- goals-and-comment class: its one rating and the comment). Clearing every
-- field still saves. The report_card row's value is not read.
--
-- On unless a school turns it off: existing rows take TRUE, and a school with
-- no progress_report row reads as TRUE (COALESCE in the rules queries).
-- School setup → Report templates → Comments switches it.
--
-- Run BEFORE deploying the backend that reads it. Idempotent.

ALTER TABLE report_comment_limits
  ADD COLUMN IF NOT EXISTS require_complete BOOLEAN NOT NULL DEFAULT TRUE;
