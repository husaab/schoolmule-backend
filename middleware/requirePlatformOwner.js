// The platform owner is not a role: ADMIN is school-scoped and roles drive
// patch-note targeting. Ownership is an env allowlist checked on every
// request, so revoking it needs no token change. A "view as" preview token
// is refused even for the owner, because it carries someone else's role.
//
// The address alone is not proof. users.email is unique only as typed, so a
// second account can hold the owner's address in other capitals: guards ask
// isPlatformOwnerAccount, which names one account.

const db = require('../config/database');

function ownerEmails() {
  return String(process.env.PLATFORM_OWNER_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
}

function isPlatformOwner(email) {
  if (!email || typeof email !== 'string') return false;
  return ownerEmails().includes(email.trim().toLowerCase());
}

// $1 an owner address in lower case, $2 user_id. NULL when no account holds it.
const HOLDS_ADDRESS = `/* access:owner */
  SELECT (SELECT user_id FROM users WHERE LOWER(email) = $1
           ORDER BY created_at, user_id LIMIT 1) = $2 AS holds`;

// Every Observe request asks, so a yes is kept for a few seconds. A no never is.
const TTL_MS = 10_000;
const confirmed = new Map(); // userId -> when

/**
 * Is this account the platform owner's: an owner address, on the first account
 * created with it in any capitals? Everyone else is answered without a query.
 */
async function isPlatformOwnerAccount({ userId, email }) {
  if (!userId || !isPlatformOwner(email)) return false;
  if (Date.now() - confirmed.get(userId) < TTL_MS) return true;
  const { rows } = await db.query(HOLDS_ADDRESS, [email.trim().toLowerCase(), userId]);
  const holds = rows[0]?.holds === true;
  if (holds) confirmed.set(userId, Date.now());
  else confirmed.delete(userId);
  return holds;
}

const requirePlatformOwner = async (req, res, next) => {
  const user = req.user;
  if (!user || user.impersonator || !(await isPlatformOwnerAccount(user))) {
    return res.status(403).json({ status: 'failed', message: 'Forbidden' });
  }
  next();
};

requirePlatformOwner.isPlatformOwner = isPlatformOwner;
requirePlatformOwner.isPlatformOwnerAccount = isPlatformOwnerAccount;
requirePlatformOwner.forgetOwners = () => confirmed.clear();
requirePlatformOwner.ownerEmails = ownerEmails;

module.exports = requirePlatformOwner;
