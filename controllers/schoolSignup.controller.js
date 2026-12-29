// Starting a school from the website (/start): prove an email address with a
// 6-digit code or Google, then make the school and its first admin. Public,
// mounted before verifyUser at /api/public/school-signup. A code or ticket
// arrives and leaves in the body only, and is never logged.
//
// Answers { status: 'success', data } or { status: 'failed', code, message },
// with `data` beside a few refusals. Never 401: that would sign out whoever
// is signed in in the same browser.
const crypto = require('crypto');
const db = require('../config/database');
const logger = require('../logger');
const audit = require('../services/audit/auditLog');
const googleSignIn = require('../services/google/googleSignIn');
const { keyOf } = require('../services/staffCheckIn/network');
const { withTimeout } = require('../services/observe/alerts/withTimeout');
const { SchoolError, checkLinkName } = require('../services/schools/schools');
const { linkNameFromName, tidyName } = require('../services/schools/schoolCode');
const rules = require('../services/schoolSignup/rules');
const signups = require('../services/schoolSignup/signups');
const emails = require('../services/schoolSignup/emails');
const { signTicket } = require('../services/schoolSignup/ticket');
const { createSchoolFromSignup } = require('../services/schoolSignup/create');
const { openSession } = require('./auth.controller');

const { SignupError } = signups;

const FULL_NAME_MAX = 160;
const EMAIL_MAX = 254;
// What a browser's email field accepts, with a dot in the domain. Stricter than
// elsewhere on purpose: a quoted name or brackets could send the code to one
// address and make the account for another.
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;
// The founder waits for their two emails this long at most: the school exists by then.
const EMAILS_WAIT_MS = 10_000;

const badInput = (message) => new SignupError(400, 'BAD_INPUT', message);
const closed = () => new SignupError(403, 'SIGNUPS_CLOSED', "We're not taking new schools online right now. Book a demo and we'll set you up.");

/** Who is asking, for the limits: their network (an IPv6 one counts whole) and browser. */
const visitor = (req) => ({
  network: keyOf(req.ip),
  userAgent: String(req.headers['user-agent'] || '').slice(0, 400) || null,
});

const send = (res, status, code, message, data) =>
  res.status(status).json({ status: 'failed', code, message, ...(data && { data }) });

/** Runs `fn(req)` and answers with what it returns, or with why it refused. */
const answer = (what, fn) => async (req, res) => {
  try {
    return res.json({ status: 'success', data: await fn(req) });
  } catch (err) {
    if (err instanceof SignupError || err instanceof SchoolError) return send(res, err.status, err.code, err.message, err.data);
    logger.error({ err }, `School sign-up: could not ${what}`);
    return send(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
  }
};

const proof = (signup) => ({
  ticket: signTicket({ sid: signup.signup_id, email: signup.email }),
  email: signup.email,
  fullName: signup.full_name,
});

// GET /status
const status = answer('check whether it is open', async () => ({ open: await signups.isOpen() }));

// POST /code { fullName, email, website }
const requestCode = answer('send a code', async (req) => {
  if (!rules.signupOpen()) throw closed();
  const { fullName: rawName, email: rawEmail, website } = req.body ?? {};
  // The hidden field only bots fill in: they get a yes and nothing happens.
  if (website) return { signupId: crypto.randomUUID(), resendInSeconds: rules.RESEND_WAIT_SECONDS };

  const fullName = tidyName(rawName);
  if (!fullName || fullName.length > FULL_NAME_MAX) throw badInput('Enter your name.');
  const email = typeof rawEmail === 'string' ? rawEmail.trim().toLowerCase() : '';
  if (email.length > EMAIL_MAX || !EMAIL_RE.test(email)) throw badInput('Enter a valid email address.');

  const { signupId, code } = await signups.startWithCode({ fullName, email, ...visitor(req) });
  // An address with an account gets an email that says so. The answer, and the
  // answer when the email fails, are the same either way.
  try {
    await (code ? emails.sendCode({ to: email, code }) : emails.sendAccountExists({ to: email }));
  } catch (err) {
    logger.error({ err, signupId }, 'School sign-up: the email was refused');
    throw new SignupError(500, 'EMAIL_FAILED', "We couldn't send the email. Wait a minute and try again.");
  }
  return { signupId, resendInSeconds: rules.RESEND_WAIT_SECONDS };
});

// POST /verify { signupId, code }
const verifyCode = answer('check a code', async (req) => proof(await signups.proveCode(req.body ?? {})));

/** The Google identity behind a popup code, or a refusal. */
async function googleIdentity(code) {
  const failed = (status) => new SignupError(status, 'GOOGLE_FAILED', "Google sign-in didn't work. Try again, or use your email.");
  if (typeof code !== 'string' || !code) throw failed(400);
  try {
    return await googleSignIn.verifySignInCode(code);
  } catch (err) {
    if (err instanceof googleSignIn.GoogleSignInError) throw failed(400);
    // Only the message: Google's client keeps the request, popup code included, on its errors.
    logger.error({ reason: err.message }, 'School sign-up: Google could not be asked');
    throw failed(500);
  }
}

// POST /google { code } (from Google's popup)
const continueWithGoogle = answer('continue with Google', async (req) => {
  if (!rules.signupOpen()) throw closed();
  const google = await googleIdentity(req.body?.code);
  if (google.emailVerified !== true) {
    throw new SignupError(400, 'GOOGLE_UNVERIFIED', "Google hasn't confirmed that email address. Use your email instead.");
  }
  const email = google.email.trim().toLowerCase();
  const name = tidyName(google.name) || tidyName(`${google.givenName || ''} ${google.familyName || ''}`) || email.split('@')[0];
  return proof(await signups.startWithGoogle({
    fullName: name.slice(0, FULL_NAME_MAX).trim(), email, googleSub: google.sub, ...visitor(req),
  }));
});

// POST /check { ticket, name, linkName? }: the link name typed, else the one the school's name suggests.
const checkName = answer('check a link name', async (req) => {
  const { ticket, name, linkName: typed } = req.body ?? {};
  await signups.signupFor(ticket);
  const wanted = typed ?? (typeof name === 'string' ? linkNameFromName(name) : '');
  const linkName = typeof wanted === 'string' ? wanted.trim() : '';
  return { linkName, ...(await checkLinkName(db, linkName)) };
});

// POST /school { ticket, schoolName, linkName, grades, sizeBand, acceptTerms: true }
// Answers what a sign-in does: the founder is signed in to their new school.
const createSchool = answer('create the school', async (req) => {
  if (!rules.signupOpen()) throw closed();
  const { ticket, schoolName, linkName, grades, sizeBand, acceptTerms } = req.body ?? {};
  const signup = await signups.signupFor(ticket);
  if (acceptTerms !== true) throw badInput('Agree to the Terms and Privacy Policy to create your school.');

  const { user, school } = await createSchoolFromSignup({ signup, schoolName, linkName, grades, sizeBand, ip: visitor(req).network });
  await audit.record({
    school: school.code,
    action: 'school.self_signup',
    entityType: 'school',
    summary: `School created on the website: ${school.name}`,
    actorUserId: user.user_id,
    actorView: user.role,
    requestId: req.id ? String(req.id) : null,
  });
  await withTimeout(Promise.all([emails.sendWelcome({ user, school }), emails.noticeOwner({ user, school })]), EMAILS_WAIT_MS, 'Sending the welcome email')
    .catch((err) => logger.error({ err, school: school.code }, 'School sign-up: the emails are taking too long'));
  const session = await openSession(req, user, { email: user.email, via: 'school_signup', message: 'School created' });
  return session.data;
});

const notFound = (_req, res) => send(res, 404, 'NOT_FOUND', "That page doesn't exist.");

/** A body that isn't JSON or is too long. Its text is on the error, so the error isn't logged. */
const badRequest = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.status >= 400 && err.status < 500) return send(res, err.status === 413 ? 413 : 400, 'BAD_INPUT', "That request couldn't be read.");
  logger.error({ reason: err.message }, 'School sign-up: request failed');
  return send(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
};

module.exports = { status, requestCode, verifyCode, continueWithGoogle, checkName, createSchool, notFound, badRequest };
