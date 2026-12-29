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

module.exports = { addressTaken };
