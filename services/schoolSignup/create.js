// services/schoolSignup/create.js
//
// The last step of /start: a proved sign-up becomes a school and its first
// admin. The account, the school and the used-up sign-up are written in one
// transaction (inside schools.createSchool), so there is never a school
// without an admin, nor an account for an address nobody proved.
//
// Making a school first adds its code to the `school` enum, and that can't be
// undone. So everything that can refuse is checked before, and this server
// makes one school at a time: a second press of the button finds its ticket
// used before it can add a label. The checks that matter are made again
// inside the transaction, where two servers can't both pass.
//
// No email and no other slow work in here: the transaction holds the lock
// that lets schools be made one at a time.

const db = require('../../config/database');
const { createSchool, checkLinkName, nameIsTaken, NAME_TAKEN, SchoolError } = require('../schools/schools');
const { cleanSchoolName, selfServeNameProblem } = require('../schools/schoolCode');
const { DEFAULT_TERM_COUNT, isTermCount } = require('../schools/defaults');
const { SignupError, accountExists, schoolReady, hasAccount, schoolsToday, UNUSED, isUnused } = require('./signups');
const { PASSWORD_TOO_SHORT, isLongEnough, hashPassword } = require('../account/passwords');
const { queue } = require('./queue');
const { readSource } = require('./source');
const rules = require('./rules');
const secondary = require('../secondary/settings');
const { GRADE_CODES } = require('../../utils/gradeRank');

const GRADES = GRADE_CODES;

const inTurn = queue();

const badName = (message) => new SignupError(400, 'BAD_NAME', message);
const badInput = (message) => new SignupError(400, 'BAD_INPUT', message);
const linkTaken = (suggestion = null) => new SignupError(409, 'LINK_TAKEN', 'Another school already uses that link. Pick another one.', { data: { suggestion } });
const full = (more) => new SignupError(429, 'SIGNUPS_FULL', "We've reached today's limit for new schools. Try again tomorrow, or book a demo.", more);

const LINK_PROBLEMS = {
  invalid: 'Your link needs 3 to 40 small letters and numbers, starting with a letter.',
  reserved: "That link can't be used. Pick another one.",
};

/**
 * Why a name or link that was free is gone: another school has it (`refusal`), or
 * this very sign-up made its school a moment ago (a second press of the button).
 */
const goneBecause = async (signup, refusal) => ((await isUnused(signup.signup_id)) ? refusal : schoolReady());
const linkGone = async (signup, linkName) => goneBecause(signup, linkTaken((await checkLinkName(db, linkName)).suggestion));

/**
 * What the founder filled in, checked in the order of the page. Every length
 * the inserts depend on is checked here or at /code, before the label is added.
 */
async function readSchool(signup, { schoolName, linkName, grades, sizeBand, termCount = DEFAULT_TERM_COUNT }) {
  const name = cleanSchoolName(schoolName);
  if (!name) throw badName("Enter your school's name (2 to 120 characters).");
  const problem = selfServeNameProblem(name);
  if (problem) throw badName(problem);
  if (await nameIsTaken(name)) throw await goneBecause(signup, badName(NAME_TAKEN));
  const link = await checkLinkName(db, linkName);
  if (link.reason === 'taken') throw await linkGone(signup, linkName);
  if (link.reason) throw badInput(LINK_PROBLEMS[link.reason]);
  if (!Array.isArray(grades) || !grades.length || !grades.every((g) => GRADES.includes(g))) throw badInput('Pick at least one grade, JK to 12.');
  if (typeof sizeBand !== 'string' || !Object.hasOwn(rules.SIZE_LABELS, sizeBand)) throw badInput('Pick about how many students you have.');
  if (!isTermCount(termCount)) throw badInput('Pick how your school year is split.');
  return { name, code: linkName.toUpperCase(), gradesOffered: GRADES.filter((g) => grades.includes(g)), sizeBand, termCount };
}

// Somebody may have had the page open since before it asked for a password. It keeps what was typed in the browser.
const PASSWORD_NEEDED = 'Choose a password for your account. If there is no place for one, refresh this page: what you typed is kept.';

/**
 * The password the founder chose, or null for none: that is for someone who
 * proved their address with Google, and signs in that way. Nobody else has
 * another way back in, so with a code one is needed.
 * @param {{ method: 'code'|'google' }} signup
 * @param {unknown} password as it was typed; nothing is trimmed from it, and it is in no error
 */
function readPassword(signup, password) {
  const none = password === undefined || password === null || password === '';
  if (none && signup.method === 'google') return null;
  const typed = typeof password === 'string' && password.trim() !== '';
  if (!typed && signup.method !== 'google') throw new SignupError(400, 'PASSWORD_NEEDED', PASSWORD_NEEDED);
  if (!typed || !isLongEnough(password)) throw new SignupError(400, 'PASSWORD_WEAK', PASSWORD_TOO_SHORT);
  return password;
}

/** Throws unless the platform and this network may make another school today. */
async function assertRoom(client, networks) {
  const today = await schoolsToday(client, networks);
  if (today.platform >= rules.maxSchoolsPerDay()) throw full({ platformLimit: true });
  if (today.network >= rules.MAX_SCHOOLS_PER_IP_PER_DAY) throw full();
}

/** "Test Al Founder" -> ["Test Al", "Founder"]; one word is a first name. */
function splitName(fullName) {
  const at = fullName.lastIndexOf(' ');
  return at === -1 ? [fullName, ''] : [fullName.slice(0, at), fullName.slice(at + 1)];
}

// Without a password: '!' is "none chosen yet", as for an invited account, and
// password_set_at stays null, so the product offers to set one. $7 = the hash, or null
const insertFounder = `
  INSERT INTO users (user_id, email, username, password, password_set_at, first_name, last_name, school, role, google_sub,
                     is_verified, is_verified_school, created_at, last_modified_at)
  VALUES (gen_random_uuid(), $1, $2, COALESCE($7::text, '!'), CASE WHEN $7::text IS NOT NULL THEN NOW() END, $3, $4, $5, 'ADMIN', $6, true, true, NOW(), NOW())
  RETURNING *
`;

/** Inside the school's transaction: use up the sign-up and make the founder's account. */
async function addFounder(client, { schoolId, code }, { signup, name, networks, passwordHash, source }) {
  await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`school-signup:${signup.email}`]);
  await assertRoom(client, networks);
  const { rowCount } = await client.query(
    `UPDATE school_signups SET completed_at = NOW(), terms_accepted_at = NOW(), school_code = $2, heard_from = $3, came_from = $4
     WHERE ${UNUSED}`,
    [signup.signup_id, code, source.heardFrom, source.cameFrom]);
  if (!rowCount) throw schoolReady();
  // Someone else gave their school this name since the check. One school is made at a time, so this one holds.
  if (await nameIsTaken(name, { except: code, client })) throw badName(NAME_TAKEN);
  if (await hasAccount(client, { email: signup.email, googleSub: signup.google_sub })) throw accountExists();
  // Someone signed up under this label since the check: their account must not end up in this school.
  const { rows: strangers } = await client.query('SELECT 1 FROM users WHERE school::text = $1 LIMIT 1', [code]);
  if (strangers.length) throw linkTaken();
  const [firstName, lastName] = splitName(signup.full_name);
  const { rows: [user] } = await client.query(insertFounder, [
    signup.email, signup.full_name, firstName, lastName, code, signup.google_sub, passwordHash,
  ]);
  await client.query('UPDATE schools SET created_by_user_id = $2 WHERE school_id = $1', [schoolId, user.user_id]);
  return user;
}

const ACCOUNT_KEYS = new Set(['users_duplicate_email_key', 'users_google_sub_key']);

async function create({ signup, linkName, school, networks, passwordHash, source }) {
  // Asked again: the attempt this one waited for may have used the ticket.
  if (!(await isUnused(signup.signup_id))) throw schoolReady();
  await assertRoom(db, networks);
  if (await hasAccount(db, { email: signup.email, googleSub: signup.google_sub })) throw accountExists();

  let user;
  try {
    const made = await createSchool({
      name: school.name,
      code: school.code,
      showOnSignup: false,
      origin: 'self_serve',
      extras: { trialEndsAt: rules.trialEnd(), sizeBand: school.sizeBand, gradesOffered: school.gradesOffered, termCount: school.termCount },
      inTransaction: async (client, ids) => {
        user = await addFounder(client, ids, { signup, name: school.name, networks, passwordHash, source });
        await secondary.startWith(client, school.code, school.gradesOffered, user.user_id);
      },
    });
    return { user, school: made, source };
  } catch (error) {
    // Two founders after one name at once: the second is offered another.
    if ((error instanceof SchoolError && error.code === 'CODE_TAKEN') || error.code === 'LINK_TAKEN') throw await linkGone(signup, linkName);
    if (error.code === '23505' && ACCOUNT_KEYS.has(error.constraint)) throw accountExists();
    throw error;
  }
}

/**
 * Make the school of a proved sign-up (signups.signupFor) and its founder's account.
 * @param {{ signup: object, schoolName: unknown, linkName: unknown, grades: unknown, sizeBand: unknown, termCount?: unknown, password?: unknown, heardFrom?: unknown, cameFrom?: unknown, ip: string|null }} input
 *   what the founder sent, unchecked (a page from before terms were asked about sends no termCount); `ip` is their network as signups counts it
 * @returns {Promise<{ user: object, school: object, source: object }>} the users row, the school as listSchools shows it, and where it came from (source.js)
 * @throws {SignupError}
 */
async function createSchoolFromSignup({ signup, schoolName, linkName, grades, sizeBand, termCount, password, heardFrom, cameFrom, ip }) {
  const school = await readSchool(signup, { schoolName, linkName, grades, sizeBand, termCount });
  const chosen = readPassword(signup, password);
  // Slow on purpose, so it is done here and not while others wait.
  const passwordHash = chosen === null ? null : await hashPassword(chosen);
  return inTurn(() => create({ signup, linkName, school, networks: [signup.ip, ip], passwordHash, source: readSource({ heardFrom, cameFrom }) }));
}

module.exports = { createSchoolFromSignup, readPassword };
