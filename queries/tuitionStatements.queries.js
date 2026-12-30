// queries/tuitionStatements.queries.js
//
// Finance → Tuition → Statements (database/migrations/tuition_statements_migration.sql).
// A send is a run with one item per family; each email is an email_outbox
// row (subject_type 'tuition_statement_item', subject_id = the item), one
// per address. Every statement takes the school as a parameter.

const SUBJECT_TYPE = 'tuition_statement_item';

const RUN_COLUMNS = `r.run_id, r.school::text AS school, r.school_year_id, r.from_month, r.to_month, r.period_label, r.options,
  r.subject_template, r.body_template, r.contact_email, r.footer_note, r.as_of, r.family_count, r.owing_count,
  r.paid_count, r.total_owing, r.created_by, r.created_at, r.cancelled_at, r.deleted_at,
  NULLIF(TRIM(CONCAT(u.first_name, ' ', u.last_name)), '') AS created_by_name`;

const tuitionStatementQueries = {
  SUBJECT_TYPE,

  // ─── Settings ─────────────────────────────────────────────────────────

  selectSettings: `
    SELECT school::text AS school, contact_email, subject_template, body_template, footer_note, last_period, updated_by, updated_at
    FROM tuition_statement_settings
    WHERE school = $1`,

  // $1 school, $2 contact email, $3 subject, $4 body, $5 note, $6 user (NULL = the default)
  upsertSettings: `
    INSERT INTO tuition_statement_settings (school, contact_email, subject_template, body_template, footer_note, updated_by, updated_at)
    VALUES ($1, $2, $3, $4, $5, $6, NOW())
    ON CONFLICT (school) DO UPDATE
      SET contact_email = EXCLUDED.contact_email, subject_template = EXCLUDED.subject_template,
          body_template = EXCLUDED.body_template, footer_note = EXCLUDED.footer_note,
          updated_by = EXCLUDED.updated_by, updated_at = NOW()
    RETURNING school::text AS school, contact_email, subject_template, body_template, footer_note, last_period, updated_by, updated_at`,

  // Every default back; the last period stays. $1 school, $2 user
  resetSettings: `
    UPDATE tuition_statement_settings
    SET contact_email = NULL, subject_template = NULL, body_template = NULL, footer_note = NULL, updated_by = $2, updated_at = NOW()
    WHERE school = $1
    RETURNING school::text AS school, contact_email, subject_template, body_template, footer_note, last_period, updated_by, updated_at`,

  // $1 school, $2 { schoolYearId, from, to, includeEarlier }
  saveLastPeriod: `
    INSERT INTO tuition_statement_settings (school, last_period)
    VALUES ($1, $2::jsonb)
    ON CONFLICT (school) DO UPDATE SET last_period = EXCLUDED.last_period`,

  // ─── What the page needs to pick a period ─────────────────────────────

  selectTerms: `
    SELECT term_id, name, start_date, end_date
    FROM terms
    WHERE school = $1 AND school_year_id = $2
    ORDER BY start_date, name`,

  // Who already got a statement for this exact period, and when (a removed
  // send still counts: the family has the email). $1 school, $2 year, $3 from, $4 to
  selectSentForPeriod: `
    SELECT i.family_id, MAX(o.finished_at) AS sent_at
    FROM tuition_statement_items i
    JOIN tuition_statement_runs r ON r.run_id = i.run_id
    JOIN email_outbox o ON o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id AND o.status = 'sent'
    WHERE r.school = $1 AND r.school_year_id = $2 AND r.from_month = $3 AND r.to_month = $4
    GROUP BY i.family_id`,

  // ─── Queueing a send ──────────────────────────────────────────────────

  lockSends: `SELECT pg_advisory_xact_lock(hashtext($1))`,

  // Addresses with a statement for this period still waiting to go. $1 school, $2 year, $3 from, $4 to, $5 family ids
  selectPendingForFamilies: `
    SELECT i.family_id, o.recipient_email
    FROM tuition_statement_items i
    JOIN tuition_statement_runs r ON r.run_id = i.run_id
    JOIN email_outbox o ON o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id AND o.status = 'pending'
    WHERE r.school = $1 AND r.school_year_id = $2 AND r.from_month = $3 AND r.to_month = $4
      AND i.family_id = ANY($5::uuid[])`,

  // $1 school, $2 year, $3 from, $4 to, $5 label, $6 options, $7 subject, $8 body, $9 contact email,
  // $10 note, $11 as of, $12 families, $13 owing count, $14 paid count, $15 total owing, $16 user
  insertRun: `
    INSERT INTO tuition_statement_runs
      (school, school_year_id, from_month, to_month, period_label, options, subject_template, body_template,
       contact_email, footer_note, as_of, family_count, owing_count, paid_count, total_owing, created_by)
    VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16)
    RETURNING run_id, created_at`,

  // $1 run, $2 school, $3 jsonb array of { family_id, family_name, status, owing, recipients, snapshot, hash }
  insertItems: `
    INSERT INTO tuition_statement_items (run_id, school, family_id, family_name, status, owing, recipients, snapshot, hash)
    SELECT $1, $2::school, r.family_id, r.family_name, r.status, r.owing, r.recipients, r.snapshot, r.hash
    FROM jsonb_to_recordset($3::jsonb) AS r(family_id UUID, family_name TEXT, status TEXT, owing NUMERIC, recipients JSONB, snapshot JSONB, hash TEXT)
    RETURNING item_id, family_id`,

  // ─── Reading sends ────────────────────────────────────────────────────

  // A send of this school that hasn't been removed. $1 run, $2 school
  selectRunInSchool: `
    SELECT ${RUN_COLUMNS}
    FROM tuition_statement_runs r
    LEFT JOIN users u ON u.user_id = r.created_by
    WHERE r.run_id = $1 AND r.school = $2 AND r.deleted_at IS NULL`,

  // The school's sends in a year, newest first. $1 school, $2 year, $3 limit
  selectRecentRuns: `
    SELECT ${RUN_COLUMNS}
    FROM tuition_statement_runs r
    LEFT JOIN users u ON u.user_id = r.created_by
    WHERE r.school = $1 AND r.school_year_id = $2 AND r.deleted_at IS NULL
    ORDER BY r.created_at DESC
    LIMIT $3`,

  // One item and its send, for the outbox handler. $1 item
  selectItemWithRun: `
    SELECT i.item_id, i.run_id, i.family_id, i.family_name, i.status, i.owing, i.recipients, i.snapshot,
           r.school::text AS school, r.subject_template, r.body_template, r.contact_email, r.footer_note,
           r.cancelled_at, r.deleted_at
    FROM tuition_statement_items i
    JOIN tuition_statement_runs r ON r.run_id = i.run_id
    WHERE i.item_id = $1`,

  // $1 run, $2 item, $3 school
  selectItem: `
    SELECT i.item_id, i.run_id, i.family_id, i.family_name, i.status, i.owing, i.recipients, i.snapshot, i.hash,
           r.contact_email, r.footer_note, r.school_year_id, r.from_month, r.to_month
    FROM tuition_statement_items i
    JOIN tuition_statement_runs r ON r.run_id = i.run_id
    WHERE i.run_id = $1 AND i.item_id = $2 AND r.school = $3 AND r.deleted_at IS NULL`,

  // Every family of a send with its emails (a family with none has one row of NULLs). $1 run
  selectDelivery: `
    SELECT i.item_id, i.family_id, i.family_name, i.status AS statement_status, i.owing, i.recipients,
           o.id, o.recipient_email, o.status, o.last_error, o.skip_reason, o.finished_at, o.created_at
    FROM tuition_statement_items i
    LEFT JOIN email_outbox o ON o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id
    WHERE i.run_id = $1
    ORDER BY i.family_name, i.item_id, o.recipient_email NULLS FIRST, o.created_at`,

  // The emails of several sends, for the history's counts. $1 runs
  selectDeliveryForRuns: `
    SELECT i.run_id, i.item_id, o.recipient_email, o.status, o.created_at
    FROM tuition_statement_items i
    LEFT JOIN email_outbox o ON o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id
    WHERE i.run_id = ANY($1::uuid[])
    ORDER BY o.created_at`,

  // The family's addresses now (the outbox skips one taken off since). $1 family
  selectFamilyEmails: `
    SELECT LOWER(TRIM(email)) AS email, name
    FROM family_contacts
    WHERE family_id = $1 AND email IS NOT NULL AND TRIM(email) <> ''
    ORDER BY is_primary DESC, name`,

  // ─── Retry, cancel, remove ────────────────────────────────────────────

  // Failed emails back to the queue, due now, with a fresh attempt budget and
  // a new idempotency key. $1 ids
  requeueFailed: `
    UPDATE email_outbox
    SET status = 'pending', attempts = 0, error_count = error_count + 1, send_after = NOW(),
        finished_at = NULL, merged_into = NULL
    WHERE subject_type = '${SUBJECT_TYPE}' AND status = 'failed' AND id = ANY($1::uuid[])
    RETURNING id`,

  // $1 ids, $2 reason
  finishSkipped: `
    UPDATE email_outbox
    SET status = 'skipped', skip_reason = $2, finished_at = NOW()
    WHERE subject_type = '${SUBJECT_TYPE}' AND id = ANY($1::uuid[])`,

  // Everything of a send still waiting: not sent. $1 run
  cancelPending: `
    UPDATE email_outbox o
    SET status = 'skipped', skip_reason = 'Cancelled', finished_at = NOW()
    FROM tuition_statement_items i
    WHERE o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id AND i.run_id = $1 AND o.status = 'pending'
    RETURNING o.id`,

  // $1 run, $2 user
  markCancelled: `
    UPDATE tuition_statement_runs SET cancelled_at = COALESCE(cancelled_at, NOW()), cancelled_by = COALESCE(cancelled_by, $2)
    WHERE run_id = $1`,

  // $1 run
  countPending: `
    SELECT COUNT(*)::int AS pending
    FROM email_outbox o
    JOIN tuition_statement_items i ON o.subject_type = '${SUBJECT_TYPE}' AND o.subject_id = i.item_id
    WHERE i.run_id = $1 AND o.status = 'pending'`,

  // $1 run, $2 school, $3 user
  softDeleteRun: `
    UPDATE tuition_statement_runs SET deleted_at = NOW(), deleted_by = $3
    WHERE run_id = $1 AND school = $2 AND deleted_at IS NULL
    RETURNING run_id`,

  // The person sending a test: their own address. $1 user, $2 school
  selectUserEmail: `
    SELECT email, first_name, last_name FROM users WHERE user_id = $1 AND school = $2`,
};

module.exports = tuitionStatementQueries;
