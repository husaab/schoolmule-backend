const rolloverQueries = {
  selectSourceStudents: `
    SELECT student_id, name, grade::text AS grade, oen, homeroom_teacher_id,
           mother_name, mother_email, mother_number,
           father_name, father_email, father_number, emergency_contact,
           student_email, avatar, gender, custom_fields
    FROM students
    WHERE school = $1 AND school_year_id = $2 AND is_archived = false
    ORDER BY name
  `,

  // Each grade's homeroom teacher in the source year: the one most of that
  // grade's students had (ties go to the lowest id, so it's stable), never an
  // archived teacher. A rolled student takes their NEW grade's teacher from
  // this, because copying their own would keep last year's grade's teacher.
  // $1 school, $2 source school_year_id
  selectSourceHomeroomByGrade: `
    SELECT DISTINCT ON (s.grade) s.grade::text AS grade, s.homeroom_teacher_id
    FROM students s
    JOIN users u ON u.user_id = s.homeroom_teacher_id
    WHERE s.school = $1 AND s.school_year_id = $2 AND s.is_archived = false
      AND u.is_archived = false
    GROUP BY s.grade, s.homeroom_teacher_id
    ORDER BY s.grade, count(*) DESC, s.homeroom_teacher_id
  `,

  selectAlreadyRolled: `
    SELECT previous_student_id
    FROM students
    WHERE school_year_id = $1 AND previous_student_id IS NOT NULL
  `,

  insertRolledStudent: `
    INSERT INTO students (
      name, homeroom_teacher_id, grade, oen, school,
      mother_name, mother_email, mother_number,
      father_name, father_email, father_number, emergency_contact,
      school_year_id, previous_student_id, student_email, avatar, gender, custom_fields
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16::jsonb, $17, $18::jsonb)
    RETURNING student_id
  `,

  copyParentLinks: `
    INSERT INTO parent_students (student_id, parent_id, parent_name, parent_email, parent_number, relation, school, source)
    SELECT $1, ps.parent_id, ps.parent_name, ps.parent_email, ps.parent_number, ps.relation, ps.school, ps.source
    FROM parent_students ps
    WHERE ps.student_id = $2
  `,

  // Someone the office removed stays removed in the new year's row. $1 = new student_id, $2 = old student_id
  copyGuardianRemovals: `
    INSERT INTO guardian_removals (student_id, email, removed_by, removed_at)
    SELECT $1, gr.email, gr.removed_by, gr.removed_at
    FROM guardian_removals gr
    WHERE gr.student_id = $2
    ON CONFLICT DO NOTHING
  `,

  // The student's login follows them into the new year's row, beside the
  // parent links. $1 = new student_id, $2 = old student_id,
  // $3 = target school_year_id, $4 = linked_by
  copyStudentAccountLink: `
    INSERT INTO student_account_links (user_id, student_id, school_year_id, linked_by)
    SELECT sal.user_id, $1, $3, $4 FROM student_account_links sal WHERE sal.student_id = $2
    ON CONFLICT DO NOTHING
  `,

  selectSourceClasses: `
    SELECT class_id, grade, subject, teacher_name, teacher_id, term_name,
           banner_key, banner_path, icon_key, color,
           accept_late, email_new_posts, show_class_average,
           on_report_card, report_teacher_name, progress_comments_only, progress_goals,
           course_id, course_span
    FROM classes
    WHERE school = $1 AND school_year_id = $2
    ORDER BY grade, subject
  `,

  // The copy keeps the class's look and options (banner, icon, color, switches);
  // an archived class is not archived again in the new year.
  insertRolledClass: `
    INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name, school_year_id,
                         banner_key, banner_path, icon_key, color, accept_late, email_new_posts, show_class_average,
                         on_report_card, report_teacher_name, progress_comments_only, progress_goals, course_id, course_span)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21)
    RETURNING class_id
  `,

  copyClassTeachers: `
    INSERT INTO class_teachers (class_id, teacher_id)
    SELECT $1, ct.teacher_id FROM class_teachers ct WHERE ct.class_id = $2
    ON CONFLICT DO NOTHING
  `,

  // $1 school, $2 school_id, $3 name, $4 start, $5 end, $6 year's label, $7 school_year_id, $8 only for Grades 9 to 12
  insertTermForYear: `
    INSERT INTO terms (school, school_id, name, start_date, end_date, academic_year, is_active, school_year_id, high_school, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, FALSE, $7, $8, NOW())
    RETURNING term_id, name
  `,

  copyPlannerSettings: `
    INSERT INTO planner_settings (school, school_id, default_duration_minutes, snap_minutes, school_year_id)
    SELECT school, school_id, default_duration_minutes, snap_minutes, $2
    FROM planner_settings WHERE school = $1 AND school_year_id = $3
    ON CONFLICT (school, school_year_id) DO NOTHING
  `,

  copyPlannerTeachers: `
    INSERT INTO planner_teachers (school, school_id, user_id, staff_id, display_name, is_full_time,
                                  max_weekly_minutes, allowed_days, excluded_windows, notes, daily_spare_minutes, school_year_id)
    SELECT school, school_id, user_id, staff_id, display_name, is_full_time,
           max_weekly_minutes, allowed_days, excluded_windows, notes, daily_spare_minutes, $2
    FROM planner_teachers WHERE school = $1 AND school_year_id = $3
  `,

  copyPlannerRooms: `
    INSERT INTO planner_rooms (school, school_id, name, capacity_note, school_year_id)
    SELECT school, school_id, name, capacity_note, $2
    FROM planner_rooms WHERE school = $1 AND school_year_id = $3
  `,

  selectPlannerClassGroups: `
    SELECT class_group_id, school, school_id, name, grade, sort_order
    FROM planner_class_groups WHERE school = $1 AND school_year_id = $2
  `,

  insertPlannerClassGroup: `
    INSERT INTO planner_class_groups (school, school_id, name, grade, sort_order, school_year_id)
    VALUES ($1, $2, $3, $4, $5, $6)
    RETURNING class_group_id
  `,

  copyPlannerDayTemplates: `
    INSERT INTO planner_day_templates (school, school_id, day_of_week, fillable_ranges, school_year_id)
    SELECT school, school_id, day_of_week, fillable_ranges, $2
    FROM planner_day_templates WHERE school = $1 AND school_year_id = $3
  `,

  selectPlannerFixedBlocks: `
    SELECT school, school_id, label, day_of_week, start_min, end_min, class_group_ids
    FROM planner_fixed_blocks WHERE school = $1 AND school_year_id = $2
  `,

  insertPlannerFixedBlock: `
    INSERT INTO planner_fixed_blocks (school, school_id, label, day_of_week, start_min, end_min, class_group_ids, school_year_id)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
  `,

  copyCalendarEvents: `
    INSERT INTO school_calendar_events (school, school_id, title, category, start_date, end_date, is_school_closed, staff_day, notes, school_year_id)
    SELECT school, school_id, title, category,
           (start_date + INTERVAL '1 year')::date,
           (end_date + INTERVAL '1 year')::date,
           is_school_closed, staff_day, notes, $2
    FROM school_calendar_events WHERE school = $1 AND school_year_id = $3
  `,
};

module.exports = rolloverQueries;
