// supertest's servers listen on 127.0.0.1 only (see the helper; M8 flakes).
require('../../helpers/loopbackListen');
const { Pool } = require('pg');
// Tests mock Resend and assert sends to example.com, so they take the raw
// client rather than the reserved-domain guard (utils/emailUtils.js).
process.env.EMAIL_DELIVER_RESERVED_DOMAINS = 'true';

// All tables in the test schema — order doesn't matter with CASCADE
const ALL_TABLES = [
  'secondary_revisions',
  'transcript_issues',
  'secondary_requirements',
  'community_hours',
  'course_results',
  'course_mark_sheets',
  'reporting_periods',
  'course_attempts',
  'secondary_record_students',
  'secondary_records',
  'school_credit_authority',
  'school_secondary_settings',
  'timetable_limit_counters',
  'timetable_email_runs',
  'timetable_schedules',
  'timetable_runs',
  'timetable_email_codes',
  'timetable_workspaces',
  'billing_events',
  'billing_notices',
  'billing_locks',
  'billing_price_schedule',
  'import_records',
  'import_sheets',
  'import_batches',
  'school_signups',
  'school_email_daily',
  'owner_notices',
  'media_library_album_items',
  'media_library_albums',
  'media_library_shares',
  'media_library_hidden',
  'media_library_changes',
  'media_library_jobs',
  'media_library_items',
  'media_library_folders',
  'media_library_deletions',
  'media_library_downloads',
  'media_library_settings',
  'registration_form_signatures',
  'registration_form_files',
  'registration_file_deletions',
  'staff_check_in_events',
  'staff_check_in_networks',
  'staff_check_in_settings',
  'staff_expected_times',
  'staff_check_in_wifi_free_days',
  'staff_seen_days',
  'staff_check_in_reminders',
  'school_bell_devices',
  'school_bell_sounds',
  'school_bell_days',
  'school_bells',
  'school_bell_settings',
  'assistant_attachments',
  'assistant_actions',
  'assistant_messages',
  'assistant_conversations',
  'assistant_notice_acceptances',
  'ai_assistant_settings',
  'school_asset_versions',
  'audit_log',
  'ai_usage_daily',
  'report_comment_class_locks',
  'report_comment_term_locks',
  'report_comment_limits',
  'ptm_booking_students',
  'ptm_bookings',
  'ptm_breaks',
  'ptm_teacher_days',
  'ptm_teachers',
  'ptm_days',
  'ptm_events',
  'modified_marks',
  'report_field_values',
  'report_template_assignments',
  'report_template_versions',
  'report_templates',
  'certificate_templates',
  'student_account_requests',
  'student_invites',
  'quiz_answers',
  'quiz_attempts',
  'quiz_questions',
  'tuition_statement_items',
  'tuition_statement_runs',
  'tuition_statement_settings',
  'email_outbox',
  'report_generation_items',
  'report_generation_runs',
  'report_email_runs',
  'classroom_email_jobs',
  'notification_prefs',
  'submission_files',
  'classwork_submissions',
  'classwork_attachments',
  'classwork_item_students',
  'classwork_items',
  'classwork_topics',
  'student_account_links',
  'student_accounts',
  'school_classroom_settings',
  'alert_notifications',
  'alert_incidents',
  'alert_rule_overrides',
  'alert_rule_trips',
  'alert_boots',
  'request_events',
  'error_events',
  'client_events',
  'login_events',
  'announcement_acks',
  'announcement_students',
  'announcement_email_jobs',
  'announcement_reads',
  'announcement_attachments',
  'announcements',
  'message_email_jobs',
  'message_attachments',
  'messages',
  'conversation_participants',
  'conversations',
  'finance_sync_runs',
  'finance_sync_jobs',
  'qbo_payment_applications',
  'qbo_payments',
  'qbo_invoice_lines',
  'qbo_invoices',
  'qbo_customers',
  'finance_manual_credits',
  'family_link_audit',
  'family_contacts',
  'family_students',
  'family_customer_links',
  'families',
  'finance_qbo_connections',
  'shop_order_events',
  'shop_order_lines',
  'shop_orders',
  'shop_discount_codes',
  'shop_stock_movements',
  'shop_variants',
  'shop_bundle_items',
  'shop_product_images',
  'shop_products',
  'shop_categories',
  'shop_settings',
  'payment_accounts',
  'stripe_events',
  'charge_payments',
  'charge_lines',
  'charges',
  'payment_requests',
  'tax_rates',
  'payment_settings',
  'planner_setup_backups',
  'planner_rules',
  'planner_period_rules',
  'planner_schedule_sessions',
  'planner_schedules',
  'planner_courses',
  'planner_fixed_blocks',
  'planner_day_templates',
  'planner_class_groups',
  'planner_rooms',
  'planner_teachers',
  'planner_settings',
  'agenda_custom_pages',
  'agenda_months',
  'agendas',
  'school_calendar_events',
  'sk_progress_report_comments',
  'sk_subject_comments',
  'sk_standard_assessments',
  'sk_teacher_assistants',
  'sk_standards',
  'sk_subjects',
  'jk_progress_report_comments',
  'jk_domain_comments',
  'jk_learning_skills',
  'jk_skill_assessments',
  'jk_teacher_assistants',
  'jk_skills',
  'jk_skill_domains',
  'report_emails',
  'school_assets',
  'user_tour_events',
  'user_tour_progress',
  'patch_note_dismissals',
  'patch_notes',
  'staff_work_schedules',
  'teacher_attendance',
  'progress_reports',
  'progress_report_feedback',
  'report_cards',
  'report_card_feedback',
  'class_stats_exclusions',
  'student_excluded_assessments',
  'student_assessments',
  'class_attendance',
  'general_attendance',
  'attendance_reasons',
  'parent_students',
  'staff',
  'staff_directory_settings',
  'class_comment_banks',
  'report_subject_layouts',
  'class_teachers',
  'class_students',
  'assessments',
  'classes',
  'courses',
  'students_all', // `students` is a view of it (student soft delete)
  'registration_field_mappings',
  'student_custom_fields',
  'student_view_emails',
  'registration_form_submissions',
  'registration_form_fields',
  'registration_forms',
  'registration_statuses',
  'password_reset_tokens',
  'terms',
  'schools',
  'staff_roles',
  'users',
];

// Pre-load the app so heavy requires (puppeteer, exceljs, etc.) don't
// eat into individual test timeouts.
const { getApp } = require('./integrationApp');
beforeAll(() => { getApp(); }, 30000);

let pool;

function getTestPool() {
  if (!pool) {
    pool = new Pool({
      host: process.env.PG_HOST || 'localhost',
      port: parseInt(process.env.PG_PORT || '5433', 10),
      user: process.env.PG_USER || 'test_user',
      password: process.env.PG_PASSWORD || 'test_password',
      database: process.env.PG_DATABASE || 'schoolmule_test',
      ssl: false,
      max: 5,
    });
  }
  return pool;
}

// Truncate all tables between tests for isolation
beforeEach(async () => {
  const p = getTestPool();
  // Kill any in-flight queries from fire-and-forget async operations
  await p.query(
    `SELECT pg_terminate_backend(pid)
     FROM pg_stat_activity
     WHERE datname = current_database()
       AND pid != pg_backend_pid()
       AND state != 'idle'`
  );
  // Brief pause to let terminated connections clean up
  await new Promise(resolve => setTimeout(resolve, 200));
  await p.query(`TRUNCATE TABLE ${ALL_TABLES.join(', ')} CASCADE`);
  // RBAC: the access resolver caches users rows in-process for a few
  // seconds; a truncated table must not keep answering from that cache.
  require('../../../services/access/accessStore').invalidateAll();
  require('../../../services/schools/standing').refresh();

  // Baseline schools for both enum values, present before any individual
  // test's own setup runs. The resolveSchoolYear middleware (mounted
  // globally in server.js) 400s writes for a school with no active school
  // year, and most existing integration tests were written before school
  // years existed — many never touch the `schools` table at all, and some
  // that do only create it inside specific `it()` blocks. Seeding it here
  // (which fires the `trg_seed_default_school_year` trigger — see seed.sql
  // — creating a matching active "2025-2026" school_year row) keeps every
  // pre-existing write-path test working without editing each of them.
  // Tests that need their own `schools` row (for a specific school_id, a
  // slug, etc.) upsert via ON CONFLICT so this doesn't collide with theirs.
  // Only ALHAADIACADEMY is seeded — PLAYGROUND is used by a few tests
  // specifically to represent a school that does NOT exist/isn't configured.
  await p.query(
    `INSERT INTO schools (school_code, name, report_wording) VALUES ('ALHAADIACADEMY', 'Al Haadi Academy', 'islamic')
     ON CONFLICT (school_code) DO NOTHING`
  );
});

// Close pool after all tests in a file
afterAll(async () => {
  if (pool) {
    await pool.end();
    pool = null;
  }
});

module.exports = { getTestPool, ALL_TABLES };
