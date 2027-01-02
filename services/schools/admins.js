// services/schools/admins.js
//
// A school's administrators as the platform owner manages them from Observe →
// Schools: who has joined, who is still invited, and inviting, re-sending or
// revoking an invitation. An invited admin is an ADMIN account with the
// unusable password '!' and a 7-day link (services/invites/sendInvite.js), the
// same as an admin inviting another admin from Admin Panel → Users, except
// that the email says SchoolMule invited them and replies reach SchoolMule.
// A school can have any number of administrators.

const db = require('../../config/database');
const adminUserQueries = require('../../queries/adminUser.queries');
const { ownerEmails } = require('../../middleware/requirePlatformOwner');
const { sendInvite } = require('../invites/sendInvite');
const { addressTaken } = require('../account/addressTaken');
const { SchoolError, getSchoolRow } = require('./schools');
const { assertNotLastAdmin } = require('./lastAdmin');

const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const HONORIFICS = ['Mr.', 'Ms.', 'Mrs.', 'Dr.'];

// Not in yet: still the invitation's '!', and never signed in. The founder of a
// school that made itself signs in before they choose a password.
const PENDING = "(u.password = '!' AND u.last_login_at IS NULL)";

const selectAdmins = `
  SELECT u.user_id, u.honorific, u.first_name, u.last_name, u.email, u.created_at, u.last_login_at,
         ${PENDING} AS pending,
         (SELECT max(t.expires_at) FROM password_reset_tokens t WHERE t.user_id = u.user_id) AS invite_expires_at
  FROM users u
  WHERE u.school::text = $1 AND u.role = 'ADMIN' AND NOT u.is_archived
  ORDER BY ${PENDING} DESC, u.created_at
`;

const isOwner = (email) => ownerEmails().includes(String(email || '').toLowerCase());

const toAdmin = (r) => ({
  userId: r.user_id,
  honorific: r.honorific,
  firstName: r.first_name,
  lastName: r.last_name,
  email: r.email,
  status: r.pending ? 'PENDING' : 'ACTIVE',
  isPlatformOwner: isOwner(r.email),
  invitedAt: r.created_at,
  inviteExpiresAt: r.pending ? r.invite_expires_at : null,
  lastLoginAt: r.last_login_at,
});

async function requireSchool(code) {
  const row = await getSchoolRow(code);
  if (!row) throw new SchoolError(404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");
  return row;
}

async function listAdmins(code) {
  await requireSchool(code);
  const { rows } = await db.query(selectAdmins, [code]);
  return rows.map(toAdmin);
}

function readAdminInput(body) {
  const firstName = typeof body?.firstName === 'string' ? body.firstName.trim() : '';
  const lastName = typeof body?.lastName === 'string' ? body.lastName.trim() : '';
  const email = typeof body?.email === 'string' ? body.email.trim().toLowerCase() : '';
  const honorific = body?.honorific || null;
  if (!firstName || !lastName) throw new SchoolError(400, 'BAD_INPUT', 'Enter the first and last name.');
  if (firstName.length > 80 || lastName.length > 80) throw new SchoolError(400, 'BAD_INPUT', 'That name is too long.');
  if (!EMAIL_RE.test(email) || email.length > 254) throw new SchoolError(400, 'BAD_EMAIL', 'Enter a valid email address.');
  if (honorific !== null && !HONORIFICS.includes(honorific)) throw new SchoolError(400, 'BAD_INPUT', 'Choose Mr., Ms., Mrs., Dr. or no title.');
  return { firstName, lastName, email, honorific };
}

/**
 * Create an ADMIN account at school `code` and email its invitation.
 * -> { admin, inviteSent }. The account exists even when the email fails.
 */
async function inviteAdmin(code, body) {
  await requireSchool(code);
  const input = readAdminInput(body);
  const taken = () => new SchoolError(409, 'EMAIL_TAKEN', 'An account with this email already exists. Each email belongs to one school.');
  if (await addressTaken(input.email)) throw taken();
  let created;
  try {
    const { rows } = await db.query(adminUserQueries.insertInvitedUser, [
      input.email, `${input.firstName} ${input.lastName}`, input.firstName, input.lastName, code, 'ADMIN', null, input.honorific,
    ]);
    created = rows[0];
  } catch (error) {
    if (error.code === '23505') throw taken();
    throw error;
  }
  let inviteSent = true;
  try {
    await sendInvite({ user: created, fromPlatform: true });
  } catch {
    inviteSent = false;
  }
  const { rows } = await db.query(`${selectAdmins.replace('ORDER BY', 'AND u.user_id = $2 ORDER BY')}`, [code, created.user_id]);
  return { admin: toAdmin(rows[0]), inviteSent };
}

async function adminAt(code, userId) {
  const { rows } = await db.query(`${selectAdmins.replace('ORDER BY', 'AND u.user_id::text = $2 ORDER BY')}`, [code, String(userId)]);
  if (!rows[0]) throw new SchoolError(404, 'ADMIN_NOT_FOUND', "That administrator isn't at this school.");
  return rows[0];
}

const assertPending = (row) => {
  if (!row.pending) throw new SchoolError(409, 'ALREADY_JOINED', 'This administrator has already joined.');
};

/** Email a pending admin a new link; their earlier links stop working. */
async function resendAdminInvite(code, userId) {
  await requireSchool(code);
  const row = await adminAt(code, userId);
  assertPending(row);
  await db.query(adminUserQueries.deleteTokensForUser, [row.user_id]);
  await sendInvite({
    user: { user_id: row.user_id, email: row.email, first_name: row.first_name, school: code, role: 'ADMIN' },
    fromPlatform: true,
  });
  return toAdmin(row);
}

// School records that cascade from users (ON DELETE CASCADE in production):
// an invited account the office already gave classes, children, meetings or a
// schedule is archived, never deleted, so withdrawing the invite can't take
// them with it.
const HAS_SCHOOL_RECORDS = `
  SELECT EXISTS (SELECT 1 FROM classes WHERE teacher_id = $1)
      OR EXISTS (SELECT 1 FROM class_teachers WHERE teacher_id = $1)
      OR EXISTS (SELECT 1 FROM parent_students WHERE parent_id = $1)
      OR EXISTS (SELECT 1 FROM ptm_teachers WHERE teacher_id = $1)
      OR EXISTS (SELECT 1 FROM staff_work_schedules WHERE user_id = $1)
      OR EXISTS (SELECT 1 FROM teacher_attendance WHERE teacher_id = $1)
      OR EXISTS (SELECT 1 FROM student_views WHERE owner_user_id = $1) AS has
`;

/**
 * Withdraw an invitation nobody has taken up: the account goes with it. An
 * account with school records, or one something else points at, is archived
 * instead. A school that made itself never loses its only admin this way.
 */
async function revokeAdminInvite(code, userId) {
  await requireSchool(code);
  const row = await adminAt(code, userId);
  const archive = (client) =>
    client.query('UPDATE users SET is_archived = true, archived_at = NOW() WHERE user_id = $1', [row.user_id]);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await assertNotLastAdmin(client, row.user_id);
    assertPending(row);
    await client.query('SELECT 1 FROM users WHERE user_id = $1 FOR UPDATE', [row.user_id]);
    await client.query('DELETE FROM password_reset_tokens WHERE user_id = $1', [row.user_id]);
    const { rows: [records] } = await client.query(HAS_SCHOOL_RECORDS, [row.user_id]);
    if (records.has) {
      await archive(client);
    } else {
      await client.query('SAVEPOINT revoke');
      try {
        await client.query("DELETE FROM users WHERE user_id = $1 AND password = '!' AND last_login_at IS NULL", [row.user_id]);
      } catch (error) {
        if (error.code !== '23503') throw error;
        await client.query('ROLLBACK TO SAVEPOINT revoke');
        await archive(client);
      }
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  return toAdmin(row);
}

module.exports = { listAdmins, inviteAdmin, resendAdminInvite, revokeAdminInvite, readAdminInput };
