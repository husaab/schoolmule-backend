-- ============================================================
-- Parent–teacher meetings: tell each teacher about changes (2026-12-08).
--
-- When one of a teacher's meetings is booked, moved, cancelled or switched
-- between in person and a phone call, the teacher is emailed (outbox kind
-- ptm_teacher_update); changes close together go in one email. The office
-- can turn it off for an event (email_teacher_updates); on by default,
-- existing events included.
--
-- Additive only. Apply BEFORE the backend that reads
-- ptm_events.email_teacher_updates. Safe to re-run.
-- ============================================================
BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE ptm_events ADD COLUMN IF NOT EXISTS email_teacher_updates BOOLEAN NOT NULL DEFAULT TRUE;

COMMIT;
