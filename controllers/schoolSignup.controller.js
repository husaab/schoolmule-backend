// Starting a school from the website (/start): prove an email address with a
// 6-digit code or Google, then make the school and its first admin. Public,
// mounted before verifyUser at /api/public/school-signup. A code, a password or
// a ticket arrives in the body only, and is never logged; only a ticket is ever
// answered.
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
const { SchoolError, checkLinkName, nameIsTaken, NAME_TAKEN } = require('../services/schools/schools');
const { linkNameFromName, tidyName, cleanSchoolName } = require('../services/schools/schoolCode');
const rules = require('../services/schoolSignup/rules');
const signups = require('../services/schoolSignup/signups');
const emails = require('../services/schoolSignup/emails');
const { signTicket } = require('../services/schoolSignup/ticket');
const { createSchoolFromSignup, readPassword } = require('../services/schoolSignup/create');
const { bareError } = require('../utils/bareError');
const { openSession } = require('./auth.controller');

const { SignupError } = signups;

const FULL_NAME_MAX = 100;
const EMAIL_MAX = 254;
// What a browser's email field accepts, with a dot in the domain. Stricter than
// elsewhere on purpose: a quoted name or brackets could send the code to one
// address and make the account for another.
const EMAIL_RE = /^[a-z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/;

const badInput = (message) => new SignupError(400, 'BAD_INPUT', message);
const closed = () => new SignupError(403, 'SIGNUPS_CLOSED', "We're not taking new schools online right now. Book a demo and we'll set you up.");

/**
 * Who is asking, for the limits: their network (an IPv6 one counts whole) and
 * browser. Everyone whose address can't be read shares one network's limits.
 */
const visitor = (req) => ({
  network: keyOf(req.ip) ?? 'unknown',
  userAgent: String(req.headers['user-agent'] || '').slice(0, 400) || null,
});

const send = (res, status, code, message, data) =>
  res.status(status).json({ status: 'failed', code, message, ...(data && { data }) });

// Emails about something already decided go out after the answer: nobody waits
// for them, and one that fails is only logged.
const sending = new Set();
function afterwards(work) {
  const going = work()
    .catch((err) => logger.error({ err }, 'School sign-up: sending an email after the answer failed'))
    .finally(() => sending.delete(going));
  sending.add(going);
}
/** Once everything sent so far has gone out or failed (tests). */
const settled = () => Promise.all(sending);

/** Tell the owner about each of the day's limits that is reached; they hear of each once a day. */
const tellAboutLimits = async () => {
  for (const cap of await signups.limitsReached()) await emails.noticeCap(cap);
};

/** Runs `fn(req)` and answers with what it returns, or with why it refused. */
const answer = (what, fn) => async (req, res) => {
  try {
    return res.json({ status: 'success', data: await fn(req) });
  } catch (err) {
    if (err.platformLimit) afterwards(tellAboutLimits);
    if (err instanceof SignupError || err instanceof SchoolError) return send(res, err.status, err.code, err.message, err.data);
    // Bare: what Postgres adds to an error can quote the account it refused.
    logger.error({ err: bareError(err) }, `School sign-up: could not ${what}`);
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
  if (!fullName || fullName.length > FULL_NAME_MAX) throw badInput(`Enter your name (${FULL_NAME_MAX} characters at most).`);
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
  afterwards(tellAboutLimits);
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
    // Never the error itself, nor its message: Google's client puts the popup code
    // on the one and can quote the person's ID token in the other.
    logger.error({ errorName: String(err.name), errorCode: String(err.code) }, 'School sign-up: Google could not be asked');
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

// POST /check { ticket, name, linkName?, password? }: the link name typed, else the one the school's name suggests.
// A name another school has is refused here already, before the rest of the form is filled in; so is a password that
// won't do, when one is sent along (an empty one counts as sent).
const checkName = answer('check a link name', async (req) => {
  const { ticket, name, linkName: typed, password } = req.body ?? {};
  const signup = await signups.signupFor(ticket);
  const schoolName = cleanSchoolName(name);
  if (schoolName && (await nameIsTaken(schoolName))) throw new SignupError(400, 'BAD_NAME', NAME_TAKEN);
  if (password !== undefined) readPassword(signup, password);
  const wanted = typed ?? (typeof name === 'string' ? linkNameFromName(name) : '');
  const linkName = typeof wanted === 'string' ? wanted.trim() : '';
  return { linkName, ...(await checkLinkName(db, linkName)) };
});

// POST /school { ticket, schoolName, linkName, grades, sizeBand, termCount?, acceptTerms: true, password, heardFrom?, cameFrom? }
// `password` is needed after a code, and may be left out after Google. Answers what a sign-in does: the founder is
// signed in to their new school.
const createSchool = answer('create the school', async (req) => {
  if (!rules.signupOpen()) throw closed();
  const { ticket, schoolName, linkName, grades, sizeBand, termCount, acceptTerms, password, heardFrom, cameFrom } = req.body ?? {};
  const signup = await signups.signupFor(ticket);
  if (acceptTerms !== true) throw badInput('Agree to the Terms and Privacy Policy to create your school.');

  const { user, school, source } = await createSchoolFromSignup({
    signup, schoolName, linkName, grades, sizeBand, termCount, password, heardFrom, cameFrom, ip: visitor(req).network,
  });
  await audit.record({
    school: school.code,
    action: 'school.self_signup',
    entityType: 'school',
    summary: `School created on the website: ${school.name}`,
    actorUserId: user.user_id,
    actorView: user.role,
    requestId: req.id ? String(req.id) : null,
  });
  try {
    const session = await openSession(req, user, { email: user.email, via: 'school_signup', message: 'School created' });
    return session.data;
  } catch (err) {
    // The school is there, and its founder knows how to sign in: "try again" would only find the ticket used.
    logger.error({ err, school: school.code }, 'School sign-up: the founder could not be signed in');
    throw signups.schoolReady();
  } finally {
    // Either way: when the session failed, the welcome email says how they get in.
    afterwards(async () => {
      await Promise.all([emails.sendWelcome({ user, school }), emails.noticeOwner({ user, school, source })]);
      await tellAboutLimits();
    });
  }
});

const notFound = (_req, res) => send(res, 404, 'NOT_FOUND', "That page doesn't exist.");

/** A body that isn't JSON or is too long. Its text is on the error, so the error isn't logged. */
const badRequest = (err, req, res, next) => {
  if (res.headersSent) return next(err);
  if (err.status >= 400 && err.status < 500) return send(res, err.status === 413 ? 413 : 400, 'BAD_INPUT', "That request couldn't be read.");
  logger.error({ reason: err.message }, 'School sign-up: request failed');
  return send(res, 500, 'SERVER_ERROR', 'Something went wrong. Please try again.');
};

module.exports = { status, requestCode, verifyCode, continueWithGoogle, checkName, createSchool, notFound, badRequest, settled };
