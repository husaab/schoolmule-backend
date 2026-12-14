// queries/staffCheckIn.queries.js — staff check-in (staff_check_in_migration.sql).
// Every query takes the school from the signed-in person, never the request body.

const STAFF = `u.role IN ('TEACHER', 'ADMIN')`;

module.exports = {
  // ─── Networks ──────────────────────────────────────────────────────────
  selectNetworks: `
    SELECT network_id, label, network_key, family, created_at
    FROM staff_check_in_networks
    WHERE school = $1
    ORDER BY created_at`,

  insertNetwork: `
    INSERT INTO staff_check_in_networks (school, label, network_key, family, created_by)
    VALUES ($1, $2, $3, $4, $5)
    ON CONFLICT (school, network_key) DO NOTHING
    RETURNING network_id`,

  updateNetworkLabel: `
    UPDATE staff_check_in_networks SET label = $3, updated_at = NOW()
    WHERE network_id = $1 AND school = $2
    RETURNING network_id`,

  deleteNetwork: `
    DELETE FROM staff_check_in_networks WHERE network_id = $1 AND school = $2 RETURNING network_id`,

  // Schools with the check on, for the reminder worker.
  selectSchoolsWithNetworks: `SELECT DISTINCT school::text AS school FROM staff_check_in_networks`,

  // ─── Settings ──────────────────────────────────────────────────────────
  selectSettings: `SELECT * FROM staff_check_in_settings WHERE school = $1`,

  upsertSettings: `
    INSERT INTO staff_check_in_settings
      (school, expected_rule, expected_time, grace_minutes, morning_reminder, leaving_reminder_time, updated_by)
    VALUES ($1, $2, $3::time, $4, $5, $6::time, $7)
    ON CONFLICT (school) DO UPDATE SET
      expected_rule = EXCLUDED.expected_rule,
      expected_time = EXCLUDED.expected_time,
      grace_minutes = EXCLUDED.grace_minutes,
      morning_reminder = EXCLUDED.morning_reminder,
      leaving_reminder_time = EXCLUDED.leaving_reminder_time,
      updated_by = EXCLUDED.updated_by,
      updated_at = NOW()`,

  // ─── Per-person expected times ─────────────────────────────────────────
  selectOverrides: `
    SELECT e.user_id, e.rule, e.expected_time
    FROM staff_expected_times e
    JOIN users u ON u.user_id = e.user_id
    WHERE e.school = $1 AND u.school = $1`,

  upsertOverride: `
    INSERT INTO staff_expected_times (user_id, school, rule, expected_time, updated_by)
    VALUES ($1, $2, $3, $4::time, $5)
    ON CONFLICT (user_id) DO UPDATE SET
      school = EXCLUDED.school, rule = EXCLUDED.rule, expected_time = EXCLUDED.expected_time,
      updated_by = EXCLUDED.updated_by, updated_at = NOW()`,

  deleteOverride: `DELETE FROM staff_expected_times WHERE user_id = $1 AND school = $2`,

  // ─── Days the Wi-Fi isn't needed ───────────────────────────────────────
  // Every range still to come or ending on or after $2, soonest first.
  selectWifiFreeDays: `
    SELECT free_day_id, to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date,
           reason, created_at
    FROM staff_check_in_wifi_free_days
    WHERE school = $1 AND end_date >= $2::date
    ORDER BY start_date, created_at`,

  // The ranges touching [$2, $3].
  selectWifiFreeBetween: `
    SELECT to_char(start_date, 'YYYY-MM-DD') AS start_date, to_char(end_date, 'YYYY-MM-DD') AS end_date, reason
    FROM staff_check_in_wifi_free_days
    WHERE school = $1 AND start_date <= $3::date AND end_date >= $2::date
    ORDER BY start_date`,

  insertWifiFreeDay: `
    INSERT INTO staff_check_in_wifi_free_days (school, start_date, end_date, reason, created_by)
    VALUES ($1, $2::date, $3::date, $4, $5)
    RETURNING free_day_id`,

  updateWifiFreeDay: `
    UPDATE staff_check_in_wifi_free_days
    SET start_date = $3::date, end_date = $4::date, reason = $5, updated_at = NOW()
    WHERE free_day_id = $1 AND school = $2
    RETURNING free_day_id`,

  deleteWifiFreeDay: `
    DELETE FROM staff_check_in_wifi_free_days WHERE free_day_id = $1 AND school = $2 RETURNING free_day_id`,

  // ─── People ────────────────────────────────────────────────────────────
  // Staff at the school ($2 = one person or NULL). Archived people come back
  // only with $3 = true (the export, for days they did work).
  selectStaff: `
    SELECT u.user_id, u.first_name, u.last_name, u.role::text AS role, u.is_archived
    FROM users u
    WHERE u.school = $1 AND ${STAFF}
      AND ($2::uuid IS NULL OR u.user_id = $2)
      AND (u.is_archived = FALSE OR $3::boolean)
    ORDER BY u.last_name, u.first_name`,

  selectStaffMember: `
    SELECT u.user_id FROM users u
    WHERE u.user_id = $1 AND u.school = $2 AND ${STAFF} AND u.is_archived = FALSE`,

  // Each teacher's earliest class per weekday, in the published timetable of
  // the school years overlapping [$2, $3].
  selectFirstClasses: `
    SELECT pss.teacher_user_id AS user_id, pss.day_of_week::int AS day_of_week, MIN(pss.start_min)::int AS first_min
    FROM planner_schedule_sessions pss
    JOIN planner_schedules ps ON ps.schedule_id = pss.schedule_id
    WHERE ps.school = $1 AND ps.status = 'published' AND pss.teacher_user_id IS NOT NULL
      AND (pss.school_year_id IS NULL OR pss.school_year_id IN (
        SELECT school_year_id FROM school_years WHERE school = $1 AND start_date <= $3::date AND end_date >= $2::date
      ))
    GROUP BY 1, 2`,

  // ─── Events ────────────────────────────────────────────────────────────
  // [$2, $3] inclusive; $4 = one person or NULL.
  selectEvents: `
    SELECT e.event_id, e.user_id, to_char(e.work_date, 'YYYY-MM-DD') AS work_date, e.occurred_at, e.action,
           e.outcome, e.network, e.network_key, e.source, e.corrects_event_id, e.voids, e.note,
           NULLIF(btrim(concat_ws(' ', r.first_name, r.last_name)), '') AS recorded_by_name
    FROM staff_check_in_events e
    LEFT JOIN users r ON r.user_id = e.recorded_by
    WHERE e.school = $1 AND e.work_date BETWEEN $2::date AND $3::date
      AND ($4::uuid IS NULL OR e.user_id = $4)
    ORDER BY e.work_date, e.user_id, e.occurred_at`,

  insertEvent: `
    INSERT INTO staff_check_in_events
      (school, user_id, work_date, occurred_at, action, outcome, network, network_key, source,
       corrects_event_id, voids, recorded_by, note)
    VALUES ($1, $2, $3::date, COALESCE($4::timestamptz, NOW()), $5, $6, $7, $8, $9, $10, $11, $12, $13)
    RETURNING event_id`,

  // The tap an office fix points at; only a counted tap of this school can be fixed.
  selectEvent: `
    SELECT event_id, user_id, to_char(work_date, 'YYYY-MM-DD') AS work_date, action, outcome, voids
    FROM staff_check_in_events
    WHERE event_id = $1 AND school = $2`,

  // ─── Seen at school ────────────────────────────────────────────────────
  // One row a person a day; a ping only moves last_seen forward.
  upsertSeen: `
    INSERT INTO staff_seen_days (user_id, work_date, school, first_seen, last_seen)
    VALUES ($1, $2::date, $3, $4, $4)
    ON CONFLICT (user_id, work_date) DO UPDATE
      SET last_seen = GREATEST(staff_seen_days.last_seen, EXCLUDED.last_seen),
          first_seen = LEAST(staff_seen_days.first_seen, EXCLUDED.first_seen)`,

  selectSeen: `
    SELECT user_id, to_char(work_date, 'YYYY-MM-DD') AS work_date, first_seen, last_seen
    FROM staff_seen_days
    WHERE school = $1 AND work_date BETWEEN $2::date AND $3::date
      AND ($4::uuid IS NULL OR user_id = $4)`,

  // ─── The pay record (teacher_attendance) ───────────────────────────────
  insideSchoolYear: `
    SELECT 1 FROM school_years WHERE school = $1 AND $2::date BETWEEN start_date AND end_date LIMIT 1`,

  // Status only: an office note and hours stay as they are. An absence's own
  // note ($5) is kept when it has one.
  syncPayStatus: `
    INSERT INTO teacher_attendance (teacher_id, attendance_date, status, school, notes)
    SELECT $1, $2::date, $3, $4, $5
    WHERE EXISTS (
      SELECT 1 FROM school_years sy WHERE sy.school = $4 AND $2::date BETWEEN sy.start_date AND sy.end_date
    )
    ON CONFLICT (teacher_id, attendance_date) DO UPDATE
      SET status = EXCLUDED.status, notes = COALESCE(EXCLUDED.notes, teacher_attendance.notes), updated_at = NOW()
      WHERE teacher_attendance.status IS DISTINCT FROM EXCLUDED.status
         OR (EXCLUDED.notes IS NOT NULL AND teacher_attendance.notes IS DISTINCT FROM EXCLUDED.notes)
    RETURNING teacher_id`,

  selectPayRecords: `
    SELECT teacher_id AS user_id, to_char(attendance_date, 'YYYY-MM-DD') AS work_date, status, notes
    FROM teacher_attendance
    WHERE school = $1 AND attendance_date BETWEEN $2::date AND $3::date
      AND ($4::uuid IS NULL OR teacher_id = $4)`,

  // ─── Reminders ─────────────────────────────────────────────────────────
  selectSentReminders: `
    SELECT r.user_id, r.kind FROM staff_check_in_reminders r
    JOIN users u ON u.user_id = r.user_id
    WHERE u.school = $1 AND r.work_date = $2::date`,

  // Returns the row only when this call wrote it: the one sender.
  insertReminder: `
    INSERT INTO staff_check_in_reminders (user_id, work_date, kind) VALUES ($1, $2::date, $3)
    ON CONFLICT DO NOTHING
    RETURNING user_id`,
};
