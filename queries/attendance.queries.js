// ── General attendance writes through to class attendance ──────────────────
// A general mark is copied into every class the student is in that day, over
// the teacher's mark. The teacher's mark is kept underneath (teacher_status)
// and comes back when the general mark is cleared. A teacher's own save in a
// class replaces the copy for that class, until General Attendance saves that
// student again. Reports read general_attendance only; class_attendance is the
// class roll's (and Muley's). database/migrations/class_attendance_general_sync_migration.sql.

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
const copyIntoClasses = `
    ON CONFLICT (class_id, student_id, attendance_date) DO UPDATE
      SET teacher_status = CASE WHEN class_attendance.from_general THEN class_attendance.teacher_status
                                ELSE class_attendance.status END,
          status = EXCLUDED.status,
          from_general = TRUE`;

const attendanceQueries = {
  // Save a day's general attendance in one statement: record the marks in
  // $1/$3 and remove the marks of the students in $5 (cleared on screen).
  // $4 = the caller's school (token). Students of another school are skipped,
  // and only that school's records can be removed. The controller keeps the
  // two lists apart, so no student is both removed and recorded.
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
      INSERT INTO general_attendance (student_id, attendance_date, status, school)
      SELECT e.student_id, $2::date, e.status, $4::school
        FROM unnest($1::uuid[], $3::attendance_status[]) AS e(student_id, status)
        JOIN students s ON s.student_id = e.student_id AND s.school = $4::school
      ON CONFLICT (student_id, attendance_date) DO UPDATE
        SET status = EXCLUDED.status
      RETURNING student_id, status
    ),
    copied AS (
      INSERT INTO class_attendance (class_id, student_id, attendance_date, status, from_general)
      SELECT sc.class_id, r.student_id, $2::date, r.status, TRUE
        FROM recorded r
        ${classesOnDay({ student: 'r.student_id', day: '$2::date', school: '$4::school' })}
      ${copyIntoClasses}
    ),
    restored AS (
      UPDATE class_attendance ca
         SET status = ca.teacher_status, teacher_status = NULL, from_general = FALSE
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
      INSERT INTO class_attendance (class_id, student_id, attendance_date, status, from_general)
      SELECT sc.class_id, ga.student_id, ga.attendance_date, ga.status, TRUE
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
  saveClassAttendance: `
    WITH removed AS (
      DELETE FROM class_attendance
       WHERE class_id = $1::uuid
         AND attendance_date = $3::date
         AND student_id = ANY($5::uuid[])
    )
    INSERT INTO class_attendance (class_id, student_id, attendance_date, status)
    SELECT $1::uuid, e.student_id, $3::date, e.status
      FROM unnest($2::uuid[], $4::attendance_status[]) AS e(student_id, status)
      JOIN class_students cs ON cs.class_id = $1::uuid AND cs.student_id = e.student_id
    ON CONFLICT (class_id, student_id, attendance_date) DO UPDATE
    SET status = EXCLUDED.status, from_general = FALSE, teacher_status = NULL
  `,

  selectClassAttendanceByDate: `
    SELECT student_id, status, from_general
    FROM class_attendance
    WHERE class_id = $1
      AND attendance_date = $2::date
  `,

  // A class's marks over a range of days (from and to included).
  selectClassAttendanceRange: `
    SELECT student_id, to_char(attendance_date, 'YYYY-MM-DD') AS day, status, from_general
    FROM class_attendance
    WHERE class_id = $1 AND attendance_date BETWEEN $2::date AND $3::date
    ORDER BY attendance_date
  `,

  // The school's daily marks over a range of days, with each student's name and grade.
  selectGeneralAttendanceRange: `
    SELECT ga.student_id, s.name, s.grade, to_char(ga.attendance_date, 'YYYY-MM-DD') AS day, ga.status
    FROM general_attendance ga
    JOIN students s ON s.student_id = ga.student_id
    WHERE ga.school = $1 AND ga.attendance_date BETWEEN $2::date AND $3::date
    ORDER BY ga.attendance_date, s.name
  `,

  // Get class attendance for a given class and date
  selectGeneralAttendanceByDate: `
    SELECT student_id, status
    FROM general_attendance
    WHERE attendance_date = $1
      AND school = $2
  `,
};

module.exports = attendanceQueries;
