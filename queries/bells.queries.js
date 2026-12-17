// src/queries/bells.queries.js
//
// School bells (school_bells_migration.sql). Every statement is held to one
// school; a device is found by the hash of its token.

module.exports = {
  // ── Settings and the revision ──────────────────────────────────────────
  // rev tells a bell device its copy is old. The upsert also serialises a
  // school's bell writes: it locks the row until the transaction ends.
  bumpRev: `
    INSERT INTO school_bell_settings (school, rev, updated_by) VALUES ($1, 2, $2)
    ON CONFLICT (school) DO UPDATE
      SET rev = school_bell_settings.rev + 1, updated_by = $2, updated_at = NOW()
    RETURNING enabled, rev`,
  selectSettings: `SELECT enabled, rev FROM school_bell_settings WHERE school = $1`,
  setEnabled: `UPDATE school_bell_settings SET enabled = $2 WHERE school = $1`,
  selectSchool: `SELECT name, timezone FROM schools WHERE school_code = $1`,

  // ── Days the school is closed ──────────────────────────────────────────
  selectClosures: `
    SELECT title, to_char(start_date, 'YYYY-MM-DD') AS start,
           to_char(COALESCE(end_date, start_date), 'YYYY-MM-DD') AS "end"
      FROM school_calendar_events
     WHERE school = $1 AND is_school_closed
       AND start_date <= $3 AND COALESCE(end_date, start_date) >= $2
     ORDER BY start_date`,
  selectYears: `
    SELECT to_char(start_date, 'YYYY-MM-DD') AS start, to_char(end_date, 'YYYY-MM-DD') AS "end"
      FROM school_years WHERE school = $1`,
  selectActiveYear: `SELECT school_year_id FROM school_years WHERE school = $1 AND is_active`,

  // ── Bells ──────────────────────────────────────────────────────────────
  selectBells: `SELECT * FROM school_bells WHERE school = $1 ORDER BY time_min, label, bell_id`,
  selectBell: `SELECT * FROM school_bells WHERE school = $1 AND bell_id = $2`,
  countBells: `SELECT COUNT(*)::int AS n FROM school_bells WHERE school = $1`,
  // Another bell that is on, at the same minute, on one of the same weekdays.
  selectClash: `
    SELECT bell_id, label, days FROM school_bells
     WHERE school = $1 AND enabled AND time_min = $2 AND days && $3::smallint[]
       AND ($4::uuid IS NULL OR bell_id <> $4)
     LIMIT 1`,
  insertBell: `
    INSERT INTO school_bells (school, label, time_min, days, sound, ring_seconds, enabled, from_timetable, created_by, updated_by)
    VALUES ($1, $2, $3, $4::smallint[], $5, $6, $7, $8, $9, $9) RETURNING *`,
  updateBell: `
    UPDATE school_bells
       SET label = $3, time_min = $4, days = $5::smallint[], sound = $6, ring_seconds = $7, enabled = $8,
           updated_by = $9, updated_at = NOW()
     WHERE school = $1 AND bell_id = $2 RETURNING *`,
  deleteBell: `DELETE FROM school_bells WHERE school = $1 AND bell_id = $2 RETURNING bell_id`,

  // ── One-day changes ────────────────────────────────────────────────────
  selectDays: `
    SELECT to_char(day_date, 'YYYY-MM-DD') AS date, silent, bells, note
      FROM school_bell_days WHERE school = $1 AND day_date >= $2 ORDER BY day_date`,
  upsertDay: `
    INSERT INTO school_bell_days (school, day_date, silent, bells, note, updated_by)
    VALUES ($1, $2, $3, $4::jsonb, $5, $6)
    ON CONFLICT (school, day_date) DO UPDATE
      SET silent = $3, bells = $4::jsonb, note = $5, updated_by = $6, updated_at = NOW()
    RETURNING to_char(day_date, 'YYYY-MM-DD') AS date, silent, bells, note`,
  deleteDay: `DELETE FROM school_bell_days WHERE school = $1 AND day_date = $2 RETURNING day_date`,

  // ── Sounds ─────────────────────────────────────────────────────────────
  selectSounds: `SELECT * FROM school_bell_sounds WHERE school = $1 ORDER BY lower(name), sound_id`,
  selectSound: `SELECT * FROM school_bell_sounds WHERE school = $1 AND sound_id = $2`,
  insertSound: `
    INSERT INTO school_bell_sounds (sound_id, school, name, storage_path, mime, bytes, created_by, duration_ms, start_ms, end_ms)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
  updateSound: `
    UPDATE school_bell_sounds SET name = $3, start_ms = $4, end_ms = $5
     WHERE school = $1 AND sound_id = $2 RETURNING *`,
  deleteSound: `DELETE FROM school_bell_sounds WHERE school = $1 AND sound_id = $2 RETURNING *`,
  // Where a sound is used: a bell, or a one-day list from today on.
  selectSoundUses: `
    SELECT label, time_min FROM school_bells WHERE school = $1 AND sound = $2
    UNION ALL
    SELECT b->>'label', (b->>'timeMin')::int
      FROM school_bell_days d, jsonb_array_elements(d.bells) b
     WHERE d.school = $1 AND d.day_date >= $3 AND NOT d.silent AND b->>'sound' = $2`,

  // ── Devices ────────────────────────────────────────────────────────────
  selectDevices: `SELECT * FROM school_bell_devices WHERE school = $1 ORDER BY created_at, device_id`,
  selectDevice: `SELECT * FROM school_bell_devices WHERE school = $1 AND device_id = $2`,
  insertDevice: `
    INSERT INTO school_bell_devices (school, name, pair_code_hash, pair_expires_at, created_by)
    VALUES ($1, $2, $3, $4, $5) RETURNING *`,
  setPairCode: `
    UPDATE school_bell_devices SET pair_code_hash = $3, pair_expires_at = $4
     WHERE school = $1 AND device_id = $2 RETURNING *`,
  renameDevice: `UPDATE school_bell_devices SET name = $3 WHERE school = $1 AND device_id = $2 RETURNING *`,
  deleteDevice: `DELETE FROM school_bell_devices WHERE school = $1 AND device_id = $2 RETURNING device_id`,
  // One statement, so a code works once even if two devices type it together.
  pairDevice: `
    UPDATE school_bell_devices d
       SET token_hash = $2, pair_code_hash = NULL, pair_expires_at = NULL, paired_at = NOW(),
           platform = $3, app_version = $4, last_seen_at = NOW(), status = '{}'::jsonb,
           command = NULL, command_result = NULL, unhealthy_since = NULL, alert_open = FALSE
      FROM schools s
     WHERE s.school_code = d.school AND d.pair_code_hash = $1 AND d.pair_expires_at > NOW()
    RETURNING d.device_id, d.name, d.school, s.name AS school_name`,
  selectDeviceByToken: `
    SELECT d.*, s.name AS school_name, s.timezone,
           COALESCE(bs.rev, 1) AS rev
      FROM school_bell_devices d
      JOIN schools s ON s.school_code = d.school
      LEFT JOIN school_bell_settings bs ON bs.school = d.school
     WHERE d.token_hash = $1`,
  // A result counts only for the command the device was last given.
  touchDevice: `
    UPDATE school_bell_devices
       SET last_seen_at = NOW(), status = $2::jsonb, platform = COALESCE($3, platform), app_version = COALESCE($4, app_version),
           first_started_at = CASE WHEN $5::boolean THEN COALESCE(first_started_at, NOW()) ELSE first_started_at END,
           command_result = CASE
             WHEN $6::jsonb IS NOT NULL AND command->>'id' = $6::jsonb->>'id' AND command_result IS NULL THEN $6::jsonb
             ELSE command_result END
     WHERE device_id = $1`,
  setCommand: `
    UPDATE school_bell_devices SET command = $2::jsonb, command_result = NULL
     WHERE school = $1 AND token_hash IS NOT NULL AND ($3::uuid[] IS NULL OR device_id = ANY($3::uuid[]))
    RETURNING device_id`,

  // ── The health worker ──────────────────────────────────────────────────
  selectWatchedDevices: `
    SELECT d.*, s.timezone FROM school_bell_devices d
      JOIN schools s ON s.school_code = d.school
     WHERE d.token_hash IS NOT NULL AND d.first_started_at IS NOT NULL
     ORDER BY d.school`,
  clearUnhealthy: `
    UPDATE school_bell_devices SET unhealthy_since = NULL, alert_open = FALSE
     WHERE device_id = $1 AND (unhealthy_since IS NOT NULL OR alert_open)`,
  markUnhealthy: `
    UPDATE school_bell_devices SET unhealthy_since = COALESCE(unhealthy_since, $2)
     WHERE device_id = $1 RETURNING unhealthy_since`,
  openAlert: `UPDATE school_bell_devices SET alert_open = TRUE, last_alert_at = $2 WHERE device_id = $1`,
  selectDeviceForAlert: `
    SELECT d.*, s.timezone FROM school_bell_devices d
      JOIN schools s ON s.school_code = d.school
     WHERE d.device_id = $1`,
};
