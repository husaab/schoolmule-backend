// ── General attendance writes through to class attendance ──────────────────
// A general mark is copied into every class the student is in that day, over
// the teacher's mark. The teacher's mark is kept underneath (teacher_status)
// and comes back when the general mark is cleared. A teacher's own save in a
// class replaces the copy for that class, until General Attendance saves that
// student again. Reports read general_attendance only; class_attendance is the
// class roll's (and Muley's). database/migrations/class_attendance_general_sync_migration.sql.
//
// ── Reasons and notes ──────────────────────────────────────────────────────
// An Absent or Late mark may carry a reason (attendance_reasons) and a note.
// They belong to their mark: they are copied into classes with it, kept
// underneath with the teacher's, and brought back with it. The note is for
// staff: only this file's queries and the staff student profile read it.

/**
 * The classes `<student>` is in on `<day>`: the school's classes they are on
 * the roster of, not archived, whose term covers the day (a class with no
 * term: its school year). Joins `sc` (class_id) for a row aliased by the caller.
 */
const classesOnDay = ({ student, day, school }) => `
      JOIN class_students sc ON sc.student_id = ${student}
      JOIN classes c ON c.class_id = sc.class_id AND c.school = ${school} AND c.archived_at IS NULL
      LEFT JOIN terms t ON t.term_id = c.term_id
      LEFT JOIN school_years y ON y.school_year_id = c.school_year_id
     WHERE ${day} BETWEEN COALESCE(t.start_date, y.start_date) AND COALESCE(t.end_date, y.end_date)`;

/**
 * Upsert of general marks into class rows. The rows to write are
 * (class_id, student_id, attendance_date, status). A row that was the
 * teacher's own keeps that mark as teacher_status; a row already copied from
 * General Attendance keeps the teacher_status it had.
 */
const underneath = (kept, own) => `CASE WHEN class_attendance.from_general THEN class_attendance.${kept} ELSE class_attendance.${own} END`;
const copyIntoClasses = `
    ON CONFLICT (class_id, student_id, attendance_date) DO UPDATE
      SET teacher_status = ${underneath('teacher_status', 'status')},
          teacher_reason_id = ${underneath('teacher_reason_id', 'reason_id')},
          teacher_note = ${underneath('teacher_note', 'note')},
          status = EXCLUDED.status,
          reason_id = EXCLUDED.reason_id,
          note = EXCLUDED.note,
          from_general = TRUE`;

/**
 * The marks of a save as rows `e`, from five arrays in step with each other
 * and with the student ids. has_reason and has_note say whether the save
 * named them at all: an older app doesn't know about them.
 */
const savedMarks = ({ ids, statuses, reasons, hasReason, notes, hasNote }) =>
  `unnest(${ids}::uuid[], ${statuses}::attendance_status[], ${reasons}::uuid[], ${hasReason}::boolean[], ${notes}::text[], ${hasNote}::boolean[])
          AS e(student_id, status, reason_id, has_reason, note, has_note)`;

/**
 * The reason and note to store for `e`, given the row there now (`prev`):
 * none on a mark that isn't Absent or Late; what the save says when it says;
 * otherwise what is there, as long as the mark itself is the same.
 */
const reasonAndNote = `
             CASE WHEN e.status NOT IN ('ABSENT', 'LATE') THEN NULL
                  WHEN e.has_reason THEN e.reason_id
                  WHEN prev.status = e.status THEN prev.reason_id END,
             CASE WHEN e.status NOT IN ('ABSENT', 'LATE') THEN NULL
                  WHEN e.has_note THEN e.note
                  WHEN prev.status = e.status THEN prev.note END`;

/** Absences and lates of $1 = school from $2 to $3, narrowed by $4–$8 (null: not narrowed). */
const awayDays = `
      FROM general_attendance ga
      JOIN students s ON s.student_id = ga.student_id
      LEFT JOIN attendance_reasons r ON r.reason_id = ga.reason_id
     WHERE ga.school = $1::school AND ga.attendance_date BETWEEN $2::date AND $3::date
       AND ga.status IN ('ABSENT', 'LATE')
       AND ($4::attendance_status IS NULL OR ga.status = $4::attendance_status)
       AND ($5::uuid[] IS NULL OR ga.reason_id = ANY($5::uuid[]))
       AND ($6::text IS NULL OR CASE $6::text WHEN 'excused' THEN r.excused WHEN 'unexcused' THEN NOT r.excused ELSE ga.reason_id IS NULL END)
       AND ($7::text IS NULL OR s.grade::text = $7::text)
       AND ($8::text IS NULL OR strpos(lower(s.name), lower($8::text)) > 0)`;

const attendanceQueries = {
  // Save a day's general attendance in one statement: record the marks in
  // $1/$3 and remove the marks of the students in $5 (cleared on screen).
  // $4 = the caller's school (token). Students of another school are skipped,
  // and only that school's records can be removed. The controller keeps the
  // two lists apart, so no student is both removed and recorded.
  // $6-$9 = each mark's reason and note, and whether the save named them.
  //
  // In the same statement the marks reach the students' classes: a recorded
  // mark is copied into each class they are in that day; a removed one is
  // taken out of their classes again, bringing back the teacher's own mark
  // where there was one.
  saveGeneralAttendance: `
    WITH removed AS (
      DELETE FROM general_attendance
       WHERE attendance_date = $2::date
         AND school = $4::school
         AND student_id = ANY($5::uuid[])
      RETURNING student_id
    ),
    recorded AS (
      INSERT INTO general_attendance (student_id, attendance_date, status, school, reason_id, note)
      SELECT e.student_id, $2::date, e.status, $4::school,${reasonAndNote}
        FROM ${savedMarks({ ids: '$1', statuses: '$3', reasons: '$6', hasReason: '$7', notes: '$8', hasNote: '$9' })}
        JOIN students s ON s.student_id = e.student_id AND s.school = $4::school
        LEFT JOIN general_attendance prev ON prev.student_id = e.student_id AND prev.attendance_date = $2::date
      ON CONFLICT (student_id, attendance_date) DO UPDATE
        SET status = EXCLUDED.status, reason_id = EXCLUDED.reason_id, note = EXCLUDED.note
      RETURNING student_id, status, reason_id, note
    ),
    copied AS (
      INSERT INTO class_attendance (class_id, student_id, attendance_date, status, reason_id, note, from_general)
      SELECT sc.class_id, r.student_id, $2::date, r.status, r.reason_id, r.note, TRUE
        FROM recorded r
        ${classesOnDay({ student: 'r.student_id', day: '$2::date', school: '$4::school' })}
      ${copyIntoClasses}
    ),
    restored AS (
      UPDATE class_attendance ca
         SET status = ca.teacher_status, reason_id = ca.teacher_reason_id, note = ca.teacher_note,
             teacher_status = NULL, teacher_reason_id = NULL, teacher_note = NULL, from_general = FALSE
       WHERE ca.from_general AND ca.teacher_status IS NOT NULL
         AND ca.attendance_date = $2::date
         AND ca.student_id IN (SELECT student_id FROM removed)
    )
    DELETE FROM class_attendance ca
     WHERE ca.from_general AND ca.teacher_status IS NULL
       AND ca.attendance_date = $2::date
       AND ca.student_id IN (SELECT student_id FROM removed)
  `,

  // Copy a school's saved general marks from $2 to $3 (days included) into
  // its students' classes, as a save on General Attendance would have: for
  // days saved before general marks reached classes. A class row already
  // holding the same copied mark is left alone. Returns one row per class
  // row written, with what was there before (the outer SELECT reads
  // class_attendance as the statement found it): 'added' (nothing),
  // 'replaced' (a different teacher mark, now kept underneath), 'matched'
  // (the same teacher mark, now labelled as from General Attendance) or
  // 'recopied' (an earlier copy of a general mark that has changed since).
  copyGeneralIntoClasses: `
    WITH copied AS (
      INSERT INTO class_attendance (class_id, student_id, attendance_date, status, reason_id, note, from_general)
      SELECT sc.class_id, ga.student_id, ga.attendance_date, ga.status, ga.reason_id, ga.note, TRUE
        FROM general_attendance ga
        ${classesOnDay({ student: 'ga.student_id', day: 'ga.attendance_date', school: 'ga.school' })}
         AND ga.school = $1::school
         AND ga.attendance_date BETWEEN $2::date AND $3::date
         AND ga.status IS NOT NULL
      ${copyIntoClasses}
       WHERE NOT (class_attendance.from_general AND class_attendance.status = EXCLUDED.status)
      RETURNING class_id, student_id, attendance_date, status
    )
    SELECT CASE WHEN b.class_id IS NULL THEN 'added'
                WHEN b.from_general THEN 'recopied'
                WHEN b.status IS DISTINCT FROM c.status THEN 'replaced'
                ELSE 'matched' END AS outcome
      FROM copied c
      LEFT JOIN class_attendance b
        ON b.class_id = c.class_id AND b.student_id = c.student_id AND b.attendance_date = c.attendance_date
  `,

  // Save a day's attendance for one class in one statement: record the marks
  // in $2/$4 and remove the marks of the students in $5 (cleared on screen).
  // Only students on the class roster are recorded. A mark saved here is the
  // teacher's own: it replaces a mark copied from General Attendance.
  // $6-$9 = each mark's reason and note, and whether the save named them.
  saveClassAttendance: `
    WITH removed AS (
      DELETE FROM class_attendance
       WHERE class_id = $1::uuid
         AND attendance_date = $3::date
         AND student_id = ANY($5::uuid[])
    )
    INSERT INTO class_attendance (class_id, student_id, attendance_date, status, reason_id, note)
    SELECT $1::uuid, e.student_id, $3::date, e.status,${reasonAndNote}
      FROM ${savedMarks({ ids: '$2', statuses: '$4', reasons: '$6', hasReason: '$7', notes: '$8', hasNote: '$9' })}
      JOIN class_students cs ON cs.class_id = $1::uuid AND cs.student_id = e.student_id
      LEFT JOIN class_attendance prev
        ON prev.class_id = $1::uuid AND prev.student_id = e.student_id AND prev.attendance_date = $3::date
    ON CONFLICT (class_id, student_id, attendance_date) DO UPDATE
    SET status = EXCLUDED.status, reason_id = EXCLUDED.reason_id, note = EXCLUDED.note,
        from_general = FALSE, teacher_status = NULL, teacher_reason_id = NULL, teacher_note = NULL
  `,

  selectClassAttendanceByDate: `
    SELECT student_id, status, from_general, reason_id, note
    FROM class_attendance
    WHERE class_id = $1
      AND attendance_date = $2::date
  `,

  // A class's marks over a range of days (from and to included).
  selectClassAttendanceRange: `
    SELECT student_id, to_char(attendance_date, 'YYYY-MM-DD') AS day, status, from_general, reason_id, note
    FROM class_attendance
    WHERE class_id = $1 AND attendance_date BETWEEN $2::date AND $3::date
    ORDER BY attendance_date
  `,

  // The school's daily marks over a range of days, with each student's name and grade.
  selectGeneralAttendanceRange: `
    SELECT ga.student_id, s.name, s.grade, to_char(ga.attendance_date, 'YYYY-MM-DD') AS day, ga.status, ga.reason_id, ga.note
    FROM general_attendance ga
    JOIN students s ON s.student_id = ga.student_id
    WHERE ga.school = $1 AND ga.attendance_date BETWEEN $2::date AND $3::date
    ORDER BY ga.attendance_date, s.name
  `,

  // Get class attendance for a given class and date
  selectGeneralAttendanceByDate: `
    SELECT student_id, status, reason_id, note
    FROM general_attendance
    WHERE attendance_date = $1
      AND school = $2
  `,

  // ── Absences and lates over a range (awayDays) ──
  // $9 = how many, $10 = how many to skip (both null: all of them, for the export).
  selectAwayDays: `
    SELECT ga.student_id, s.name, s.grade, to_char(ga.attendance_date, 'YYYY-MM-DD') AS day, ga.status,
           ga.reason_id, r.label AS reason, r.excused, ga.note
    ${awayDays}
    ORDER BY ga.attendance_date DESC, s.name, ga.student_id
    LIMIT $9::int OFFSET COALESCE($10::int, 0)
  `,
  countAwayDays: `
    SELECT COUNT(*)::int AS total,
           COUNT(*) FILTER (WHERE ga.status = 'ABSENT')::int AS absent,
           COUNT(*) FILTER (WHERE ga.status = 'LATE')::int AS late,
           COUNT(*) FILTER (WHERE r.excused)::int AS excused,
           COUNT(*) FILTER (WHERE NOT r.excused)::int AS unexcused,
           COUNT(*) FILTER (WHERE ga.reason_id IS NULL)::int AS no_reason
    ${awayDays}
  `,

  // ── A school's reasons ──
  selectReasons: `
    SELECT r.reason_id, r.label, r.excused, r.retired_at IS NOT NULL AS retired,
           (EXISTS (SELECT 1 FROM general_attendance g WHERE g.reason_id = r.reason_id)
            OR EXISTS (SELECT 1 FROM class_attendance c WHERE c.reason_id = r.reason_id)
            OR EXISTS (SELECT 1 FROM class_attendance c WHERE c.teacher_reason_id = r.reason_id)) AS in_use
      FROM attendance_reasons r
     WHERE r.school = $1::school
     ORDER BY r.sort_order, r.created_at, r.label
  `,
  countSchoolReasons: `SELECT COUNT(*)::int AS n FROM attendance_reasons WHERE school = $1::school AND reason_id = ANY($2::uuid[])`,
  insertReason: `
    INSERT INTO attendance_reasons (school, label, excused, sort_order)
    SELECT $1::school, $2, $3, COALESCE(MAX(sort_order) + 1, 0) FROM attendance_reasons WHERE school = $1::school
    RETURNING reason_id
  `,
  updateReason: `
    UPDATE attendance_reasons
       SET label = COALESCE($3::text, label),
           excused = COALESCE($4::boolean, excused),
           retired_at = CASE WHEN $5::boolean IS NULL THEN retired_at WHEN $5::boolean THEN COALESCE(retired_at, NOW()) END
     WHERE reason_id = $2 AND school = $1::school
    RETURNING reason_id
  `,
  orderReasons: `
    UPDATE attendance_reasons r SET sort_order = o.n
      FROM unnest($2::uuid[]) WITH ORDINALITY AS o(reason_id, n)
     WHERE r.reason_id = o.reason_id AND r.school = $1::school
  `,
  deleteReason: `DELETE FROM attendance_reasons WHERE reason_id = $2 AND school = $1::school`,
};

module.exports = attendanceQueries;
