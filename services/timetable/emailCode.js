// The free workspace's 6-digit email code: no password, no SchoolMule account.
//
//   sendCode({ email, ip })    a new code for the email, emailed through the
//                              shared Resend helper, then stored in place of
//                              any code it had (a failed send changes nothing).
//                              Every email gets one, known or not, so nobody
//                              can learn from it who has a workspace.
//   checkCode({ email, code }) counts one try, then compares:
//                              { ok: true, id, codeHash } or { ok: false, reason }
//                              with reason 'wrong', 'expired' or 'locked'.
//   consumeCode(client, { id, codeHash })  deletes the code once it has opened
//                              a workspace (inside that transaction).
//
// A code is 6 digits from crypto.randomInt, works for CODE_TTL_MINUTES and
// allows CODE_MAX_ATTEMPTS tries, right or wrong. Only an HMAC of it is
// stored, keyed with TIMETABLE_CODE_PEPPER (32 characters or more; or, when that isn't set, a key
// derived from JWT_SECRET for this one purpose), so a copy of the table can't
// be checked against the million possible codes. Hashes are compared in
// constant time. The code, the token and the email are never logged: logs
// carry emailKey(email), a keyed hash.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const { getResend, sendOrThrow } = require('../../utils/emailUtils');
const { platformSender } = require('../email/senderIdentity');
const { withTimeout } = require('../observe/alerts/withTimeout');
const { codeEmail } = require('../../templates/timetableEmails');
const { CODE_TTL_MINUTES, CODE_MAX_ATTEMPTS } = require('../../config/timetableLimits');

const SEND_TIMEOUT_MS = 15 * 1000;
const MAX_EMAIL_LENGTH = 254;
// One address, plain characters only: no comma, semicolon, angle bracket,
// quote or space that a mail API could read as a second recipient or a name.
const EMAIL_RE = /^[\p{L}\p{N}.!#$%&'*+/=?^_`{|}~-]+@[\p{L}\p{N}-]+(\.[\p{L}\p{N}-]+)+$/u;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;

class CodeNotSent extends Error {
  constructor() {
    super('The code email was not sent');
    this.name = 'CodeNotSent';
  }
}

/** The email trimmed and lowercased, or null when it isn't one. */
function normalizeEmail(raw) {
  if (typeof raw !== 'string') return null;
  const email = raw.trim().toLowerCase();
  if (!email || email.length > MAX_EMAIL_LENGTH || CONTROL_RE.test(email) || !EMAIL_RE.test(email)) return null;
  return email;
}

const MIN_PEPPER_CHARS = 32;

const secret = () => {
  const pepper = process.env.TIMETABLE_CODE_PEPPER;
  if (pepper) {
    // A short pepper is a mistake in the config: say so, never what it is.
    if (pepper.length < MIN_PEPPER_CHARS) {
      throw new Error(`TIMETABLE_CODE_PEPPER must be at least ${MIN_PEPPER_CHARS} characters. Set a longer random value, or unset it.`);
    }
    return pepper;
  }
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) throw new Error('TIMETABLE_CODE_PEPPER or JWT_SECRET must be set');
  return crypto.createHmac('sha256', jwtSecret).update('timetable-email-code').digest('base64url');
};

const hmac = (value) => crypto.createHmac('sha256', secret()).update(value).digest('hex');

/** 6 digits, leading zeros kept. */
const newCode = () => String(crypto.randomInt(0, 1000000)).padStart(6, '0');

/** The stored form of a code: bound to its email, keyed with the server's secret. */
const hashCode = (email, code) => hmac(`code\n${email}\n${code}`);

/** Constant-time comparison of two hex hashes. */
function sameHash(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  if (x.length !== y.length) return false;
  return crypto.timingSafeEqual(x, y);
}

/** Stands for an email in rate limit keys and log lines; null when it isn't an email. */
function emailKey(raw) {
  const email = normalizeEmail(raw);
  return email ? hmac(`email\n${email}`).slice(0, 32) : null;
}

// One live code per email: a new request replaces the old one and its tries.
const UPSERT_CODE_SQL = `
  INSERT INTO timetable_email_codes (email, code_hash, attempts, expires_at, created_ip)
  VALUES ($1, $2, 0, now() + make_interval(mins => $3::int), $4::inet)
  ON CONFLICT (email) DO UPDATE
    SET code_hash  = EXCLUDED.code_hash,
        attempts   = 0,
        expires_at = EXCLUDED.expires_at,
        created_ip = EXCLUDED.created_ip,
        created_at = now()`;

// Codes that ran out a day ago are no use to anyone (and hold an address).
// Cleared at most once a minute, in the background of a code request.
const CLEANUP_SQL = `DELETE FROM timetable_email_codes WHERE expires_at < now() - interval '1 day'`;
const CLEANUP_EVERY_MS = 60 * 1000;
let lastCleanup = 0;

function cleanupSometimes() {
  const now = Date.now();
  if (now - lastCleanup < CLEANUP_EVERY_MS) return;
  lastCleanup = now;
  Promise.resolve()
    .then(() => db.query(CLEANUP_SQL))
    .catch((err) => logger.warn({ err }, 'Clearing old timetable codes failed'));
}

// A try counts before the comparison, so 5 tries are 5 tries even when they race.
const ATTEMPT_SQL = `
  UPDATE timetable_email_codes
     SET attempts = attempts + 1
   WHERE email = $1 AND expires_at > now() AND attempts < $2
  RETURNING id, code_hash`;

const STATE_SQL = `
  SELECT attempts, expires_at <= now() AS expired
    FROM timetable_email_codes
   WHERE email = $1`;

const CONSUME_SQL = `DELETE FROM timetable_email_codes WHERE id = $1 AND code_hash = $2`;

/** An error's words with the address taken out, for the log. */
const scrub = (text, email) => String(text || '').split(email).join('[email]');

/**
 * Make, email and then store a new code. Resolves { sent: true }; throws
 * CodeNotSent when the email couldn't be sent (the caller says so plainly).
 * The code is stored only once its email went out, so a resend that fails
 * leaves the code the person already has working.
 */
async function sendCode({ email: raw, ip }) {
  const email = normalizeEmail(raw);
  if (!email) throw new Error('Not an email address');
  const code = newCode();
  const codeHash = hashCode(email, code);

  const { subject, html, text } = codeEmail({ code });
  try {
    await withTimeout(sendOrThrow(getResend(), { ...platformSender('verify'), to: email, subject, html, text }), SEND_TIMEOUT_MS);
  } catch (err) {
    logger.error(
      { emailKey: emailKey(email), errName: err && err.name, errMessage: scrub(err && err.message, email), resend: err && err.resend && err.resend.name },
      'The timetable code email failed',
    );
    throw new CodeNotSent();
  }
  await db.query(UPSERT_CODE_SQL, [email, codeHash, CODE_TTL_MINUTES, ip || null]);
  cleanupSometimes();
  return { sent: true };
}

/** Count one try at the email's code, then compare it. */
async function checkCode({ email, code }) {
  const { rows } = await db.query(ATTEMPT_SQL, [email, CODE_MAX_ATTEMPTS]);
  if (rows.length) {
    const codeHash = hashCode(email, String(code));
    return sameHash(rows[0].code_hash, codeHash) ? { ok: true, id: rows[0].id, codeHash } : { ok: false, reason: 'wrong' };
  }
  const state = (await db.query(STATE_SQL, [email])).rows[0];
  if (!state) return { ok: false, reason: 'wrong' };
  if (state.expired) return { ok: false, reason: 'expired' };
  if (state.attempts >= CODE_MAX_ATTEMPTS) return { ok: false, reason: 'locked' };
  return { ok: false, reason: 'wrong' };
}

/** Delete the code that was just checked; false when another request used it first. */
async function consumeCode(client, { id, codeHash }) {
  const { rowCount } = await client.query(CONSUME_SQL, [id, codeHash]);
  return rowCount === 1;
}

/** Test hook: let the next code request clear old codes again. */
function _resetCleanupClock() {
  lastCleanup = 0;
}

module.exports = {
  normalizeEmail, newCode, hashCode, sameHash, emailKey, codeEmail,
  sendCode, checkCode, consumeCode, CodeNotSent, _resetCleanupClock,
};
