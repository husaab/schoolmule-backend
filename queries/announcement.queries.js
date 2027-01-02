// queries/announcement.queries.js
//
// Audience is never stored. `IN_AUDIENCE(s)` says whether student alias `s`
// is in the audience of announcement alias `a`; every list, guard, count
// and enqueue is built on it so they can never disagree.
//
// students.grade and classes.grade are the "GRADE" enum in production while
// announcements.grade (and every grade parameter) is TEXT; Postgres has no
// enum = text operator, so the enum side is always cast with ::text.

const { inCurrentTerm } = require('./termScope');
const { GRADE_RANK } = require('../utils/gradeRank');
const { PERSON_NAME } = require('./personName');

// Custom scope: the hand-picked rows in announcement_students. The audience
// preview has no announcement row yet, so it passes its own predicate
// (`s.student_id = ANY(a.student_ids)`) instead.
const CUSTOM_BY_TABLE = (s) => `EXISTS (SELECT 1 FROM announcement_students x WHERE x.announcement_id = a.announcement_id AND x.student_id = ${s}.student_id)`;

const IN_AUDIENCE = (s, custom = CUSTOM_BY_TABLE(s)) => `
  (${s}.school = a.school AND ${s}.is_archived IS NOT TRUE AND (
     (a.scope = 'class'  AND EXISTS (SELECT 1 FROM class_students cs WHERE cs.class_id = a.class_id AND cs.student_id = ${s}.student_id))
  OR (a.scope = 'grade'  AND ${s}.grade::text = a.grade AND (a.school_year_id IS NULL OR ${s}.school_year_id = a.school_year_id))
  OR (a.scope = 'school' AND (a.school_year_id IS NULL OR ${s}.school_year_id = a.school_year_id))
  OR (a.scope = 'custom' AND ${custom})))`;

// Every address the school can reach for student alias `s`: the parent_students
// link rows (account email, else the link's parent_email) PLUS the mother/father
// emails on the student record, which is all the office has for most families.
// One row per source; consumers dedupe on `email`. A record email that matches
// an account in the school is treated as that account (so it gets the portal
// link, not a sign-up link). `src` 0 = link row, 1 = student record.
const GUARDIAN_EMAILS = (s) => `
  SELECT ps.parent_id, LOWER(TRIM(COALESCE(u.email, ps.parent_email))) AS email,
         COALESCE(NULLIF(${PERSON_NAME('u')}, ''), NULLIF(TRIM(ps.parent_name), ''), ps.parent_email) AS name,
         ps.relation, u.first_name, u.password AS user_password, COALESCE(u.is_archived, FALSE) AS user_archived, 0 AS src
  FROM parent_students ps LEFT JOIN users u ON u.user_id = ps.parent_id
  WHERE ps.student_id = ${s}.student_id AND TRIM(COALESCE(u.email, ps.parent_email, '')) <> ''
  UNION ALL
  SELECT mu.user_id, LOWER(TRIM(${s}.mother_email)),
         COALESCE(NULLIF(${PERSON_NAME('mu')}, ''), NULLIF(TRIM(${s}.mother_name), ''), ${s}.mother_email),
         'Mother', mu.first_name, mu.password, COALESCE(mu.is_archived, FALSE), 1
  FROM (SELECT 1) one LEFT JOIN users mu ON LOWER(mu.email) = LOWER(TRIM(${s}.mother_email)) AND mu.school = ${s}.school
  WHERE TRIM(COALESCE(${s}.mother_email, '')) <> ''
  UNION ALL
  SELECT fu.user_id, LOWER(TRIM(${s}.father_email)),
         COALESCE(NULLIF(${PERSON_NAME('fu')}, ''), NULLIF(TRIM(${s}.father_name), ''), ${s}.father_email),
         'Father', fu.first_name, fu.password, COALESCE(fu.is_archived, FALSE), 1
  FROM (SELECT 1) one LEFT JOIN users fu ON LOWER(fu.email) = LOWER(TRIM(${s}.father_email)) AND fu.school = ${s}.school
  WHERE TRIM(COALESCE(${s}.father_email, '')) <> ''`;

// Teacher-side visibility (also the teacher's own posts). `u` = user id param.
const TEACHER_SEES = (u) => `
  (a.author_id = ${u}
   OR a.scope = 'school'
   OR (a.scope = 'class' AND (cl.teacher_id = ${u} OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = a.class_id AND ct.teacher_id = ${u})))
   OR (a.scope = 'grade' AND (
        EXISTS (SELECT 1 FROM students hs WHERE hs.school = a.school AND hs.grade::text = a.grade AND hs.homeroom_teacher_id = ${u}
                  AND hs.is_archived IS NOT TRUE AND (a.school_year_id IS NULL OR hs.school_year_id = a.school_year_id))
     OR EXISTS (SELECT 1 FROM classes gc WHERE gc.school = a.school AND gc.grade::text = a.grade
                  AND (a.school_year_id IS NULL OR gc.school_year_id = a.school_year_id)
                  AND (gc.teacher_id = ${u} OR EXISTS (SELECT 1 FROM class_teachers ct2 WHERE ct2.class_id = gc.class_id AND ct2.teacher_id = ${u})))))
   OR (a.scope = 'custom' AND EXISTS (
        SELECT 1 FROM announcement_students x JOIN students xs ON xs.student_id = x.student_id
        WHERE x.announcement_id = a.announcement_id AND xs.is_archived IS NOT TRUE AND (
          xs.homeroom_teacher_id = ${u}
          OR EXISTS (SELECT 1 FROM class_students cs2 JOIN classes c2 ON c2.class_id = cs2.class_id
                     WHERE cs2.student_id = xs.student_id AND (a.school_year_id IS NULL OR c2.school_year_id = a.school_year_id)
                       AND (c2.teacher_id = ${u} OR EXISTS (SELECT 1 FROM class_teachers ct3 WHERE ct3.class_id = c2.class_id AND ct3.teacher_id = ${u})))))))`;

const PARENT_SEES = (u) => `
  EXISTS (SELECT 1 FROM parent_students ps JOIN students s ON s.student_id = ps.student_id
          WHERE ps.parent_id = ${u} AND ${IN_AUDIENCE('s')})`;

const VISIBLE = (u, role) => `(${role} = 'ADMIN' OR (${role} = 'TEACHER' AND ${TEACHER_SEES(u)}) OR (${role} = 'PARENT' AND ${PARENT_SEES(u)}))`;

// Guardian accounts that can read: linked, not archived, not invite-pending.
const AUDIENCE_COUNT = `
  (SELECT COUNT(DISTINCT ps.parent_id) FROM students s
     JOIN parent_students ps ON ps.student_id = s.student_id AND ps.parent_id IS NOT NULL
     JOIN users u ON u.user_id = ps.parent_id AND u.is_archived = FALSE AND u.password <> '!'
   WHERE ${IN_AUDIENCE('s')})::int`;
// A guardian of a student in the audience (any role: a teacher linked to their
// child counts), so the seen/audience ratio stays honest for dual-role accounts
// and a family removed from a custom post stops counting.
const GUARDIAN_IN_AUDIENCE = (u) => `
  EXISTS (SELECT 1 FROM parent_students ps JOIN students s ON s.student_id = ps.student_id
          WHERE ps.parent_id = ${u} AND ${IN_AUDIENCE('s')})`;
const SEEN_COUNT = `
  (SELECT COUNT(*) FROM announcement_reads r
   WHERE r.announcement_id = a.announcement_id AND ${GUARDIAN_IN_AUDIENCE('r.user_id')})::int`;
// "Got it" presses by guardians, same denominator as SEEN_COUNT.
const ACK_COUNT = `
  (SELECT COUNT(*) FROM announcement_acks k
   WHERE k.announcement_id = a.announcement_id AND ${GUARDIAN_IN_AUDIENCE('k.user_id')})::int`;

// Students in the audience who have a live login (not archived, not
// invite-pending): the "seen by N of M students" denominator.
const STUDENT_AUDIENCE_COUNT = `(SELECT COUNT(DISTINCT sal.user_id) FROM students s
   JOIN student_account_links sal ON sal.student_id = s.student_id
   JOIN users su ON su.user_id = sal.user_id AND su.is_archived = FALSE AND su.password <> '!'
  WHERE ${IN_AUDIENCE('s')})::int`;
// Student logins that opened it. DISTINCT: one login links one student row per
// year, and a post with no year reaches every year's row.
const STUDENT_SEEN_COUNT = `(SELECT COUNT(DISTINCT r.user_id) FROM announcement_reads r
   JOIN users su ON su.user_id = r.user_id AND su.is_archived = FALSE
   JOIN student_account_links sal ON sal.user_id = r.user_id
   JOIN students s ON s.student_id = sal.student_id
  WHERE r.announcement_id = a.announcement_id AND ${IN_AUDIENCE('s')})::int`;

// A student's own login that would receive the email for student alias `s`,
// and the school's per-grade switch (classrooms on, student email on, the
// student's grade at or above student_email_from_grade). `school` is the SQL
// expression for the announcement's school. Used by the enqueue, the preview
// and the send-time re-check, so the three can never disagree.
const STUDENT_EMAIL_JOINS = (s, school) => `
  JOIN student_account_links sal ON sal.student_id = ${s}.student_id
  JOIN users su ON su.user_id = sal.user_id AND su.is_archived = FALSE AND su.password <> '!'
                AND TRIM(COALESCE(su.email, '')) <> ''
  JOIN school_classroom_settings scs ON scs.school = ${school} AND scs.enabled AND scs.student_email_from_grade IS NOT NULL`;
const STUDENT_EMAIL_GRADE_OK = (s) => `${GRADE_RANK(`${s}.grade::text`)} >= ${GRADE_RANK('scs.student_email_from_grade')}`;

const IS_PINNED = `(a.pinned_until IS NOT NULL AND a.pinned_until >= (NOW() AT TIME ZONE 'America/Toronto')::date)`;

const BASE_COLUMNS = `
  a.announcement_id, a.school, a.school_year_id, a.scope, a.class_id, a.grade, a.title, a.body,
  a.author_id, a.author_role, a.published_at, a.edited_at, a.deleted_at, a.created_at, a.ack_requested, a.send_email,
  TO_CHAR(a.pinned_until, 'YYYY-MM-DD') AS pinned_until,  -- DATE as the YYYY-MM-DD the API promises, not a JS Date
  cl.subject AS class_subject, cl.grade AS class_grade,
  ${PERSON_NAME('au')} AS author_name,
  au.avatar AS author_avatar, au.photo_path AS author_photo_path,
  ${IS_PINNED} AS is_pinned,
  (SELECT COUNT(*) FROM announcement_attachments x WHERE x.announcement_id = a.announcement_id)::int AS attachment_count,
  (SELECT COUNT(*) FROM announcement_students x JOIN students xs ON xs.student_id = x.student_id
    WHERE x.announcement_id = a.announcement_id AND xs.is_archived IS NOT TRUE)::int AS student_count,
  -- "Amina R., Bilal H., Hana S." for the custom label on staff lists
  (SELECT COALESCE(ARRAY_AGG(p.n ORDER BY p.n), '{}')
     FROM (SELECT split_part(xs.name, ' ', 1) || CASE WHEN split_part(xs.name, ' ', 2) <> '' THEN ' ' || LEFT(split_part(xs.name, ' ', 2), 1) || '.' ELSE '' END AS n
             FROM announcement_students x JOIN students xs ON xs.student_id = x.student_id
            WHERE x.announcement_id = a.announcement_id AND xs.is_archived IS NOT TRUE
            ORDER BY xs.name LIMIT 3) p) AS student_names_preview`;

const BASE_FROM = `
  FROM announcements a
  LEFT JOIN classes cl ON cl.class_id = a.class_id
  LEFT JOIN users au ON au.user_id = a.author_id`;

const announcementQueries = {
  // $1 announcement_id, $2 user_id
  selectAnnouncementAccess: `
    SELECT ${BASE_COLUMNS},
      (a.author_id = $2) AS is_author,
      ${PARENT_SEES('$2')} AS is_guardian,
      ${TEACHER_SEES('$2')} AS is_class_teacher,
      k.acked_at
    ${BASE_FROM}
    LEFT JOIN announcement_acks k ON k.announcement_id = a.announcement_id AND k.user_id = $2
    WHERE a.announcement_id = $1
  `,

  // $1 user_id, $2 school, $3 role, $4 school_year_id|null, $5 class_id|null, $6 scope|null,
  // $7 grade|null, $8 author_id|null, $9 mine, $10 unread_only, $11 q|null, $12 student_id|null, $13 limit
  listAnnouncements: `
    SELECT ${BASE_COLUMNS},
      (r.user_id IS NOT NULL OR a.author_id = $1) AS read,  -- your own post is never unread
      ${AUDIENCE_COUNT} AS audience_count,
      ${SEEN_COUNT} AS seen_count,
      ${ACK_COUNT} AS ack_count,
      ${STUDENT_AUDIENCE_COUNT} AS student_audience_count,
      ${STUDENT_SEEN_COUNT} AS student_seen_count,
      k.acked_at,
      (SELECT COALESCE(json_agg(json_build_object('studentId', s.student_id, 'name', s.name) ORDER BY s.name), '[]')
         FROM students s JOIN parent_students ps ON ps.student_id = s.student_id AND ps.parent_id = $1
        WHERE ${IN_AUDIENCE('s')}) AS children
    ${BASE_FROM}
    LEFT JOIN announcement_reads r ON r.announcement_id = a.announcement_id AND r.user_id = $1
    LEFT JOIN announcement_acks k ON k.announcement_id = a.announcement_id AND k.user_id = $1
    WHERE a.school = $2 AND a.deleted_at IS NULL
      AND ($4::uuid IS NULL OR a.school_year_id = $4 OR a.school_year_id IS NULL)
      AND ($5::uuid IS NULL OR a.class_id = $5)
      AND ($6::text IS NULL OR a.scope = $6)
      AND ($7::text IS NULL OR a.grade = $7 OR cl.grade::text = $7)
      AND ($8::uuid IS NULL OR a.author_id = $8)
      AND ($9::boolean IS FALSE OR a.author_id = $1)
      AND ($10::boolean IS FALSE OR (r.user_id IS NULL AND a.author_id IS DISTINCT FROM $1))
      AND ($11::text IS NULL OR a.title ILIKE '%' || $11 || '%' OR a.body ILIKE '%' || $11 || '%')
      AND ($12::uuid IS NULL OR EXISTS (SELECT 1 FROM students s WHERE s.student_id = $12 AND ${IN_AUDIENCE('s')}))
      AND ${VISIBLE('$1', '$3')}
    ORDER BY ${IS_PINNED} DESC, a.published_at DESC
    LIMIT $13
  `,

  // $1 user_id, $2 school, $3 role, $4 school_year_id|null
  countUnreadAnnouncements: `
    SELECT COUNT(*)::int AS unread_announcements
    ${BASE_FROM}
    LEFT JOIN announcement_reads r ON r.announcement_id = a.announcement_id AND r.user_id = $1
    WHERE a.school = $2 AND a.deleted_at IS NULL AND r.user_id IS NULL AND a.author_id IS DISTINCT FROM $1
      AND ($4::uuid IS NULL OR a.school_year_id = $4 OR a.school_year_id IS NULL)
      AND ${VISIBLE('$1', '$3')}
  `,

  // Student counts for the staff detail payload (the list carries them inline). $1 announcement_id
  selectStudentCounts: `
    SELECT ${STUDENT_AUDIENCE_COUNT} AS student_audience_count, ${STUDENT_SEEN_COUNT} AS student_seen_count
    FROM announcements a WHERE a.announcement_id = $1
  `,

  // $1 school, $2 school_year_id, $3 scope, $4 class_id, $5 grade, $6 title, $7 body, $8 author_id, $9 author_role,
  // $10 pinned_until, $11 ack_requested, $12 send_email
  insertAnnouncement: `
    INSERT INTO announcements (school, school_year_id, scope, class_id, grade, title, body, author_id, author_role, pinned_until, ack_requested, send_email)
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
    RETURNING announcement_id, published_at
  `,
  // $1 id, $2 title, $3 body, $4 pinned_until, $5 ack_requested. "edited" means the words changed;
  // a pin, an acknowledgement toggle or an audience change does not re-stamp it.
  updateAnnouncement: `
    UPDATE announcements SET title = $2, body = $3, pinned_until = $4, ack_requested = $5,
        edited_at = CASE WHEN title IS DISTINCT FROM $2 OR body IS DISTINCT FROM $3 THEN NOW() ELSE edited_at END
    WHERE announcement_id = $1 RETURNING edited_at
  `,
  touchEdited: `UPDATE announcements SET edited_at = NOW() WHERE announcement_id = $1 RETURNING edited_at`,
  // $1 announcement_id, $2 student_id[]
  insertAnnouncementStudents: `
    INSERT INTO announcement_students (announcement_id, student_id) SELECT $1, UNNEST($2::uuid[]) ON CONFLICT DO NOTHING
  `,
  deleteAnnouncementStudentsNotIn: `
    DELETE FROM announcement_students WHERE announcement_id = $1 AND NOT (student_id = ANY($2::uuid[]))
  `,
  selectAnnouncementStudents: `
    SELECT s.student_id, s.name, s.grade::text AS grade
    FROM announcement_students x JOIN students s ON s.student_id = x.student_id
    WHERE x.announcement_id = $1 AND s.is_archived IS NOT TRUE ORDER BY s.name
  `,
  // $1 id, $2 user_id
  softDeleteAnnouncement: `
    UPDATE announcements SET deleted_at = NOW(), deleted_by = $2 WHERE announcement_id = $1 AND deleted_at IS NULL RETURNING deleted_at
  `,

  // $1 announcement_id, $2 file_path, $3 file_name, $4 mime_type, $5 size_bytes
  insertAttachment: `
    INSERT INTO announcement_attachments (announcement_id, file_path, file_name, mime_type, size_bytes)
    VALUES ($1, $2, $3, $4, $5) RETURNING attachment_id
  `,
  selectAttachments: `
    SELECT attachment_id, announcement_id, file_path, file_name, mime_type, size_bytes
    FROM announcement_attachments WHERE announcement_id = $1 ORDER BY created_at
  `,
  // $1 attachment_id, $2 announcement_id
  selectAttachment: `
    SELECT attachment_id, file_path, file_name, mime_type FROM announcement_attachments
    WHERE attachment_id = $1 AND announcement_id = $2
  `,
  selectAttachmentPaths: `SELECT file_path FROM announcement_attachments WHERE announcement_id = $1`,
  // $1 announcement_id, $2 attachment_id[]
  deleteAttachmentsByIds: `
    DELETE FROM announcement_attachments WHERE announcement_id = $1 AND attachment_id = ANY($2::uuid[]) RETURNING file_path
  `,
  deleteAllAttachments: `DELETE FROM announcement_attachments WHERE announcement_id = $1`,

  // $1 announcement_id, $2 user_id
  upsertRead: `
    INSERT INTO announcement_reads (announcement_id, user_id) VALUES ($1, $2)
    ON CONFLICT (announcement_id, user_id) DO UPDATE SET read_at = announcement_reads.read_at
    RETURNING read_at
  `,
  // "Got it". $1 announcement_id, $2 user_id
  upsertAck: `
    INSERT INTO announcement_acks (announcement_id, user_id) VALUES ($1, $2)
    ON CONFLICT (announcement_id, user_id) DO UPDATE SET acked_at = announcement_acks.acked_at
    RETURNING acked_at
  `,
  deleteAck: `DELETE FROM announcement_acks WHERE announcement_id = $1 AND user_id = $2`,

  // Who has / has not seen it, one row per guardian account or email-only link. $1 announcement_id
  selectReceipts: `
    WITH a AS (SELECT * FROM announcements WHERE announcement_id = $1),
    g AS (
      SELECT ge.parent_id, ge.email, MIN(ge.name) AS name, MIN(ge.relation) AS relation,
             ARRAY_AGG(DISTINCT s.name ORDER BY s.name) AS student_names,
             BOOL_OR(ge.user_password = '!') AS invite_pending, BOOL_OR(ge.user_archived) AS archived
      FROM a JOIN students s ON ${IN_AUDIENCE('s')}
      CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
      GROUP BY ge.parent_id, ge.email
    )
    SELECT g.parent_id AS user_id, g.name, g.relation, g.student_names, r.read_at, k.acked_at,
      CASE WHEN r.read_at IS NOT NULL THEN 'seen'
           WHEN g.parent_id IS NULL THEN 'no-account'
           WHEN g.invite_pending THEN 'invited'
           WHEN j.status = 'failed' THEN 'failed'
           WHEN j.status = 'sent' THEN 'emailed'
           ELSE 'pending' END AS state
    FROM g
    LEFT JOIN announcement_reads r ON r.announcement_id = $1 AND r.user_id = g.parent_id
    LEFT JOIN announcement_acks k ON k.announcement_id = $1 AND k.user_id = g.parent_id
    LEFT JOIN announcement_email_jobs j ON j.announcement_id = $1 AND LOWER(j.recipient_email) = g.email
    WHERE g.archived IS NOT TRUE
    ORDER BY (k.acked_at IS NULL), (r.read_at IS NULL), r.read_at, g.name
  `,
  selectEmailStats: `
    SELECT COUNT(*) FILTER (WHERE status = 'sent')::int AS sent,
           COUNT(*) FILTER (WHERE status = 'pending')::int AS pending,
           COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
           COUNT(*) FILTER (WHERE kind = 'signup')::int AS signup,
           COUNT(*) FILTER (WHERE kind = 'invite')::int AS invite
    FROM announcement_email_jobs WHERE announcement_id = $1
  `,

  // ── Outbox ──────────────────────────────────────────────────
  // One job per distinct lower-cased email in the audience, never the author:
  // every guardian, plus each student's own login when the school emails that
  // student's grade. Callers skip this entirely for a post with send_email off.
  // $1 announcement_id, $2 delay (interval text)
  enqueueAnnouncementJobs: `
    INSERT INTO announcement_email_jobs (announcement_id, recipient_id, recipient_email, kind, school, send_after)
    SELECT DISTINCT ON (email) $1, parent_id, email, kind, school, NOW() + $2::interval
    FROM (
      SELECT a.school, g.parent_id, g.email,
             CASE WHEN g.parent_id IS NULL THEN 'signup' WHEN g.user_password = '!' THEN 'invite' ELSE 'account' END AS kind,
             -- an address reachable through an account wins over the same address as sign-up; link rows win over record emails
             (CASE WHEN g.parent_id IS NULL THEN 2 WHEN g.user_password = '!' THEN 1 ELSE 0 END) * 10 + g.src AS pri
      FROM announcements a
      JOIN students s ON ${IN_AUDIENCE('s')}
      CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) g
      LEFT JOIN users author ON author.user_id = a.author_id
      WHERE a.announcement_id = $1
        AND NOT g.user_archived
        AND (a.author_id IS NULL OR g.parent_id IS DISTINCT FROM a.author_id)
        AND (author.email IS NULL OR g.email <> LOWER(TRIM(author.email)))
      UNION ALL
      -- A student's own login (pri 5: a parent account at the same address
      -- wins; a student beats invite and sign-up rows).
      SELECT a.school, su.user_id AS parent_id, LOWER(TRIM(su.email)) AS email, 'student' AS kind, 5 AS pri
      FROM announcements a
      JOIN students s ON ${IN_AUDIENCE('s')}
      ${STUDENT_EMAIL_JOINS('s', 'a.school')}
      LEFT JOIN users author ON author.user_id = a.author_id
      WHERE a.announcement_id = $1
        AND ${STUDENT_EMAIL_GRADE_OK('s')}
        AND (author.email IS NULL OR LOWER(TRIM(su.email)) <> LOWER(TRIM(author.email)))
    ) x
    ORDER BY email, pri
    ON CONFLICT (announcement_id, LOWER(recipient_email)) DO UPDATE
      SET status = 'pending', attempts = 0, last_error = NULL, send_after = EXCLUDED.send_after,
          recipient_id = EXCLUDED.recipient_id, kind = EXCLUDED.kind
      WHERE announcement_email_jobs.status = 'skipped' AND announcement_email_jobs.last_error = 'removed from audience'
  `,
  cancelPendingAnnouncementJobs: `
    UPDATE announcement_email_jobs SET status = 'skipped', last_error = 'announcement removed'
    WHERE announcement_id = $1 AND status = 'pending'
  `,
  // After a custom audience shrinks: pending jobs whose address no longer belongs to anyone in the audience
  // (a guardian of a student in it, or a student in it).
  cancelJobsOutsideAudience: `
    UPDATE announcement_email_jobs j SET status = 'skipped', last_error = 'removed from audience'
    WHERE j.announcement_id = $1 AND j.status = 'pending'
      AND NOT EXISTS (
        SELECT 1 FROM announcements a
        JOIN students s ON ${IN_AUDIENCE('s')}
        CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
        WHERE a.announcement_id = $1 AND ge.email = LOWER(j.recipient_email))
      AND NOT EXISTS (
        SELECT 1 FROM announcements a
        JOIN students s ON ${IN_AUDIENCE('s')}
        JOIN student_account_links sal ON sal.student_id = s.student_id
        JOIN users su ON su.user_id = sal.user_id
        WHERE a.announcement_id = $1 AND LOWER(TRIM(su.email)) = LOWER(j.recipient_email))
  `,
  retryFailedAnnouncementJobs: `
    UPDATE announcement_email_jobs SET status = 'pending', attempts = 0, last_error = NULL, send_after = NOW()
    WHERE announcement_id = $1 AND status = 'failed' RETURNING job_id
  `,
  // Claim by pushing send_after forward so another instance leaves it alone
  // while this one works; a crash mid-send simply retries in 5 minutes.
  // $1 schools whose email waits (services/email/sendingGate.js)
  claimDueAnnouncementJob: `
    UPDATE announcement_email_jobs
    SET attempts = attempts + 1, send_after = NOW() + interval '5 minutes'
    WHERE job_id = (
      SELECT job_id FROM announcement_email_jobs
      WHERE status = 'pending' AND send_after <= NOW() AND school::text <> ALL($1::text[])
      ORDER BY send_after
      FOR UPDATE SKIP LOCKED
      LIMIT 1
    )
    RETURNING job_id, announcement_id, recipient_id, recipient_email, kind, school, attempts
  `,
  // Everything the email needs, read at send time so an edit inside the window ships corrected. $1 job_id
  selectAnnouncementJobContext: `
    SELECT j.job_id, j.kind, j.recipient_id, j.recipient_email, j.school,
      a.announcement_id, a.class_id, a.title, a.body, a.scope, a.grade, a.deleted_at, a.author_id, a.author_role, a.ack_requested,
      cl.subject AS class_subject, cl.grade AS class_grade,
      ${PERSON_NAME('au')} AS author_name,
      au.email AS author_email, COALESCE(au.is_archived, FALSE) AS author_archived, au.avatar AS author_avatar,
      COALESCE(au.also_teaches, FALSE) AS author_also_teaches,
      -- Student jobs: is the recipient's student row still in the audience, does
      -- the school still email that grade, and the student's first name.
      EXISTS (SELECT 1 FROM student_account_links sal JOIN students s ON s.student_id = sal.student_id
               WHERE sal.user_id = j.recipient_id AND ${IN_AUDIENCE('s')}) AS student_in_audience,
      EXISTS (SELECT 1 FROM students s ${STUDENT_EMAIL_JOINS('s', 'a.school')}
               WHERE su.user_id = j.recipient_id AND ${IN_AUDIENCE('s')} AND ${STUDENT_EMAIL_GRADE_OK('s')}) AS student_email_on,
      (SELECT split_part(TRIM(s.name), ' ', 1) FROM student_account_links sal JOIN students s ON s.student_id = sal.student_id
        WHERE sal.user_id = j.recipient_id AND ${IN_AUDIENCE('s')} LIMIT 1) AS student_first_name,
      COALESCE(u.first_name, split_part(pl.name, ' ', 1)) AS recipient_first_name,
      u.is_archived AS recipient_archived,
      -- An invite's button sets the account's password: it may only go to the address the account has now.
      (j.kind = 'invite' AND LOWER(TRIM(u.email)) IS DISTINCT FROM LOWER(TRIM(j.recipient_email))) AS address_changed,
      (SELECT COUNT(*) FROM announcement_attachments x WHERE x.announcement_id = a.announcement_id)::int AS attachment_count,
      (SELECT ARRAY_AGG(DISTINCT s.name ORDER BY s.name) FROM students s
         CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
        WHERE ${IN_AUDIENCE('s')} AND (ge.parent_id = j.recipient_id OR ge.email = j.recipient_email)) AS child_names
    FROM announcement_email_jobs j
    JOIN announcements a ON a.announcement_id = j.announcement_id
    LEFT JOIN classes cl ON cl.class_id = a.class_id
    LEFT JOIN users au ON au.user_id = a.author_id
    LEFT JOIN users u ON u.user_id = j.recipient_id
    LEFT JOIN LATERAL (SELECT ge.name FROM students s CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
                        WHERE ${IN_AUDIENCE('s')} AND ge.email = j.recipient_email LIMIT 1) pl ON TRUE
    WHERE j.job_id = $1
  `,
  // $1 job_id, $2 status, $3 last_error|null
  finishAnnouncementJob: `
    UPDATE announcement_email_jobs
    SET status = $2::text, last_error = $3, sent_at = CASE WHEN $2::text = 'sent' THEN NOW() ELSE sent_at END
    WHERE job_id = $1
  `,
  // $1 job_id, $2 error, $3 max_attempts
  retryOrFailAnnouncementJob: `
    UPDATE announcement_email_jobs
    SET status = CASE WHEN attempts >= $3 THEN 'failed' ELSE 'pending' END,
        last_error = $2, send_after = NOW() + (attempts * interval '5 minutes')
    WHERE job_id = $1
  `,
  selectFailedEmailAnnouncements: `
    SELECT DISTINCT announcement_id FROM announcement_email_jobs WHERE status = 'failed' AND announcement_id = ANY($1::uuid[])
  `,

  // ── Targets, scope checks, preview ──────────────────────────
  // Only current-term classes: a class exists once per term, so the whole
  // year would list every subject twice. $1 user_id, $2 school, $3 role,
  // $4 school_year_id|null, $5 current term_id|null, $6 current term name|null
  selectStaffClasses: `
    SELECT cl.class_id, cl.subject, cl.grade,
           (SELECT COUNT(*) FROM class_students cs JOIN students s ON s.student_id = cs.student_id
             WHERE cs.class_id = cl.class_id AND s.is_archived IS NOT TRUE)::int AS student_count
    FROM classes cl
    WHERE cl.school = $2 AND ($4::uuid IS NULL OR cl.school_year_id = $4) AND ${inCurrentTerm('cl', '$5', '$6')}
      AND ($3 = 'ADMIN' OR cl.teacher_id = $1 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = cl.class_id AND ct.teacher_id = $1))
    ORDER BY cl.grade, cl.subject
  `,
  selectStaffGrades: `
    SELECT s.grade, COUNT(*)::int AS student_count
    FROM students s
    WHERE s.school = $2 AND s.is_archived IS NOT TRUE AND ($4::uuid IS NULL OR s.school_year_id = $4)
    GROUP BY s.grade
    HAVING $3 = 'ADMIN' OR BOOL_OR(s.homeroom_teacher_id = $1)
    ORDER BY LENGTH(s.grade::text), s.grade::text
  `,
  // $1 class_id, $2 user_id, $3 school_year_id|null
  canPostToClass: `
    SELECT cl.school, cl.subject, cl.grade,
      (($3::uuid IS NULL OR cl.school_year_id = $3) AND (cl.teacher_id = $2 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = cl.class_id AND ct.teacher_id = $2))) AS allowed
    FROM classes cl WHERE cl.class_id = $1
  `,
  // How many of these students are on the class roster. $1 class_id, $2 student_id[]
  countStudentsInClass: `
    SELECT COUNT(*)::int AS n FROM class_students WHERE class_id = $1 AND student_id = ANY($2::uuid[])
  `,
  // $1 grade, $2 user_id, $3 school, $4 school_year_id|null
  canPostToGrade: `
    SELECT EXISTS (SELECT 1 FROM students s WHERE s.school = $3 AND s.grade::text = $1::text AND s.homeroom_teacher_id = $2
                     AND s.is_archived IS NOT TRUE AND ($4::uuid IS NULL OR s.school_year_id = $4)) AS allowed
  `,
  // $1 school, $2 scope, $3 class_id|null, $4 grade|null, $5 school_year_id|null, $6 student_id[]|null (custom)
  selectAudiencePreview: `
    WITH a AS (SELECT $1::school AS school, $2::text AS scope, $3::uuid AS class_id, $4::text AS grade, $5::uuid AS school_year_id, $6::uuid[] AS student_ids),
    st AS (SELECT s.student_id, s.name FROM a, students s WHERE ${IN_AUDIENCE('s', 's.student_id = ANY(a.student_ids)')}),
    g AS (
      SELECT ge.email,
             BOOL_OR(ge.parent_id IS NOT NULL AND ge.user_password <> '!' AND NOT ge.user_archived) AS has_account,
             BOOL_OR(ge.parent_id IS NOT NULL AND ge.user_password = '!') AS invite_pending
      FROM st JOIN students s ON s.student_id = st.student_id
      CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
      GROUP BY ge.email
    )
    SELECT (SELECT COUNT(*) FROM st)::int AS students,
           (SELECT COUNT(*) FROM g WHERE has_account)::int AS guardians_with_account,
           (SELECT COUNT(*) FROM g WHERE NOT has_account AND invite_pending)::int AS guardians_invite_pending,
           (SELECT COUNT(*) FROM g WHERE NOT has_account AND NOT invite_pending)::int AS guardians_email_only,
           -- Students whose own login would get the email (the enqueue's student branch).
           (SELECT COUNT(DISTINCT su.user_id) FROM a CROSS JOIN st JOIN students s ON s.student_id = st.student_id
              ${STUDENT_EMAIL_JOINS('s', 'a.school')}
             WHERE ${STUDENT_EMAIL_GRADE_OK('s')})::int AS students_with_account,
           (SELECT COALESCE(json_agg(json_build_object('studentId', st.student_id, 'name', st.name) ORDER BY st.name), '[]')
              FROM st WHERE NOT EXISTS (SELECT 1 FROM students s CROSS JOIN LATERAL (${GUARDIAN_EMAILS('s')}) ge
                                        WHERE s.student_id = st.student_id)) AS students_without_email
  `,
  // Custom scope guard: how many of the ids are real students of this school/year (not archived),
  // and how many of those the caller may pick (admin: all; teacher: taught this year or homeroom).
  // $1 student_id[], $2 school, $3 school_year_id|null, $4 user_id, $5 role
  selectPickableCount: `
    SELECT COUNT(*)::int AS in_school,
           COUNT(*) FILTER (WHERE $5::text = 'ADMIN' OR s.homeroom_teacher_id = $4 OR EXISTS (
             SELECT 1 FROM class_students cs JOIN classes c ON c.class_id = cs.class_id
             WHERE cs.student_id = s.student_id AND ($3::uuid IS NULL OR c.school_year_id = $3)
               AND (c.teacher_id = $4 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = $4))))::int AS pickable
    FROM students s
    WHERE s.student_id = ANY($1::uuid[]) AND s.school = $2 AND s.is_archived IS NOT TRUE
      AND ($3::uuid IS NULL OR s.school_year_id = $3)
  `,
  // The picker roster: every student the caller may hand-pick, with their current-term classes and
  // guardian names for search. $1 user_id, $2 school, $3 role, $4 school_year_id|null,
  // $5 current term_id|null, $6 current term name|null
  selectPickableStudents: `
    SELECT s.student_id, s.name, s.grade::text AS grade,
      COALESCE((SELECT json_agg(json_build_object('classId', c.class_id, 'subject', c.subject) ORDER BY c.subject)
                  FROM class_students cs JOIN classes c ON c.class_id = cs.class_id
                 WHERE cs.student_id = s.student_id AND ($4::uuid IS NULL OR c.school_year_id = $4)
                   AND ${inCurrentTerm('c', '$5', '$6')}), '[]') AS classes,
      COALESCE((SELECT ARRAY_AGG(DISTINCT ge.name) FROM (${GUARDIAN_EMAILS('s')}) ge WHERE ge.name IS NOT NULL), '{}') AS guardian_names,
      EXISTS (SELECT 1 FROM (${GUARDIAN_EMAILS('s')}) ge) AS has_email
    FROM students s
    WHERE s.school = $2 AND s.is_archived IS NOT TRUE AND ($4::uuid IS NULL OR s.school_year_id = $4)
      AND ($3::text = 'ADMIN' OR s.homeroom_teacher_id = $1 OR EXISTS (
            SELECT 1 FROM class_students cs JOIN classes c ON c.class_id = cs.class_id
            WHERE cs.student_id = s.student_id AND ($4::uuid IS NULL OR c.school_year_id = $4)
              AND (c.teacher_id = $1 OR EXISTS (SELECT 1 FROM class_teachers ct WHERE ct.class_id = c.class_id AND ct.teacher_id = $1))))
    ORDER BY LENGTH(s.grade::text), s.grade::text, s.name
  `,
  // Office inboxes that belong to an account in the school, for the sender line. $1 school, $2 lower-cased emails
  selectUserNamesByEmail: `
    SELECT LOWER(email) AS email, ${PERSON_NAME('users')} AS name
    FROM users WHERE school = $1 AND LOWER(email) = ANY($2::text[])
  `,
  // ── Student feed (T12 reuses it for the parent lens with the parent as reader) ──
  // $1 student_id, $2 school, $3 school_year_id, $4 class_id|null, $5 reader user_id, $6 limit
  listStudentAnnouncements: `
    SELECT ${BASE_COLUMNS},
           (r.user_id IS NOT NULL) AS read, k.acked_at
    ${BASE_FROM}
    LEFT JOIN announcement_reads r ON r.announcement_id = a.announcement_id AND r.user_id = $5
    LEFT JOIN announcement_acks k ON k.announcement_id = a.announcement_id AND k.user_id = $5
    WHERE a.school = $2 AND a.deleted_at IS NULL
      AND (a.school_year_id IS NULL OR a.school_year_id = $3)
      AND ($4::uuid IS NULL OR a.class_id = $4)
      -- An archived class's posts leave with the class (as the class list hides it; T12).
      AND (cl.class_id IS NULL OR cl.archived_at IS NULL)
      AND EXISTS (SELECT 1 FROM students s WHERE s.student_id = $1 AND ${IN_AUDIENCE('s')})
    ORDER BY ${IS_PINNED} DESC, a.published_at DESC
    LIMIT $6
  `,
  // Is this student in the audience of this announcement (same rule as the feed)?
  // The caller answers 404 when not, 410 when removed. $1 announcement_id, $2 student_id, $3 school_year_id
  selectStudentAnnouncementAccess: `
    SELECT a.announcement_id, a.school, a.deleted_at,
      ((a.school_year_id IS NULL OR a.school_year_id = $3)
       AND EXISTS (SELECT 1 FROM students s WHERE s.student_id = $2 AND ${IN_AUDIENCE('s')})) AS in_audience
    FROM announcements a WHERE a.announcement_id = $1
  `,
  // Attachment metadata for a page of announcements (no paths: files open through a signed URL). $1 announcement_id[]
  selectAttachmentsForAnnouncements: `
    SELECT attachment_id, announcement_id, file_name, mime_type, size_bytes
    FROM announcement_attachments WHERE announcement_id = ANY($1::uuid[]) ORDER BY created_at, attachment_id
  `,

  // "Ask about this": is this parent + child in the audience of this (live) announcement? $1 announcement_id, $2 parent_id, $3 student_id
  selectParentAnnouncementContext: `
    SELECT a.announcement_id, a.author_id, a.scope, a.class_id, a.school, a.deleted_at,
      EXISTS (SELECT 1 FROM students s WHERE s.student_id = $3 AND ${IN_AUDIENCE('s')}) AS student_in_audience,
      EXISTS (SELECT 1 FROM parent_students ps WHERE ps.student_id = $3 AND ps.parent_id = $2) AS is_guardian
    FROM announcements a WHERE a.announcement_id = $1
  `,
};

module.exports = announcementQueries;
module.exports.IN_AUDIENCE = IN_AUDIENCE;
module.exports.GUARDIAN_EMAILS = GUARDIAN_EMAILS;
module.exports.STUDENT_AUDIENCE_COUNT = STUDENT_AUDIENCE_COUNT;
module.exports.STUDENT_SEEN_COUNT = STUDENT_SEEN_COUNT;
module.exports.STUDENT_EMAIL_JOINS = STUDENT_EMAIL_JOINS;
module.exports.STUDENT_EMAIL_GRADE_OK = STUDENT_EMAIL_GRADE_OK;
