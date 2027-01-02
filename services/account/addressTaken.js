// services/account/addressTaken.js
//
// May this address be put on an account? users.email is unique only as
// typed, while sign-in and platform ownership ignore capitals, so anything
// that puts a typed address on a staff or parent account asks here first.

const db = require('../../config/database');
const userQueries = require('../../queries/user.queries');
const { isPlatformOwner } = require('../../middleware/requirePlatformOwner');

const plain = (email) => String(email ?? '').trim().toLowerCase();

/**
 * True when the address belongs to another account, or to the platform owner,
 * in any spelling. Callers give one answer for both, so nothing says which.
 *
 * @param {string} email the address as typed
 * @param {object} [edit] when an existing account is being edited
 * @param {{ user_id: string, email: string }} [edit.account] that account as stored
 * @param {string} [edit.editorId] who is editing: only the owner may respell an owner address
 * @param {object} [client] the caller's transaction, when it has one open
 */
async function addressTaken(email, { account = null, editorId = null } = {}, client = db) {
  const ownRespelling = account !== null && account.user_id === editorId && plain(account.email) === plain(email);
  if (isPlatformOwner(plain(email)) && !ownRespelling) return true;
  const { rows } = await client.query(userQueries.selectByEmailIgnoringCase, [String(email).trim()]);
  return rows.some((r) => r.user_id !== account?.user_id);
}

const selectHolders = `SELECT user_id, LOWER(email) AS email, school::text AS school,
    (role::text IN ('ADMIN', 'TEACHER') AND NOT is_archived AND is_verified_school IS TRUE) AS works_here,
    TRIM(CONCAT_WS(' ', first_name, last_name)) AS name,
    role::text AS role, (is_archived IS TRUE OR is_verified_school IS NOT TRUE) AS closed, password = '!' AS invite_pending
  FROM users WHERE LOWER(email) = ANY($1::text[])`;

/**
 * The same question for a whole list at once, by the same rule: who holds each
 * address, in any spelling. Only for an administrator checking their own staff
 * list; a form answers one thing for all of them (addressTaken).
 *
 * @param {string[]} emails
 * @param {object} [client] the caller's transaction, when it has one open
 * @returns {Promise<Map<string, { owner: true } | { accounts: Array<{ userId: string, school: string, worksThere: boolean, role: string, closed: boolean, invitePending: boolean, name: string }> }>>} by address in lower case; a free one isn't in it
 */
async function addressHolders(emails, client = db) {
  const asked = [...new Set(emails.map(plain))];
  const holders = new Map(asked.filter(isPlatformOwner).map((email) => [email, { owner: true }]));
  const { rows } = await client.query(selectHolders, [asked]);
  for (const r of rows) {
    if (holders.get(r.email)?.owner) continue;
    holders.set(r.email, { accounts: [...(holders.get(r.email)?.accounts || []), { userId: r.user_id, school: r.school, worksThere: r.works_here, role: r.role, closed: r.closed, invitePending: r.invite_pending, name: r.name }] });
  }
  return holders;
}

module.exports = { addressTaken, addressHolders };
