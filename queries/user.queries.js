const userQueries = {
    createUser: `
     INSERT INTO users 
    (user_id, email, username, password, first_name, last_name, school, role, created_at, last_modified_at, email_token, is_verified, is_verified_school, password_set_at)
    VALUES 
      ($1, $2, $3, $4, $5, $6, $7, $8, NOW(), NOW(), $9, $10, $11, NOW())
      RETURNING *
    `,
  
    // Every account whose address matches the typed one ignoring case
    // (students' addresses are stored lowercased; older staff and parent rows
    // keep the capitals they signed up with). users.email is unique only as
    // typed, so this can return a few rows: the caller picks the exact
    // spelling and refuses to guess between the others. $1 = the typed
    // address, trimmed.
    loginUser: `
      SELECT user_id, email, username, password, first_name, last_name,
            school, role, email_token, is_verified, is_verified_school, is_archived,
            avatar, photo_path, created_at, last_modified_at,
            google_sub, apple_sub, password_set_at, last_login_at
      FROM users
      WHERE LOWER(email) = LOWER($1)
    `,

    touchLastLogin: `UPDATE users SET last_login_at = NOW() WHERE user_id = $1`,

    // The account a parent email's sign-in link names (utils/emailLoginLink),
    // with whether it is still a guardian of the link's child. Same columns as
    // loginUser. $1 user_id, $2 student_id
    selectEmailLinkUser: `
      SELECT u.user_id, u.email, u.username, u.password, u.first_name, u.last_name,
            u.school, u.role, u.email_token, u.is_verified, u.is_verified_school, u.is_archived,
            u.avatar, u.photo_path, u.created_at, u.last_modified_at,
            EXISTS (SELECT 1 FROM parent_students ps WHERE ps.parent_id = u.user_id AND ps.student_id = $2) AS linked
      FROM users u
      WHERE u.user_id = $1
    `,

    // Google sign-in candidates: the account already linked to this Google
    // account, plus every account whose email matches ignoring case (signup
    // never normalised addresses, so 'Jo@x.com' and 'jo@x.com' can coexist).
    selectForGoogleSignIn: `
      SELECT user_id, email, username, password, first_name, last_name,
            school, role, email_token, is_verified, is_verified_school, is_archived,
            google_sub, avatar, photo_path, created_at, last_modified_at
      FROM users
      WHERE google_sub = $1 OR lower(email) = lower($2)
    `,

    // First Google sign-in on an existing account. Google has verified the
    // address, which is what email verification proves. $3 is an unusable
    // password hash when the stored password can't be trusted (the invite
    // sentinel '!', or one set before the email was verified); otherwise null.
    linkGoogleAccount: `
      UPDATE users
      SET google_sub = $2,
          is_verified = true,
          password = COALESCE($3, password),
          password_set_at = CASE WHEN $3 IS NULL THEN password_set_at ELSE NULL END,
          last_modified_at = NOW()
      WHERE user_id = $1
      RETURNING user_id, email, username, password, first_name, last_name,
            school, role, email_token, is_verified, is_verified_school, is_archived,
            google_sub, avatar, photo_path, created_at, last_modified_at
    `,

    // Signup with Google: email already verified by Google, school approval
    // still pending, no email_token because there is no link to click.
    createGoogleUser: `
      INSERT INTO users
        (user_id, email, username, password, first_name, last_name, school, role,
         google_sub, is_verified, is_verified_school, created_at, last_modified_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, false, NOW(), NOW())
      RETURNING *
    `,

    // Sign in with Apple candidates: the account already linked to this Apple
    // ID, plus every account whose email matches ignoring case. $2 is null
    // when Apple sent no address (it does only on the first authorization).
    selectForAppleSignIn: `
      SELECT user_id, email, username, password, first_name, last_name,
            school, role, email_token, is_verified, is_verified_school, is_archived,
            apple_sub, avatar, photo_path, created_at, last_modified_at
      FROM users
      WHERE apple_sub = $1 OR ($2::text IS NOT NULL AND lower(email) = lower($2::text))
    `,

    // First Apple sign-in on an existing account; same rules as linkGoogleAccount.
    linkAppleAccount: `
      UPDATE users
      SET apple_sub = $2,
          is_verified = true,
          password = COALESCE($3, password),
          password_set_at = CASE WHEN $3 IS NULL THEN password_set_at ELSE NULL END,
          last_modified_at = NOW()
      WHERE user_id = $1
      RETURNING user_id, email, username, password, first_name, last_name,
            school, role, email_token, is_verified, is_verified_school, is_archived,
            apple_sub, avatar, photo_path, created_at, last_modified_at
    `,

    // Signup with Apple: Apple verified the address (possibly a private relay one).
    createAppleUser: `
      INSERT INTO users
        (user_id, email, username, password, first_name, last_name, school, role,
         apple_sub, is_verified, is_verified_school, created_at, last_modified_at)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, true, false, NOW(), NOW())
      RETURNING *
    `,

    // The caller's account for /auth/apple/connect.
    selectForAppleConnect: `
      SELECT user_id, email, password, school, role, is_archived, apple_sub
      FROM users WHERE user_id = $1
    `,

    // Apple's refresh token for this account (encrypted), kept so deleting
    // the account can revoke it (services/apple/appleTokens.js).
    setAppleRefreshToken: `
      UPDATE users SET apple_refresh_token = $2 WHERE user_id = $1
    `,
    // Account deletion (services/account/eraseAccount.js): what to clean up
    // afterwards, read under a row lock.
    selectForErase: `
      SELECT user_id, email, photo_path, apple_refresh_token FROM users WHERE user_id = $1 FOR UPDATE
    `,
    // What was only the person's, removed before the row is scrubbed. Each
    // takes $1 user_id. Queued email by address goes too (eraseQueuedEmailByAddress).
    eraseSteps: [
      'DELETE FROM push_devices WHERE user_id = $1',
      'DELETE FROM push_preferences WHERE user_id = $1',
      'DELETE FROM app_usage WHERE user_id = $1',
      "DELETE FROM push_jobs WHERE recipient_id = $1 AND status = 'pending'",
      'DELETE FROM notification_prefs WHERE user_id = $1',
      'DELETE FROM password_reset_tokens WHERE user_id = $1',
      'DELETE FROM student_views WHERE owner_user_id = $1',
      "DELETE FROM message_email_jobs WHERE recipient_id = $1 AND status = 'pending'",
      "DELETE FROM announcement_email_jobs WHERE recipient_id = $1 AND status = 'pending'",
      "DELETE FROM classroom_email_jobs WHERE recipient_id = $1 AND status = 'pending'",
      "UPDATE email_outbox SET status = 'skipped', skip_reason = 'account deleted', finished_at = NOW() WHERE recipient_user_id = $1 AND status = 'pending'",
      // A guardian leaves their children's records; the school keeps the contact on file.
      'UPDATE parent_students SET parent_id = NULL WHERE parent_id = $1',
      // A student's sign-in leaves their school record, so the school can invite them again.
      'DELETE FROM student_account_links WHERE user_id = $1',
      'DELETE FROM student_accounts WHERE user_id = $1',
      // Muley's AI notice: they read it, nothing more.
      'DELETE FROM assistant_notice_acceptances WHERE user_id = $1',
    ],
    // $1 the account's address (rows queued before it had an account).
    eraseQueuedEmailByAddress: `
      UPDATE email_outbox SET status = 'skipped', skip_reason = 'account deleted', finished_at = NOW()
      WHERE lower(recipient_email) = lower($1) AND status = 'pending'
    `,

    // Everything that identifies or reaches the person, scrubbed; archived so
    // every session ends. The address is unique and on the reserved .invalid
    // domain, so it can never sign in or be mailed. $2 an unusable password hash.
    eraseUser: `
      UPDATE users SET
        email = 'deleted-' || user_id::text || '@deleted.schoolmule.invalid',
        username = 'Deleted user', first_name = 'Deleted', last_name = 'user',
        password = $2, password_set_at = NULL, email_token = NULL, school_token = NULL,
        google_sub = NULL, apple_sub = NULL, apple_refresh_token = NULL,
        avatar = NULL, photo_path = NULL, honorific = NULL, staff_title = NULL,
        is_archived = TRUE, archived_at = COALESCE(archived_at, NOW()), archived_by = user_id,
        last_modified_at = NOW()
      WHERE user_id = $1
    `,

    // A signed-in account connects its Apple ID (Apple hid the email, so
    // sign-in couldn't match it). Never moves an Apple ID off another account.
    connectAppleId: `
      UPDATE users SET apple_sub = $2, last_modified_at = NOW()
      WHERE user_id = $1 AND (apple_sub IS NULL OR apple_sub = $2)
        AND NOT EXISTS (SELECT 1 FROM users o WHERE o.apple_sub = $2 AND o.user_id <> $1)
      RETURNING user_id
    `,

    selectById: `
      SELECT user_id, email, username, password, first_name, last_name, school, role, email_token, is_verified, is_verified_school, is_archived, avatar, photo_path, staff_role_id, created_at, last_modified_at
      FROM users 
      WHERE user_id = $1
    `,
      
    selectByEmail: `
      SELECT user_id, email, username, first_name, last_name, school, role, email_token, is_verified, created_at, last_modified_at
      FROM users
      WHERE email = $1
    `,

    // "Forgot password": the same case-insensitive match as loginUser.
    // $1 = the typed address, trimmed.
    selectByEmailIgnoringCase: `
      SELECT user_id, email, username, first_name, last_name, school, role, email_token, is_verified, is_archived, created_at, last_modified_at,
             (password = '!') AS invite_pending
      FROM users
      WHERE LOWER(email) = LOWER($1)
    `,
  
    selectAllUsers: `
      SELECT user_id, email, username, first_name, last_name, school, role, email_token, is_verified, created_at, last_modified_at
      FROM users
    `,
  
    // A new address ends every invite and reset link: they were sent to the old one.
    updateUserById: `
      WITH old_links AS (
        DELETE FROM password_reset_tokens t USING users u
        WHERE t.user_id = $7 AND u.user_id = t.user_id AND u.email <> $1::text
      )
      UPDATE users 
      SET email = $1,
          username = $2,
          first_name = $3,
          last_name = $4,
          school = $5,
          role = $6,
          last_modified_at = NOW()
      WHERE user_id = $7
      RETURNING *
    `,
  
    countLeadClasses: `
      SELECT COUNT(*)::int AS count FROM classes WHERE teacher_id = $1
    `,

    deleteUser: `
      DELETE FROM users 
      WHERE user_id = $1
    `,
  
    updatePassword: `
      UPDATE users 
      SET password = $1,
          password_set_at = NOW(),
          last_modified_at = NOW()
      WHERE user_id = $2
      RETURNING *
    `,

    // The token is kept after use so a second click (or a mail scanner's
    // prefetch) finds the account already verified instead of an unknown
    // token. Guarded on is_verified = false so only one request wins.
    verifyEmailToken: `
      UPDATE users 
      SET is_verified = true
      WHERE email_token = $1 AND is_verified = false
      RETURNING user_id, email, username, is_verified, school
    `,

    selectByEmailToken: `
      SELECT user_id, email, username, is_verified, school
      FROM users
      WHERE email_token = $1
    `,

    // Admins skip both checks at login; persist that so /me and the JWT agree.
    markAdminVerified: `
      UPDATE users
      SET is_verified = true, is_verified_school = true, last_modified_at = NOW()
      WHERE user_id = $1 AND role = 'ADMIN'
        AND (is_verified = false OR is_verified_school = false)
    `,

    getPendingSchoolApprovals: `
      SELECT user_id, email, username, first_name, last_name, role, school, created_at
      FROM users
      WHERE is_verified = true AND is_verified_school = false AND is_archived = false AND school = $1
    `,

    resendSchoolApprovalEmail: `
      SELECT user_id, email, username, first_name
      FROM users
      WHERE user_id = $1 AND school = $2 AND is_verified = true AND is_verified_school = false
    `,

      selectUsersBySchool: `
        SELECT
          user_id, email, username, first_name, last_name,
          school, role, email_token, is_verified, created_at, last_modified_at
        FROM users
        WHERE school = $1
          AND is_archived = false
        ORDER BY last_name, first_name
      `,

      selectParentsBySchool: `
        SELECT user_id, first_name, last_name, email
          FROM users
        WHERE school = $1
          AND role   = 'PARENT'
      `
  };
  
module.exports = userQueries;
  