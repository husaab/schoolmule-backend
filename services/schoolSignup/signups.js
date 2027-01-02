// services/schoolSignup/signups.js
//
// school_signups: one row for each person starting a school on /start, from
// "email me a code" to the school it became. The row holds the proof that the
// address is theirs, and every sign-up limit is counted from these rows, in
// Postgres. Nothing here makes an account or a school (that is create.js).
//
// A code is 6 digits, so guessing is held off by counting: 5 tries for each
// code (counted in the same statement that checks it, so guesses sent at once
// can't slip past), 3 codes an hour for each address, and a ceiling for the
// whole platform each day. Only an HMAC of the code is stored.
//
// An address that already has an account gets an email that says so, and no
// code. Its row (has_account) holds the hash of something nobody will ever
// type, so guessing at it goes exactly as it does for any other address: from
// outside, the two can't be told apart.

const crypto = require('crypto');
const db = require('../../config/database');
const userQueries = require('../../queries/user.queries');
const { isPlatformOwner } = require('../../middleware/requirePlatformOwner');
const { keyFor, readTicket } = require('./ticket');
const { queue } = require('./queue');
const rules = require('./rules');

/**
 * A refusal the person can act on. `data` goes out beside the code and message;
 * `platformLimit` marks one of the day's limits for everyone, which the owner hears about.
 */
class SignupError extends Error {
  constructor(status, code, message, { data = null, platformLimit = false } = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
    this.platformLimit = platformLimit;
  }
}

const tooMany = (message, more) => new SignupError(429, 'TOO_MANY', message, more);
const networkFull = () => tooMany('Too many sign-ups from this network today. Try again tomorrow, or book a demo.');
const codeExpired = () => new SignupError(400, 'CODE_EXPIRED', 'That code no longer works. Send a new one.');
const ticketExpired = () => new SignupError(400, 'TICKET_EXPIRED', 'Confirm your email again to carry on.');
const schoolReady = () => new SignupError(409, 'SCHOOL_READY_SIGN_IN', 'Your school is ready. Check your email to sign in.');
const accountExists = () => new SignupError(409, 'ACCOUNT_EXISTS', 'You already have a SchoolMule account. Sign in instead.');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// "A day" is a Toronto day, like the rest of the backend: "try again tomorrow" means it.
const TODAY = "date_trunc('day', NOW() AT TIME ZONE 'America/Toronto') AT TIME ZONE 'America/Toronto'";

/** What is stored of a code. Tied to its sign-up, so equal codes have different hashes. */
const hashCode = (signupId, code) =>
  crypto.createHmac('sha256', keyFor('school-signup-code')).update(`${signupId}:${code}`).digest('hex');

const inTurn = queue();

// Every count and the row it allows happen under one lock, so two requests at
// once can't both take the last place. Nothing slow runs inside, and a stalled
// one gives up rather than hold the line.
const counted = (fn) => inTurn(async () => {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query("SET LOCAL statement_timeout = '10s'; SET LOCAL lock_timeout = '5s'");
    await client.query("SELECT pg_advisory_xact_lock(hashtext('school-signup:counts'))");
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
});

// Emails are counted whether they carried a code or not, so a refusal never
// tells whether the address has an account. A row is reused for an hour at
// most, so two days of rows hold everything sent today or in the last hour.
const selectSent = `
  SELECT COALESCE(sum(code_sends) FILTER (WHERE email = $1 AND last_sent_at > NOW() - interval '1 hour'), 0)::int AS address_hour,
         COALESCE(bool_or(email = $1 AND last_sent_at > NOW() - make_interval(secs => $2)), false) AS just_sent,
         COALESCE(sum(code_sends) FILTER (WHERE email = $1 AND last_sent_at >= ${TODAY}), 0)::int AS address_day,
         COALESCE(sum(code_sends) FILTER (WHERE ip = $3 AND last_sent_at >= ${TODAY}), 0)::int AS network_day,
         COALESCE(sum(code_sends) FILTER (WHERE last_sent_at >= ${TODAY}), 0)::int AS platform_day
  FROM school_signups
  WHERE created_at > NOW() - interval '2 days'
`;
// Only for the same network: someone else who types this address gets a row of
// their own, and can't spend this one's tries, replace its code or change its name.
const selectReusable = `
  SELECT signup_id FROM school_signups
  WHERE email = $1 AND ip = $2 AND method = 'code' AND verified_at IS NULL AND completed_at IS NULL
    AND created_at > NOW() - interval '1 hour'
  ORDER BY created_at DESC LIMIT 1
  FOR UPDATE
`;
const saveCode = `
  INSERT INTO school_signups
    (signup_id, email, full_name, method, code_hash, code_expires_at, code_sends, last_sent_at, has_account, ip, user_agent)
  VALUES ($1, $2, $3, 'code', $4, NOW() + make_interval(mins => $5), 1, NOW(), $6, $7, $8)
  ON CONFLICT (signup_id) DO UPDATE SET
    full_name = EXCLUDED.full_name, code_hash = EXCLUDED.code_hash, code_expires_at = EXCLUDED.code_expires_at,
    code_attempts = 0, code_sends = school_signups.code_sends + 1, last_sent_at = NOW(), has_account = EXCLUDED.has_account
`;

async function assertNetworkHasRoom(client, network) {
  const { rows: [{ n }] } = await client.query(
    `SELECT count(*)::int AS n FROM school_signups WHERE ip = $1 AND created_at >= ${TODAY}`, [network]);
  if (n >= rules.MAX_SIGNUPS_PER_IP_PER_DAY) throw networkFull();
}

/**
 * Whether an account has this address, in any spelling, or this Google account.
 * A platform owner's address always counts as taken, even while no account has
 * it: whoever holds it runs SchoolMule, so it never gets an account here.
 */
async function hasAccount(client, { email, googleSub = null }) {
  if (isPlatformOwner(email)) return true;
  const { rows } = await client.query(userQueries.selectForGoogleSignIn, [googleSub, email]);
  return rows.length > 0;
}

/**
 * Open (or reopen) the sign-up for an address and make its code.
 * @param {{ fullName: string, email: string, network: string|null, userAgent: string|null }} who `email` in lower case
 * @returns {Promise<{ signupId: string, code: string|null }>} the code to email, or null when the
 *   address has an account and should be told that instead
 */
const startWithCode = ({ fullName, email, network, userAgent }) => counted(async (client) => {
  const { rows: [sent] } = await client.query(selectSent, [email, rules.RESEND_WAIT_SECONDS, network]);
  if (sent.just_sent) throw tooMany('We just sent you an email. Wait a minute before asking for another.');
  if (sent.address_day >= rules.MAX_SENDS_PER_EMAIL_PER_DAY) {
    throw tooMany('Too many codes for this address today. Try again tomorrow, or continue with Google.');
  }
  if (sent.address_hour >= rules.MAX_SENDS_PER_EMAIL_PER_HOUR) {
    throw tooMany('Too many codes for this address. Try again in an hour.');
  }
  if (sent.network_day >= rules.MAX_SENDS_PER_IP_PER_DAY) throw networkFull();
  if (sent.platform_day >= rules.maxCodesPerDay()) {
    throw tooMany("We can't send any more codes today. Try again tomorrow, or continue with Google.", { platformLimit: true });
  }
  const { rows: [reusable] } = await client.query(selectReusable, [email, network]);
  if (!reusable) await assertNetworkHasRoom(client, network);

  const signupId = reusable ? reusable.signup_id : crypto.randomUUID();
  const taken = await hasAccount(client, { email });
  const code = taken ? null : String(crypto.randomInt(1_000_000)).padStart(6, '0');
  await client.query(saveCode, [
    signupId, email, fullName, hashCode(signupId, code ?? crypto.randomUUID()), rules.CODE_TTL_MINUTES, taken, network, userAgent,
  ]);
  return { signupId, code };
});

// The try is counted, checked and spent in one statement: Postgres runs
// updates of one row one after the other, and each sees the count the last
// one left. An address with an account is never proved this way.
const RIGHT = 'code_hash = $2 AND NOT has_account';
const checkCode = `
  UPDATE school_signups
  SET code_attempts = code_attempts + 1,
      verified_at = CASE WHEN ${RIGHT} THEN NOW() END,
      code_expires_at = CASE WHEN ${RIGHT} THEN NULL ELSE code_expires_at END,
      code_hash = CASE WHEN ${RIGHT} THEN NULL ELSE code_hash END
  WHERE signup_id = $1 AND code_hash IS NOT NULL AND verified_at IS NULL AND completed_at IS NULL
    AND code_expires_at > NOW() AND code_attempts < $3
  RETURNING verified_at IS NOT NULL AS proven, code_attempts, signup_id, email, full_name
`;

/** The sign-up whose address this code proves. Works once. */
async function proveCode({ signupId, code }) {
  if (typeof signupId !== 'string' || !UUID_RE.test(signupId)) throw codeExpired();
  const id = signupId.toLowerCase();
  const typed = typeof code === 'string' ? code.replace(/\s/g, '') : '';
  const { rows: [row] } = await db.query(checkCode, [id, hashCode(id, typed), rules.CODE_MAX_ATTEMPTS]);
  if (!row) throw codeExpired();
  if (!row.proven) {
    throw new SignupError(400, 'CODE_WRONG', "That code isn't right. Check the email and try again.", {
      data: { attemptsLeft: rules.CODE_MAX_ATTEMPTS - row.code_attempts },
    });
  }
  return row;
}

/** A sign-up for an address Google vouches for: proved from the start. */
const startWithGoogle = ({ fullName, email, googleSub, network, userAgent }) => counted(async (client) => {
  // Google has just proved whose address it is, so saying it has an account tells nobody else.
  if (await hasAccount(client, { email, googleSub })) throw accountExists();
  await assertNetworkHasRoom(client, network);
  const { rows: [row] } = await client.query(
    `INSERT INTO school_signups (email, full_name, method, google_sub, verified_at, ip, user_agent)
     VALUES ($1, $2, 'google', $3, NOW(), $4, $5)
     RETURNING signup_id, email, full_name`,
    [email, fullName, googleSub, network, userAgent]);
  return row;
});

// A proved sign-up that has not made its school yet. $1 = signup_id.
const UNUSED = 'signup_id = $1 AND verified_at IS NOT NULL AND completed_at IS NULL';

/** Whether this sign-up can still make a school. */
async function isUnused(signupId) {
  const { rows } = await db.query(`SELECT 1 FROM school_signups WHERE ${UNUSED}`, [signupId]);
  return rows.length > 0;
}

/**
 * The proved sign-up a ticket names, still without a school. A ticket that has
 * made its school says so: the page's answer may have got lost on the way.
 */
async function signupFor(ticket) {
  const claims = readTicket(ticket);
  if (!claims) throw ticketExpired();
  const { rows: [row] } = await db.query(
    `SELECT signup_id, email, full_name, method, google_sub, ip, completed_at IS NOT NULL AS used FROM school_signups
     WHERE signup_id = $1 AND verified_at IS NOT NULL AND email = $2`,
    [claims.sid, claims.email]);
  if (!row) throw ticketExpired();
  const { used, ...signup } = row;
  if (used) throw schoolReady();
  return signup;
}

/** Schools made today: all of them, and by these networks. */
async function schoolsToday(client, networks = []) {
  const { rows: [counts] } = await client.query(
    `SELECT count(*)::int AS platform, (count(*) FILTER (WHERE ip = ANY($1::text[])))::int AS network
     FROM school_signups WHERE completed_at >= ${TODAY}`,
    [networks.filter(Boolean)]);
  return counts;
}

/** Whether a new school can be made right now: switched on, and today's limit not reached. */
async function isOpen() {
  return rules.signupOpen() && (await schoolsToday(db)).platform < rules.maxSchoolsPerDay();
}

/** Which of today's limits for the whole platform are reached. A limit of 0 is a choice, not news. */
async function limitsReached() {
  const { rows: [{ codes }] } = await db.query(
    `SELECT COALESCE(sum(code_sends), 0)::int AS codes FROM school_signups WHERE last_sent_at >= ${TODAY}`);
  const { platform: schools } = await schoolsToday(db);
  const reached = (n, limit) => limit > 0 && n >= limit;
  return [
    ...(reached(codes, rules.maxCodesPerDay()) ? ['codes'] : []),
    ...(reached(schools, rules.maxSchoolsPerDay()) ? ['schools'] : []),
  ];
}

module.exports = {
  SignupError,
  accountExists,
  schoolReady,
  hashCode,
  hasAccount,
  startWithCode,
  proveCode,
  startWithGoogle,
  UNUSED,
  isUnused,
  signupFor,
  schoolsToday,
  isOpen,
  limitsReached,
};
