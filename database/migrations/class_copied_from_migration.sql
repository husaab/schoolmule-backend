-- class_copied_from_migration.sql
--
-- A class made as a copy of another (Prepare next term, Duplicate class)
-- remembers which one. Two sections of a grade can share the subject and the
-- teacher ("Grade 5 Arabic" twice), so names alone can't say which Term 2
-- class belongs to which Term 1 class. Additive and safe to run again.

ALTER TABLE classes ADD COLUMN IF NOT EXISTS copied_from_class_id UUID REFERENCES classes(class_id) ON DELETE SET NULL;

CREATE INDEX IF NOT EXISTS idx_classes_copied_from ON classes (copied_from_class_id) WHERE copied_from_class_id IS NOT NULL;
