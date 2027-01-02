-- High school, part 1a: Grades 9 to 12 exist.
--
-- Adds four values to the grade enum. Nothing uses them until a school
-- switches high school on (high_school_02_settings.sql).
--
-- Run this file ON ITS OWN, outside a transaction: a value added to an enum
-- can't be used until the transaction that added it has committed.
-- Additive only and safe to re-run.
ALTER TYPE "GRADE" ADD VALUE IF NOT EXISTS '9' AFTER '8';
ALTER TYPE "GRADE" ADD VALUE IF NOT EXISTS '10' AFTER '9';
ALTER TYPE "GRADE" ADD VALUE IF NOT EXISTS '11' AFTER '10';
ALTER TYPE "GRADE" ADD VALUE IF NOT EXISTS '12' AFTER '11';
