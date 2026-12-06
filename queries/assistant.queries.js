// queries/assistant.queries.js
// Muley, the assistant: settings, conversations and messages
// (database/migrations/assistant_core_migration.sql).

module.exports = {
  // ── Settings ────────────────────────────────────────────────
  // Every school with its switches (null where it has no row, i.e. off) and
  // the last 30 days of use, for the platform owner's Muley page.
  selectSchoolsWithSettings: `
    SELECT sc.school_code::text AS school, sc.name,
           st.enabled, st.role_teacher, st.role_admin, st.role_parent, st.allow_writes, st.allow_outward,
           st.self_serve, st.transcript_retention_days, st.updated_at,
           (SELECT count(*)::int FROM assistant_conversations c
             WHERE c.school::text = sc.school_code::text AND c.last_message_at > NOW() - INTERVAL '30 days') AS conversations_30d,
           (SELECT count(DISTINCT c.user_id)::int FROM assistant_conversations c
             WHERE c.school::text = sc.school_code::text AND c.last_message_at > NOW() - INTERVAL '30 days') AS people_30d,
           (SELECT count(*)::int FROM assistant_actions a
             WHERE a.school::text = sc.school_code::text AND a.applied_at > NOW() - INTERVAL '30 days') AS changes_saved_30d
    FROM schools sc
    LEFT JOIN ai_assistant_settings st ON st.school::text = sc.school_code::text
    ORDER BY sc.name
  `,

  // The school's changes prepared through Muley, newest first, with who
  // prepared, saved and undid each. $2 a status or null, $3 a kind or null,
  // $4 "before this time" for the next page, $5 how many.
  selectSchoolLog: `
    SELECT a.action_id, a.kind, a.status, a.title, a.preview, a.result, a.error_message,
           a.created_at, a.applied_at, a.undone_at, a.expires_at,
           COALESCE(NULLIF(TRIM(CONCAT_WS(' ', u.first_name, u.last_name)), ''), u.username) AS person_name,
           c.view AS person_view,
           COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ap.first_name, ap.last_name)), ''), ap.username) AS applied_by_name,
           COALESCE(NULLIF(TRIM(CONCAT_WS(' ', ud.first_name, ud.last_name)), ''), ud.username) AS undone_by_name
    FROM assistant_actions a
    JOIN users u ON u.user_id = a.user_id
    LEFT JOIN assistant_conversations c ON c.conversation_id = a.conversation_id
    LEFT JOIN users ap ON ap.user_id = a.applied_by
    LEFT JOIN users ud ON ud.user_id = a.undone_by
    WHERE a.school::text = $1
      AND ($2::text IS NULL OR a.status = $2)
      AND ($3::text IS NULL OR a.kind = $3)
      AND ($4::timestamptz IS NULL OR a.created_at < $4)
    ORDER BY a.created_at DESC
    LIMIT $5
  `,

  selectSettings: `
    SELECT school, enabled, role_teacher, role_admin, role_parent, allow_writes, allow_outward,
           self_serve, transcript_retention_days, updated_at
    FROM ai_assistant_settings
    WHERE school = $1
  `,

  // $1 school, $2..$8 the switches, $9 retention days, $10 who
  upsertSettings: `
    INSERT INTO ai_assistant_settings (
      school, enabled, role_teacher, role_admin, role_parent, allow_writes, allow_outward,
      self_serve, transcript_retention_days, updated_by
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
    ON CONFLICT (school) DO UPDATE SET
      enabled = EXCLUDED.enabled,
      role_teacher = EXCLUDED.role_teacher,
      role_admin = EXCLUDED.role_admin,
      role_parent = EXCLUDED.role_parent,
      allow_writes = EXCLUDED.allow_writes,
      allow_outward = EXCLUDED.allow_outward,
      self_serve = EXCLUDED.self_serve,
      transcript_retention_days = EXCLUDED.transcript_retention_days,
      updated_by = EXCLUDED.updated_by,
      updated_at = NOW()
    RETURNING school, enabled, role_teacher, role_admin, role_parent, allow_writes, allow_outward,
              self_serve, transcript_retention_days, updated_at
  `,

  // ── The platform owner reads every conversation (Observe → Muley) ──
  // $1 school or null, $2 view or null, $3 a LIKE pattern for the person's
  // name or email (escaped) or null, $4/$5 the page's cursor (the last row's
  // last_message_at as text, at full precision, and its id) or null, $6 limit.
  selectAllConversations: `
    SELECT c.conversation_id, c.school::text AS school, sc.name AS school_name, c.view, c.title,
           c.created_at, c.last_message_at, c.last_message_at::text AS cursor_at,
           u.user_id, u.first_name, u.last_name, u.username, u.email,
           m.questions, m.tokens,
           (SELECT count(*)::int FROM assistant_actions a
             WHERE a.conversation_id = c.conversation_id AND a.status IN ('applied', 'undoing', 'undone')) AS changes_saved
    FROM assistant_conversations c
    JOIN users u ON u.user_id = c.user_id
    LEFT JOIN schools sc ON sc.school_code::text = c.school::text
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE role = 'user')::int AS questions,
             COALESCE(sum(COALESCE(input_tokens, 0) + COALESCE(output_tokens, 0)), 0)::int AS tokens
      FROM assistant_messages WHERE conversation_id = c.conversation_id
    ) m
    WHERE ($1::text IS NULL OR c.school::text = $1)
      AND ($2::text IS NULL OR c.view = $2)
      AND ($3::text IS NULL OR concat_ws(' ', u.first_name, u.last_name, u.username, u.email) ILIKE $3)
      AND ($4::timestamptz IS NULL OR (c.last_message_at, c.conversation_id) < ($4::timestamptz, $5::uuid))
    ORDER BY c.last_message_at DESC, c.conversation_id DESC
    LIMIT $6
  `,

  selectAnyConversation: `
    SELECT c.conversation_id, c.school::text AS school, sc.name AS school_name, c.view, c.title,
           c.created_at, c.last_message_at,
           u.user_id, u.first_name, u.last_name, u.username, u.email
    FROM assistant_conversations c
    JOIN users u ON u.user_id = c.user_id
    LEFT JOIN schools sc ON sc.school_code::text = c.school::text
    WHERE c.conversation_id = $1
  `,

  // ── Conversations ───────────────────────────────────────────
  insertConversation: `
    INSERT INTO assistant_conversations (school, user_id, view, school_year_id)
    VALUES ($1, $2, $3, $4)
    RETURNING conversation_id, school, user_id, view, school_year_id, title, refs, created_at, last_message_at
  `,

  // A conversation belongs to one person in one view at one school.
  selectConversation: `
    SELECT conversation_id, school, user_id, view, school_year_id, title, refs, created_at, last_message_at
    FROM assistant_conversations
    WHERE conversation_id = $1 AND user_id = $2 AND view = $3 AND school = $4
  `,

  selectConversations: `
    SELECT conversation_id, title, created_at, last_message_at
    FROM assistant_conversations
    WHERE user_id = $1 AND view = $2 AND school = $3
    ORDER BY last_message_at DESC
    LIMIT $4
  `,

  updateTitle: `
    UPDATE assistant_conversations SET title = $2
    WHERE conversation_id = $1 AND user_id = $3 AND view = $4 AND school = $5
    RETURNING conversation_id, title
  `,

  deleteConversation: `
    DELETE FROM assistant_conversations
    WHERE conversation_id = $1 AND user_id = $2 AND view = $3 AND school = $4
    RETURNING conversation_id
  `,

  // One turn at a time per conversation: claimed only when no turn holds it,
  // or the one that does started more than three minutes ago (it died).
  claimTurn: `
    UPDATE assistant_conversations
    SET active_turn_id = $2, active_turn_started_at = NOW()
    WHERE conversation_id = $1
      AND (active_turn_id IS NULL OR active_turn_started_at < NOW() - INTERVAL '3 minutes')
    RETURNING conversation_id
  `,

  releaseTurn: `
    UPDATE assistant_conversations
    SET active_turn_id = NULL, active_turn_started_at = NULL
    WHERE conversation_id = $1 AND active_turn_id = $2
  `,

  // After a turn: the refs it minted, the title if it has none yet, and the time.
  touchConversation: `
    UPDATE assistant_conversations
    SET refs = $2::jsonb, title = COALESCE(title, $3), last_message_at = NOW()
    WHERE conversation_id = $1
  `,

  // ── Messages ────────────────────────────────────────────────
  // seq is the next number in this conversation; the claim above means only
  // one turn appends at a time.
  insertMessage: `
    INSERT INTO assistant_messages (
      conversation_id, seq, turn_id, role, content, tool_calls, tool_call_id, tool_name,
      display, model, input_tokens, cached_input_tokens, output_tokens
    )
    SELECT $1, COALESCE(MAX(seq), 0) + 1, $2, $3, $4, $5::jsonb, $6, $7, $8::jsonb, $9, $10, $11, $12
    FROM assistant_messages
    WHERE conversation_id = $1
    RETURNING message_id, seq
  `,

  selectMessages: `
    SELECT message_id, seq, turn_id, role, content, tool_calls, tool_call_id, tool_name, display, created_at
    FROM assistant_messages
    WHERE conversation_id = $1
    ORDER BY seq
  `,

  selectFirstName: `SELECT first_name FROM users WHERE user_id = $1`,

  // The school's subject names in the year in use (the names, nothing else),
  // so Muley can match "gym" to the school's own "Physical Education".
  selectSubjects: `
    SELECT DISTINCT btrim(subject) AS subject
    FROM classes
    WHERE school = $1 AND archived_at IS NULL AND ($2::uuid IS NULL OR school_year_id = $2)
      AND subject IS NOT NULL AND btrim(subject) <> ''
    ORDER BY 1
    LIMIT 80
  `,

  // ── Actions (a change Muley prepared; nothing is written until it is applied) ──
  // $1 conversation, $2 school, $3 year, $4 user, $5 kind, $6 tier, $7 title,
  // $8 args, $9 preview, $10 before, $11 hash, $12 tool call, $13 expires
  insertAction: `
    INSERT INTO assistant_actions (
      conversation_id, school, school_year_id, user_id, kind, tier, title,
      args, preview, before_state, args_hash, tool_call_id, expires_at
    )
    VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb, $9::jsonb, $10::jsonb, $11, $12, $13)
    ON CONFLICT (conversation_id, tool_call_id) WHERE tool_call_id IS NOT NULL DO NOTHING
    RETURNING *
  `,

  // Only the person who was shown the change, at the school it was prepared for.
  selectAction: `
    SELECT * FROM assistant_actions
    WHERE action_id = $1 AND user_id = $2 AND school = $3
  `,

  selectConversationActions: `
    SELECT * FROM assistant_actions
    WHERE conversation_id = $1
    ORDER BY created_at
  `,

  // Moves an action on only from the state the caller saw: two clicks can't both apply it.
  moveAction: `
    UPDATE assistant_actions SET status = $3
    WHERE action_id = $1 AND status = $2
    RETURNING *
  `,

  markApplied: `
    UPDATE assistant_actions
    SET status = 'applied', before_applied = $2::jsonb, after_state = $3::jsonb, result = $4::jsonb,
        applied_at = NOW(), applied_by = $5, apply_key = $6, error_code = NULL, error_message = NULL
    WHERE action_id = $1 AND status = 'applying'
    RETURNING *
  `,

  markUndone: `
    UPDATE assistant_actions
    SET status = 'undone', undone_at = NOW(), undone_by = $2, undo_key = $3, result = COALESCE(result, '{}'::jsonb) || $4::jsonb
    WHERE action_id = $1 AND status = 'undoing'
    RETURNING *
  `,

  // A write that was refused: back to where it was, with the reason.
  markRefused: `
    UPDATE assistant_actions SET status = $3, error_code = $4, error_message = $5
    WHERE action_id = $1 AND status = $2
    RETURNING *
  `,
  // The AI notice (services/assistant/notice.js). $1 user_id, $2 view (STAFF|PARENT), $3 version.
  selectNoticeAcceptance: `
    SELECT 1 FROM assistant_notice_acceptances
    WHERE user_id = $1 AND view = $2 AND notice_version = $3
  `,
  insertNoticeAcceptance: `
    INSERT INTO assistant_notice_acceptances (user_id, view, notice_version)
    VALUES ($1, $2, $3)
    ON CONFLICT (user_id, view, notice_version) DO NOTHING
  `,
};
