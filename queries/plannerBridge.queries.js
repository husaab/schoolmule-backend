// SQL for saving a timetable setup into the Schedule Planner
// (services/timetable/plannerBridge.js). Every write names its row by id
// and is scoped to the school and school year. New rows get created_at =
// clock_timestamp() plus their place in the save, in milliseconds, so the
// setup's own order reads back (the planner lists rows by when they were made).

// One save at a time per school year.
const lockSetup = `SELECT pg_advisory_xact_lock(hashtext($1))`;

const CREATED_AT = `clock_timestamp() + ($N::int * interval '1 millisecond')`;
const createdAt = (n) => CREATED_AT.replace('$N', `$${n}`);

const deleteByIds = (table, idColumn) => `
  DELETE FROM ${table}
  WHERE ${idColumn} = ANY($1::uuid[]) AND school = $2 AND school_year_id = $3
`;

const deletes = {
  rules: deleteByIds('planner_rules', 'rule_id'),
  courses: deleteByIds('planner_courses', 'course_id'),
  blocks: deleteByIds('planner_fixed_blocks', 'fixed_block_id'),
  days: deleteByIds('planner_day_templates', 'day_template_id'),
  groups: deleteByIds('planner_class_groups', 'class_group_id'),
  teachers: deleteByIds('planner_teachers', 'planner_teacher_id'),
  rooms: deleteByIds('planner_rooms', 'room_id'),
};

// The lists' names are unique in a year. A name steps aside ("~<id>") before
// the save gives names out, so a kept row can take the name of one that is
// renamed or that goes.
const renames = {
  teachers: `UPDATE planner_teachers SET display_name = $2 WHERE planner_teacher_id = $1 AND school = $3 AND school_year_id = $4`,
  rooms: `UPDATE planner_rooms SET name = $2 WHERE room_id = $1 AND school = $3 AND school_year_id = $4`,
  groups: `UPDATE planner_class_groups SET name = $2 WHERE class_group_id = $1 AND school = $3 AND school_year_id = $4`,
};
const asides = {
  teachers: `UPDATE planner_teachers SET display_name = '~' || planner_teacher_id::text
             WHERE planner_teacher_id = ANY($1::uuid[]) AND school = $2 AND school_year_id = $3`,
  rooms: `UPDATE planner_rooms SET name = '~' || room_id::text
          WHERE room_id = ANY($1::uuid[]) AND school = $2 AND school_year_id = $3`,
  groups: `UPDATE planner_class_groups SET name = '~' || class_group_id::text
           WHERE class_group_id = ANY($1::uuid[]) AND school = $2 AND school_year_id = $3`,
};

const insertGroup = `
  INSERT INTO planner_class_groups (class_group_id, school, school_id, school_year_id, name, grade, sort_order, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, ${createdAt(8)})
`;
const updateGroup = `
  UPDATE planner_class_groups SET name = $2, sort_order = $3, updated_at = NOW()
  WHERE class_group_id = $1 AND school = $4 AND school_year_id = $5
`;

const insertTeacher = `
  INSERT INTO planner_teachers
    (planner_teacher_id, school, school_id, school_year_id, user_id, staff_id, display_name, is_full_time,
     max_weekly_minutes, daily_spare_minutes, max_days_per_week, allowed_days, excluded_windows, notes,
     max_spares_per_day, avoid_adjacent_spares, role, max_lessons_per_day, max_lessons_per_week, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12::jsonb, $13::jsonb, $14, $15, $16, $17, $18, $19, ${createdAt(20)})
`;
const updateTeacher = `
  UPDATE planner_teachers
  SET display_name = $2, role = $3, max_lessons_per_day = $4, max_lessons_per_week = $5,
      max_days_per_week = $6, allowed_days = $7::jsonb, excluded_windows = $8::jsonb,
      max_spares_per_day = $9, updated_at = NOW()
  WHERE planner_teacher_id = $1 AND school = $10 AND school_year_id = $11
`;

const insertRoom = `
  INSERT INTO planner_rooms (room_id, school, school_id, school_year_id, name, capacity_note, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, ${createdAt(7)})
`;
const updateRoom = `
  UPDATE planner_rooms SET name = $2, updated_at = NOW()
  WHERE room_id = $1 AND school = $3 AND school_year_id = $4
`;

const insertCourse = `
  INSERT INTO planner_courses
    (course_id, school, school_id, school_year_id, class_group_id, name, sessions_per_week, duration_minutes,
     max_per_day, assigned_teacher_id, candidate_teacher_ids, required_room_id, max_repeat_days,
     class_group_ids, parallel_group, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13, $14::uuid[], $15, ${createdAt(16)})
`;
const updateCourse = `
  UPDATE planner_courses
  SET class_group_id = $2, name = $3, sessions_per_week = $4, duration_minutes = $5, max_per_day = $6,
      assigned_teacher_id = $7, candidate_teacher_ids = $8::jsonb, required_room_id = $9,
      max_repeat_days = $10, class_group_ids = $11::uuid[], parallel_group = $12, updated_at = NOW()
  WHERE course_id = $1 AND school = $13 AND school_year_id = $14
`;

const insertDay = `
  INSERT INTO planner_day_templates (day_template_id, school, school_id, school_year_id, day_of_week, fillable_ranges, label)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
`;
const updateDay = `
  UPDATE planner_day_templates SET fillable_ranges = $2::jsonb, label = $3, updated_at = NOW()
  WHERE day_template_id = $1 AND school = $4 AND school_year_id = $5
`;

const insertBlock = `
  INSERT INTO planner_fixed_blocks
    (fixed_block_id, school, school_id, school_year_id, class_group_ids, label, day_of_week, start_min, end_min, break_key, created_at)
  VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9, $10, ${createdAt(11)})
`;
const updateBlock = `
  UPDATE planner_fixed_blocks
  SET class_group_ids = $2::jsonb, label = $3, day_of_week = $4, start_min = $5, end_min = $6,
      break_key = $7, updated_at = NOW()
  WHERE fixed_block_id = $1 AND school = $8 AND school_year_id = $9
`;

const insertRule = `
  INSERT INTO planner_rules
    (rule_id, school, school_id, school_year_id, kind, strength, weight, target, params, source, text, created_at)
  VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, ${createdAt(12)})
`;
const updateRule = `
  UPDATE planner_rules
  SET kind = $2, strength = $3, weight = $4, target = $5::jsonb, params = $6::jsonb, source = $7::jsonb,
      text = $8, updated_at = NOW()
  WHERE rule_id = $1 AND school = $9 AND school_year_id = $10
`;

// The account names behind linked teachers, to keep a renamed teacher's link.
const selectAccountNames = `
  SELECT user_id, first_name, last_name FROM users WHERE user_id = ANY($1::uuid[])
`;

const selectSchoolId = `SELECT school_id FROM schools WHERE school_code = $1`;

// ─── Backups and imports ────────────────────────────────────────────────

const insertBackup = `
  INSERT INTO planner_setup_backups (school, school_year_id, setup, reason, created_by)
  VALUES ($1, $2, $3::jsonb, $4, (SELECT user_id FROM users WHERE user_id = $5::uuid))
  RETURNING id
`;

const selectWorkspace = `SELECT id, setup FROM timetable_workspaces WHERE id = $1`;

// A workspace's builds and the setups they were made from, newest first.
const selectRuns = `
  SELECT id, setup_snapshot FROM timetable_runs
  WHERE workspace_id = $1
  ORDER BY created_at DESC, id
`;

const selectWorkspaceTimetables = `
  SELECT id, run_id, option_index, title, sessions FROM timetable_schedules
  WHERE workspace_id = $1
  ORDER BY created_at, option_index
`;

// The names a year's schedules already have, so an import's drafts don't repeat one.
const selectScheduleNames = `
  SELECT name FROM planner_schedules WHERE school = $1 AND school_year_id = $2
`;

const selectSchoolYearOf = `
  SELECT y.school_year_id, y.label
  FROM school_years y JOIN schools s ON s.school_id = y.school_id
  WHERE y.school_year_id = $1 AND s.school_code::text = $2
`;

// Observe: a school's years, newest first.
const selectSchoolYears = `
  SELECT y.school_year_id, y.label, y.is_active
  FROM school_years y JOIN schools s ON s.school_id = y.school_id
  WHERE s.school_code::text = $1
  ORDER BY y.start_date DESC, y.label DESC
`;

module.exports = {
  lockSetup,
  deletes,
  renames,
  asides,
  insertGroup,
  updateGroup,
  insertTeacher,
  updateTeacher,
  insertRoom,
  updateRoom,
  insertCourse,
  updateCourse,
  insertDay,
  updateDay,
  insertBlock,
  updateBlock,
  insertRule,
  updateRule,
  selectAccountNames,
  selectSchoolId,
  insertBackup,
  selectWorkspace,
  selectRuns,
  selectWorkspaceTimetables,
  selectScheduleNames,
  selectSchoolYearOf,
  selectSchoolYears,
};
