// queries/nextTerm.queries.js
//
// "Prepare next term": reading two terms of one school year side by side, and
// bringing the later one in line. Every write works on a whole list at once,
// so preparing a school of 130 classes is a handful of statements.

const { TEACHING_STAFF } = require('./teachingStaff');

// A student who is here now: not deleted (the `students` view) and not archived.
const CURRENT = (s) => `COALESCE(${s}.is_archived, FALSE) = FALSE`;

const nextTermQueries = {
  // One preparation at a time per school; released with the transaction.
  // $1 school
  lock: `SELECT pg_advisory_xact_lock(hashtext('next-term:' || $1::text))`,

  // Both terms' classes, archived ones included (they are matched, never
  // touched). Older classes carry the term's name and no id.
  // $1 school, $2 school_year_id, $3 from term_id, $4 from name, $5 to term_id, $6 to name
  selectClasses: `
    SELECT c.class_id, c.grade::text AS grade, COALESCE(c.subject, '') AS subject,
           c.teacher_id, c.teacher_name, c.copied_from_class_id,
           c.archived_at IS NOT NULL AS archived,
           (c.term_id = $3::uuid OR (c.term_id IS NULL AND c.term_name = $4)) AS in_from,
           (u.user_id IS NOT NULL) AS lead_teaches
      FROM classes c
      LEFT JOIN users u ON u.user_id = c.teacher_id AND u.is_archived = FALSE AND ${TEACHING_STAFF('u')}
     WHERE c.school = $1 AND c.school_year_id = $2::uuid
       -- A high school course starts over with other students, or runs on by itself.
       AND c.course_id IS NULL
       AND (c.term_id IN ($3::uuid, $5::uuid) OR (c.term_id IS NULL AND c.term_name IN ($4, $6)))
     ORDER BY c.created_at, c.class_id
  `,

  // $1 class_ids
  selectRosters: `
    SELECT cs.class_id, s.student_id, s.name
      FROM class_students cs
      JOIN students s ON s.student_id = cs.student_id
      JOIN classes c ON c.class_id = cs.class_id
     WHERE cs.class_id = ANY($1::uuid[]) AND ${CURRENT('s')}
       AND s.school = c.school AND s.school_year_id IS NOT DISTINCT FROM c.school_year_id
     ORDER BY s.name, s.student_id
  `,

  // $1 class_ids
  selectCoTeachers: `
    SELECT ct.class_id, ct.teacher_id, TRIM(CONCAT(u.first_name, ' ', u.last_name)) AS name
      FROM class_teachers ct
      JOIN users u ON u.user_id = ct.teacher_id
     WHERE ct.class_id = ANY($1::uuid[]) AND u.is_archived = FALSE AND ${TEACHING_STAFF('u')}
     ORDER BY ct.created_at, ct.teacher_id
  `,

  // $1 class_ids
  selectAssessmentCounts: `
    SELECT class_id, COUNT(*)::int AS n FROM assessments WHERE class_id = ANY($1::uuid[]) GROUP BY class_id
  `,

  // Students with marks or work in a class: a mark, a drafted one, work handed
  // in or a quiz begun. $1 class_ids
  selectMarked: `
    SELECT a.class_id, sa.student_id
      FROM assessments a
      JOIN student_assessments sa ON sa.assessment_id = a.assessment_id
     WHERE a.class_id = ANY($1::uuid[])
    UNION
    SELECT i.class_id, w.student_id
      FROM classwork_items i
      JOIN classwork_submissions w ON w.item_id = i.item_id
     WHERE i.class_id = ANY($1::uuid[])
       AND (w.draft_score IS NOT NULL OR w.draft_status IS NOT NULL OR w.feedback IS NOT NULL
            OR w.first_turned_in_at IS NOT NULL OR w.turned_in_at IS NOT NULL OR w.text_answer IS NOT NULL)
    UNION
    SELECT i.class_id, qa.student_id
      FROM classwork_items i
      JOIN quiz_attempts qa ON qa.item_id = i.item_id
     WHERE i.class_id = ANY($1::uuid[])
  `,

  // ── New classes ──
  // $1 source class_ids, $2 to term_id, $3 to term name
  insertClasses: `
    INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, term_id, term_name, school_year_id,
                         copied_from_class_id, banner_key, banner_path, icon_key, color, accept_late, email_new_posts,
                         show_class_average, on_report_card, report_teacher_name, progress_comments_only, progress_goals)
    SELECT s.school, s.grade, s.subject, s.teacher_name, s.teacher_id, $2::uuid, $3::text, s.school_year_id,
           s.class_id, s.banner_key, s.banner_path, s.icon_key, s.color, s.accept_late, s.email_new_posts,
           s.show_class_average, s.on_report_card, s.report_teacher_name, s.progress_comments_only, s.progress_goals
      FROM classes s
     WHERE s.class_id = ANY($1::uuid[])
    RETURNING class_id, copied_from_class_id
  `,

  // $1 new class_ids, $2 user_id
  copyCommentBanks: `
    INSERT INTO class_comment_banks (class_id, core_standards, work_habits, cutoffs, updated_by)
    SELECT n.class_id, b.core_standards, b.work_habits, b.cutoffs, $2::uuid
      FROM classes n
      JOIN class_comment_banks b ON b.class_id = n.copied_from_class_id
     WHERE n.class_id = ANY($1::uuid[])
    ON CONFLICT (class_id) DO NOTHING
  `,

  // $1 new class_ids
  copyRosters: `
    INSERT INTO class_students (class_id, student_id)
    SELECT n.class_id, cs.student_id
      FROM classes n
      JOIN class_students cs ON cs.class_id = n.copied_from_class_id
      JOIN students s ON s.student_id = cs.student_id
     WHERE n.class_id = ANY($1::uuid[]) AND ${CURRENT('s')}
       AND s.school = n.school AND s.school_year_id IS NOT DISTINCT FROM n.school_year_id
    ON CONFLICT DO NOTHING
  `,

  // Kindergarten reports list co-teachers in the order they were added.
  // $1 new class_ids
  copyCoTeachers: `
    INSERT INTO class_teachers (class_id, teacher_id, created_at)
    SELECT n.class_id, ct.teacher_id, ct.created_at
      FROM classes n
      JOIN class_teachers ct ON ct.class_id = n.copied_from_class_id
      JOIN users u ON u.user_id = ct.teacher_id
     WHERE n.class_id = ANY($1::uuid[]) AND u.is_archived = FALSE AND ${TEACHING_STAFF('u')}
    ON CONFLICT DO NOTHING
  `,

  // ── Classes that are already there ──
  // $1 class_ids, $2 student_ids, in step
  addStudents: `
    INSERT INTO class_students (class_id, student_id)
    SELECT * FROM unnest($1::uuid[], $2::uuid[])
    ON CONFLICT DO NOTHING
  `,

  // Left out of the whole class's statistics before, left out now.
  // $1 to class_ids, $2 from class_ids, $3 student_ids, in step (a null student: everyone in the class)
  copyStatsExclusions: `
    INSERT INTO class_stats_exclusions (class_id, student_id, assessment_id, note, created_by)
    SELECT p.to_id, e.student_id, NULL, e.note, e.created_by
      FROM unnest($1::uuid[], $2::uuid[], $3::uuid[]) AS p(to_id, from_id, student_id)
      JOIN class_stats_exclusions e ON e.class_id = p.from_id AND e.assessment_id IS NULL
                                   AND (p.student_id IS NULL OR e.student_id = p.student_id)
      JOIN class_students cs ON cs.class_id = p.to_id AND cs.student_id = e.student_id
    ON CONFLICT DO NOTHING
  `,

  // $1 class_ids, $2 student_ids, in step
  removeStudents: `
    DELETE FROM class_students cs
     USING unnest($1::uuid[], $2::uuid[]) AS p(class_id, student_id)
     WHERE cs.class_id = p.class_id AND cs.student_id = p.student_id
  `,

  // $1 class_ids, $2 teacher_ids, in step
  addCoTeachers: `
    INSERT INTO class_teachers (class_id, teacher_id)
    SELECT * FROM unnest($1::uuid[], $2::uuid[])
    ON CONFLICT DO NOTHING
  `,

  // $1 to class_ids, $2 from class_ids, in step
  setLeadTeachers: `
    UPDATE classes t
       SET teacher_id = s.teacher_id, teacher_name = s.teacher_name, last_modified_at = NOW()
      FROM unnest($1::uuid[], $2::uuid[]) AS p(to_id, from_id)
      JOIN classes s ON s.class_id = p.from_id
     WHERE t.class_id = p.to_id
  `,

  // A lead is never also a co-teacher of the same class. $1 class_ids
  dropLeadsFromCoTeachers: `
    DELETE FROM class_teachers ct
     USING classes c
     WHERE c.class_id = ct.class_id AND c.teacher_id = ct.teacher_id AND c.class_id = ANY($1::uuid[])
  `,

  // ── Assessments ──
  // $1 class_ids
  selectAssessments: `
    SELECT assessment_id, class_id, name, weight_percent, weight_points, parent_assessment_id, is_parent, sort_order, max_score
      FROM assessments
     WHERE class_id = ANY($1::uuid[])
     ORDER BY class_id, is_parent DESC, sort_order, created_at
  `,

  // Categories and what is in them in one statement: the parent link is
  // checked when it ends. Each non-category gets its Classwork row from the
  // insert trigger, like a column a teacher adds.
  // $1 ids, $2 class_ids, $3 names, $4 weight_percents, $5 weight_points, $6 parent ids, $7 is_parent, $8 sort_orders, $9 max_scores
  insertAssessments: `
    INSERT INTO assessments (assessment_id, class_id, name, weight_percent, weight_points, parent_assessment_id, is_parent, sort_order, max_score, date)
    SELECT x.*, NULL::date
      FROM unnest($1::uuid[], $2::uuid[], $3::text[], $4::numeric[], $5::numeric[], $6::uuid[], $7::boolean[], $8::int[], $9::numeric[]) AS x
  `,
};

module.exports = nextTermQueries;
