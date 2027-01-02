// services/schools/schools.js
//
// Every school on SchoolMule, as the platform owner manages them in Observe →
// Schools: create, rename, show or hide on the public /signup directory, move
// up or down in it, and delete an empty one. The directory order is
// schools.signup_position, kept 1..n among listed schools.
//
// Creating a school does, in order: add its code to the `school` enum (on its
// own, committed: a label can't be used in the transaction that adds it), then
// in one transaction the schools row, the current school year and its two
// terms (services/schools/defaults.js), the form response statuses and whatever
// the caller adds (the self-serve sign-up makes the founder's account there).
// A retry after a failure part-way is safe: the enum add is IF NOT EXISTS and
// the rest is all or nothing.

const db = require('../../config/database');
const logger = require('../../logger');
const schoolYearQueries = require('../../queries/schoolYear.queries');
const termQueries = require('../../queries/term.queries');
const statusQueries = require('../../queries/registrationStatus.queries');
const {
  codeFromName, slugFromName, cleanSchoolName, isSchoolCode, tidyName,
  LINK_NAME_RE, RESERVED_CODES, isReservedCode, selfServeNameProblem, suggestLinkNames, nameKey,
} = require('./schoolCode');
const { defaultYear, defaultTerms } = require('./defaults');
const { logoUrlsFor } = require('./brand');
const nameCache = require('./nameCache');
const standing = require('./standing');
const { hasLiveSubscription } = require('../billing/state');
const { billingOn } = require('../billing/rules');
const { settingsOf } = require('../secondary/settings');
const { withBillingColumns } = require('../billing/columns');
const { ownerColumns, ownerView } = require('../billing/billing');
const { skipStale } = require('../email/staleEmail');
const accessStore = require('../access/accessStore');

class SchoolError extends Error {
  constructor(status, code, message) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

const notFound = () => new SchoolError(404, 'SCHOOL_NOT_FOUND', "That school doesn't exist.");

const selectSchools = ({ owner }) => `
  SELECT s.school_id, s.school_code::text AS code, s.name, s.signup_listed, s.signup_position,
         s.logo_path, s.logo_email_path, s.last_updated_at, s.created_at,
         s.status, s.suspended_at, s.suspended_reason, s.size_band, s.grades_offered, ${ownerColumns(owner)},
         (SELECT u.email FROM users u WHERE u.user_id = s.created_by_user_id) AS founder_email,
         (SELECT count(*) FROM users u WHERE u.school = s.school_code AND NOT u.is_archived)::int AS users,
         (SELECT count(*) FROM users u WHERE u.school = s.school_code)::int AS all_users,
         (SELECT count(*) FROM users u WHERE u.school = s.school_code AND u.role = 'ADMIN'
            AND NOT u.is_archived AND (u.password <> '!' OR u.last_login_at IS NOT NULL))::int AS active_admins,
         (SELECT count(*) FROM users u WHERE u.school = s.school_code AND u.role = 'ADMIN'
            AND NOT u.is_archived AND u.password = '!' AND u.last_login_at IS NULL)::int AS pending_admins,
         (SELECT count(*) FROM students_all st WHERE st.school::text = s.school_code::text)::int AS students,
         (SELECT count(*) FROM classes c WHERE c.school::text = s.school_code::text)::int AS classes,
         (SELECT y.label FROM school_years y WHERE y.school = s.school_code AND y.is_active LIMIT 1) AS active_year
  FROM schools s
`;
const ORDER = 'ORDER BY s.signup_listed DESC, s.signup_position NULLS LAST, s.name';

// Why a school can't be deleted, or null when it can: only an empty school
// goes, because its records (people, students, classes) belong to someone. Nor
// one Stripe goes on charging.
const deleteBlockedReason = (r) => {
  if (hasLiveSubscription(r)) return 'It has a subscription. Cancel it in Stripe first.';
  if (r.all_users > 0) return `It has ${r.all_users} account${r.all_users === 1 ? '' : 's'}.`;
  if (r.students > 0) return `It has ${r.students} student${r.students === 1 ? '' : 's'}.`;
  if (r.classes > 0) return `It has ${r.classes} class${r.classes === 1 ? '' : 'es'}.`;
  return null;
};

const toSchool = (r) => ({
  code: r.code,
  name: r.name,
  slug: r.code.toLowerCase(),
  showOnSignup: r.signup_listed,
  position: r.signup_position,
  logoUrl: logoUrlsFor(r).logoUrl,
  users: r.users,
  students: r.students,
  activeAdmins: r.active_admins,
  pendingAdmins: r.pending_admins,
  activeYear: r.active_year,
  createdAt: r.created_at,
  origin: r.origin,
  status: r.status,
  suspendedAt: r.suspended_at,
  suspendedReason: r.suspended_reason,
  trialEndsAt: r.trial_ends_at,
  sizeBand: r.size_band,
  gradesOffered: r.grades_offered,
  founderEmail: r.founder_email,
  billing: billingOn() ? ownerView(r) : null,
  canDelete: deleteBlockedReason(r) === null,
  deleteBlockedReason: deleteBlockedReason(r),
});

async function listSchools() {
  const { rows } = await withBillingColumns((columns) => db.query(`${selectSchools(columns)} ${ORDER}`));
  return rows.map(toSchool);
}

async function getSchoolRow(code, client = db) {
  if (!isSchoolCode(code)) return null;
  const { rows } = await withBillingColumns((columns) => client.query(`${selectSchools(columns)} WHERE s.school_code::text = $1`, [code]));
  return rows[0] || null;
}

async function getSchool(code) {
  const row = await getSchoolRow(code);
  if (!row) throw notFound();
  return toSchool(row);
}

// Listed schools numbered 1..n in their current order; unlisted ones carry none.
async function renumber(client) {
  await client.query('UPDATE schools SET signup_position = NULL WHERE NOT signup_listed AND signup_position IS NOT NULL');
  await client.query(`
    UPDATE schools s SET signup_position = r.pos
    FROM (SELECT school_id, row_number() OVER (ORDER BY signup_position NULLS LAST, name)::int AS pos
          FROM schools WHERE signup_listed) r
    WHERE s.school_id = r.school_id AND s.signup_position IS DISTINCT FROM r.pos
  `);
}

// One writer at a time reorders the directory.
const lockDirectory = (client) => client.query('SELECT pg_advisory_xact_lock(hashtext($1))', ['schools.signup_position']);

// The code becomes a label of the `school` enum. ADD VALUE takes no bind
// parameter, so the code is checked against CODE_RE first; it runs on its
// own, outside any transaction, and commits at once.
async function ensureSchoolEnumValue(code) {
  if (!isSchoolCode(code)) throw new SchoolError(400, 'BAD_CODE', 'That school code is not valid.');
  await db.query(`ALTER TYPE public.school ADD VALUE IF NOT EXISTS '${code}'`);
}

async function withTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const out = await fn(client);
    await client.query('COMMIT');
    return out;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// The public forms slug (the first part of a form's address): the name in kebab
// case, or the link name when the name has no Latin letters or is a word the
// website uses. A second school of the same name gets its link name added, and
// a number when even that is another school's. The directory lock is held, so
// what is free here stays free.
const SLUG_MAX = 100;
const withEnding = (slug, ending) => `${slug.slice(0, SLUG_MAX - ending.length - 1).replace(/-+$/, '')}-${ending}`;
async function uniqueSlug(client, name, code) {
  const linkName = code.toLowerCase();
  const kebab = slugFromName(name);
  const base = kebab && !RESERVED_CODES.has(kebab.replace(/-/g, '').toUpperCase()) ? kebab : linkName;
  const isFree = async (slug) => (await client.query('SELECT 1 FROM schools WHERE slug = $1', [slug])).rows.length === 0;
  if (await isFree(base)) return base;
  const named = withEnding(base, linkName);
  let slug = named;
  for (let n = 2; !(await isFree(slug)); n += 1) slug = withEnding(named, String(n));
  return slug;
}

/**
 * @param {object} input
 * @param {string} input.name
 * @param {string} [input.code] the founder's link name in upper case; without it the code comes from the name
 * @param {boolean} [input.showOnSignup]
 * @param {number|null} [input.position]
 * @param {Date} [input.now]
 * @param {'founder'|'self_serve'} [input.origin] made by SchoolMule's founder in Observe, or by the school itself
 * @param {{ trialEndsAt?: Date, sizeBand?: string, gradesOffered?: string[], termCount?: 2|3|4 }} [input.extras]
 * @param {(client, school: { schoolId: string, code: string }) => Promise<void>} [input.inTransaction]
 *   the caller's own work, once the school, its year and its terms are in. It must use `client`
 *   for every query; when it throws, all of it is undone and the caller gets that same error.
 * @returns the new school (as listSchools shows it)
 */
async function createSchool({
  name: rawName, code: chosenCode, showOnSignup = true, position = null, now = new Date(),
  origin = 'founder', extras = {}, inTransaction,
}) {
  const name = cleanSchoolName(rawName);
  if (!name) throw new SchoolError(400, 'BAD_NAME', "Enter the school's name (2 to 120 characters).");
  const problem = origin === 'self_serve' ? selfServeNameProblem(name) : null;
  if (problem) throw new SchoolError(400, 'BAD_NAME', problem);
  let code = chosenCode;
  if (code === undefined || code === null) {
    code = codeFromName(name);
    if (!isSchoolCode(code)) {
      throw new SchoolError(400, 'BAD_NAME', 'The name needs at least three letters or numbers, starting with a letter.');
    }
    if (RESERVED_CODES.has(code)) {
      throw new SchoolError(400, 'BAD_NAME', "SchoolMule's own pages use that name as a link. Make the name longer, for example with \"School\" at the end.");
    }
  } else if (!isSchoolCode(code) || isReservedCode(code)) {
    throw new SchoolError(400, 'BAD_CODE', 'That school code is not valid.');
  }
  // Read whole, as at the end: should billing's columns be missing, that is found
  // here and not inside the transaction, which it would undo.
  const taken = await getSchoolRow(code);
  if (taken) throw new SchoolError(409, 'CODE_TAKEN', `There's already a school with the code ${code}.`);

  await ensureSchoolEnumValue(code);
  const year = defaultYear(now);
  const { trialEndsAt = null, sizeBand = null, gradesOffered = null, termCount } = extras;
  const terms = defaultTerms(year, now, termCount);
  let callerFailed = false;
  let created;

  try {
    created = await withTransaction(async (client) => {
      // A stalled statement or lock gives up instead of holding every other creation back.
      await client.query("SET LOCAL statement_timeout = '10s'; SET LOCAL lock_timeout = '5s'");
      await lockDirectory(client);
      let pos = null;
      if (showOnSignup) {
        const { rows: [{ n }] } = await client.query('SELECT count(*)::int AS n FROM schools WHERE signup_listed');
        pos = Number.isInteger(position) && position >= 1 && position <= n + 1 ? position : n + 1;
        await client.query('UPDATE schools SET signup_position = signup_position + 1 WHERE signup_listed AND signup_position >= $1', [pos]);
      }
      const slug = await uniqueSlug(client, name, code);
      const { rows: [school] } = await client.query(
        `INSERT INTO schools (school_code, name, slug, timezone, academic_year_start_date, academic_year_end_date,
                              signup_listed, signup_position, origin, trial_ends_at, size_band, grades_offered, last_updated_at)
         VALUES ($1, $2, $3, 'EST', $4, $5, $6, $7, $8, $9, $10, $11, NOW())
         RETURNING school_id`,
        [code, name, slug, year.startDate, year.endDate, Boolean(showOnSignup), pos, origin, trialEndsAt, sizeBand, gradesOffered],
      );
      // Made inactive, then switched on: one active year per school, and a
      // database that seeds a year for a new school (the test database does)
      // keeps it as a past year instead of failing.
      const { rows: [yearRow] } = await client.query(schoolYearQueries.insertYear, [
        code, school.school_id, year.label, year.startDate, year.endDate, false, null,
      ]);
      await client.query('UPDATE school_years SET is_active = false WHERE school_id = $1 AND is_active', [school.school_id]);
      await client.query('UPDATE school_years SET is_active = true WHERE school_year_id = $1', [yearRow.school_year_id]);
      for (const t of terms) {
        await client.query(termQueries.insertTerm, [
          code, school.school_id, t.name, t.startDate, t.endDate, year.label, t.isActive, yearRow.school_year_id, false,
        ]);
      }
      // A family's form response needs the 'new' status to exist.
      await client.query(statusQueries.seedBuiltinsForSchool, [code]);
      await renumber(client);
      if (inTransaction) {
        try {
          await inTransaction(client, { schoolId: school.school_id, code });
        } catch (error) {
          callerFailed = true;
          throw error;
        }
      }
      // Read before the commit: once the school exists nothing may fail, or
      // the caller would be told it doesn't.
      return toSchool(await getSchoolRow(code, client));
    });
  } catch (error) {
    // A duplicate in the caller's own work is the caller's to explain, and any
    // other one is only a taken code when a school has it.
    if (error.code === '23505' && !callerFailed && (await getSchoolRow(code))) {
      throw new SchoolError(409, 'CODE_TAKEN', `There's already a school with the code ${code}.`);
    }
    throw error;
  }
  nameCache.set(code, name);
  return created;
}

/** Rename a school, or show/hide it on /signup (a newly shown one goes last). */
async function updateSchool(code, { name: rawName, showOnSignup } = {}) {
  const before = await getSchoolRow(code);
  if (!before) throw notFound();
  let name;
  if (rawName !== undefined) {
    name = cleanSchoolName(rawName);
    if (!name) throw new SchoolError(400, 'BAD_NAME', "Enter the school's name (2 to 120 characters).");
  }
  if (showOnSignup !== undefined && typeof showOnSignup !== 'boolean') {
    throw new SchoolError(400, 'BAD_INPUT', 'showOnSignup must be true or false.');
  }

  await withTransaction(async (client) => {
    await lockDirectory(client);
    if (name !== undefined && name !== before.name) {
      await client.query('UPDATE schools SET name = $2, last_updated_at = NOW() WHERE school_code::text = $1', [code, name]);
    }
    if (showOnSignup !== undefined && showOnSignup !== before.signup_listed) {
      const { rows: [{ n }] } = await client.query('SELECT count(*)::int AS n FROM schools WHERE signup_listed');
      await client.query(
        'UPDATE schools SET signup_listed = $2, signup_position = $3 WHERE school_code::text = $1',
        [code, showOnSignup, showOnSignup ? n + 1 : null],
      );
      await renumber(client);
    }
  });
  if (name !== undefined) nameCache.set(code, name);
  return { before: toSchool(before), after: await getSchool(code) };
}

/**
 * Whether a founder can have this link name (/signup/<linkName>), given as they
 * would get it: lower case. Taken means a school has it, or accounts were made
 * under its label without one (public sign-up takes any label in the enum, and
 * labels outlive the schools that failed or were deleted): a founder must not
 * find strangers in their school. A label nobody uses is free. `suggestion` is
 * a free one to offer instead, when there is one.
 * @returns {Promise<{ available: boolean, reason: null|'invalid'|'reserved'|'taken', suggestion: string|null }>}
 */
async function checkLinkName(client, linkName) {
  if (typeof linkName !== 'string' || !LINK_NAME_RE.test(linkName)) return { available: false, reason: 'invalid', suggestion: null };
  const others = suggestLinkNames(linkName).filter((name) => !isReservedCode(name));
  const { rows } = await client.query(
    `SELECT school_code::text AS code FROM schools WHERE school_code::text = ANY($1::text[])
     UNION SELECT school::text FROM users WHERE school::text = ANY($1::text[])`,
    [[linkName, ...others].map((name) => name.toUpperCase())],
  );
  const taken = new Set(rows.map((r) => r.code.toLowerCase()));
  const reason = isReservedCode(linkName) ? 'reserved' : taken.has(linkName) ? 'taken' : null;
  if (!reason) return { available: true, reason: null, suggestion: null };
  return { available: false, reason, suggestion: others.find((name) => !taken.has(name)) ?? null };
}

const NAME_TAKEN = 'A school with this name is already on SchoolMule. Add your city or campus.';

/**
 * Does another school have this name, whatever its capitals, accents, spaces and
 * punctuation? The name is who a school's emails are from, so a school that
 * names itself can't take one. The platform owner names schools freely in Observe.
 * @param {string} name cleaned
 * @param {{ except?: string|null, client?: object }} [options] `except`: the code of the school being named
 */
async function nameIsTaken(name, { except = null, client = db } = {}) {
  const key = nameKey(name);
  if (!key) return false;
  const { rows } = await client.query('SELECT school_code::text AS code, name FROM schools');
  return rows.some((r) => r.code !== except && nameKey(r.name) === key);
}

/**
 * Suspend a school, or make it active again. Suspending one that already is
 * keeps the time it began and takes the new reason (the owner's note). It
 * applies to the school's open sessions at once on this server; another one
 * follows within its caches' seconds.
 */
async function setSchoolStatus(code, { status, reason } = {}) {
  if (status !== 'active' && status !== 'suspended') throw new SchoolError(400, 'BAD_INPUT', "The status is 'active' or 'suspended'.");
  if (!(await getSchoolRow(code))) throw notFound();
  if (status === 'active') {
    await withTransaction(async (client) => {
      const { rows: [row] } = await client.query('SELECT status FROM schools WHERE school_code::text = $1 FOR NO KEY UPDATE', [code]);
      // Its email waited too: what is weeks old goes to nobody.
      if (row?.status === 'suspended') await skipStale(client, code);
      await client.query(
        "UPDATE schools SET status = 'active', suspended_at = NULL, suspended_reason = NULL WHERE school_code::text = $1", [code]);
    });
  } else {
    const note = typeof reason === 'string' ? reason.trim() || null : null;
    await db.query(
      `UPDATE schools SET status = 'suspended', suspended_reason = $2,
              suspended_at = CASE WHEN status = 'suspended' THEN suspended_at ELSE NOW() END
        WHERE school_code::text = $1`, [code, note]);
  }
  standing.refresh(code);
  accessStore.invalidateAll();
  return getSchool(code);
}

/** Swap a listed school with its neighbour above ('up') or below ('down'). */
async function moveSchool(code, direction) {
  if (direction !== 'up' && direction !== 'down') throw new SchoolError(400, 'BAD_INPUT', "Move 'up' or 'down'.");
  const exists = await getSchoolRow(code);
  if (!exists) throw notFound();
  if (!exists.signup_listed) throw new SchoolError(400, 'NOT_LISTED', "This school isn't on the signup page.");

  await withTransaction(async (client) => {
    await lockDirectory(client);
    await renumber(client);
    const { rows } = await client.query(
      'SELECT school_id, school_code::text AS code, signup_position FROM schools WHERE signup_listed ORDER BY signup_position',
    );
    const i = rows.findIndex((r) => r.code === code);
    const j = direction === 'up' ? i - 1 : i + 1;
    if (i < 0 || j < 0 || j >= rows.length) return;
    await client.query('UPDATE schools SET signup_position = $2 WHERE school_id = $1', [rows[i].school_id, rows[j].signup_position]);
    await client.query('UPDATE schools SET signup_position = $2 WHERE school_id = $1', [rows[j].school_id, rows[i].signup_position]);
  });
  return getSchool(code);
}

/**
 * Delete an empty school: no accounts (even archived), students or classes.
 * Its code stays in the enum (Postgres can't drop a label), so creating a
 * school with the same name later works again. Returns the deleted row.
 */
async function deleteSchool(code) {
  const row = await getSchoolRow(code);
  if (!row) throw notFound();
  const reason = deleteBlockedReason(row);
  if (reason) throw new SchoolError(409, 'NOT_EMPTY', `Only an empty school can be deleted. ${reason}`);

  try {
    await withTransaction(async (client) => {
      await lockDirectory(client);
      await client.query('DELETE FROM terms WHERE school_id = $1', [row.school_id]);
      await client.query('DELETE FROM school_years WHERE school_id = $1', [row.school_id]);
      await client.query('DELETE FROM school_assets WHERE school_id = $1', [row.school_id]);
      await client.query('DELETE FROM registration_statuses WHERE school::text = $1', [code]);
      await client.query('DELETE FROM schools WHERE school_id = $1', [row.school_id]);
      await renumber(client);
    });
  } catch (error) {
    if (error.code === '23503') {
      logger.warn({ err: error, code }, 'School delete refused: records still point at it');
      throw new SchoolError(409, 'NOT_EMPTY', 'Only an empty school can be deleted. It still has records.');
    }
    throw error;
  }
  nameCache.remove(code);
  return row;
}

/** A read-only school takes nobody new, so nobody is shown the way to it. `row`: with billing's `state` list */
const takesPeople = (row) => standing.standingOfRow(row).billing !== 'read_only';

/** The public /signup directory: listed schools in order, name and logo only. A suspended or read-only one keeps its place but isn't shown. */
async function listDirectory() {
  const { rows } = await withBillingColumns(({ state }) => db.query(`
    SELECT s.school_code::text AS code, s.name, s.signup_position, s.logo_path, s.logo_email_path, s.last_updated_at, ${state}
    FROM schools s WHERE s.signup_listed AND s.status = 'active'
    ORDER BY s.signup_position NULLS LAST, s.name
  `));
  return rows.filter(takesPeople).map((r) => ({
    code: r.code,
    slug: r.code.toLowerCase(),
    name: r.name,
    logoUrl: logoUrlsFor(r).logoUrl,
    position: r.signup_position,
  }));
}

// ── One school at a time, for someone who isn't signed in ───
// A school that made itself isn't in the directory, but its own link and a
// search find it. One the owner made and keeps off /signup stays hidden, and a
// suspended or read-only one is never there.
const selectFindable = (columns) => `
  SELECT s.school_code::text AS code, s.name, s.logo_path, s.logo_email_path, s.last_updated_at, ${columns}
  FROM schools s
  WHERE s.status = 'active' AND (s.signup_listed OR s.origin = 'self_serve')`;
const toFound = (r) => ({ code: r.code, slug: r.code.toLowerCase(), name: r.name, logoUrl: logoUrlsFor(r).logoUrl });

const SEARCH_MIN = 3;
const SEARCH_MAX = 60;
const SEARCH_LIMIT = 8;

/** The school a /signup/<slug> link names, in any capitals; null when there is none to show. */
async function findSchoolBySlug(slug) {
  const code = String(slug ?? '').toUpperCase();
  if (!isSchoolCode(code)) return null;
  const { rows: [row] } = await withBillingColumns(({ state }) => db.query(`${selectFindable(state)} AND s.school_code::text = $1`, [code]));
  if (!row || !takesPeople(row)) return null;
  // The student request form offers the grades the school has.
  const settings = await settingsOf(row.code);
  return { ...toFound(row), ...(settings.enabled && { topGrade: settings.topGrade }) };
}

/** Schools whose name contains `q`, at most 8, the ones that begin with it first. */
async function findSchools(q) {
  const text = tidyName(q) ?? '';
  if (text.length < SEARCH_MIN || text.length > SEARCH_MAX) {
    throw new SchoolError(400, 'BAD_INPUT', `Type ${SEARCH_MIN} to ${SEARCH_MAX} characters of the school's name.`);
  }
  // strpos and not LIKE: a typed % or _ is only a character.
  // Read-only schools are few, and left out after: the limit is on what is shown.
  const { rows } = await withBillingColumns(({ state }) => db.query(
    `${selectFindable(state)} AND strpos(lower(s.name), lower($1)) > 0
     ORDER BY strpos(lower(s.name), lower($1)), s.name LIMIT ${SEARCH_LIMIT * 5}`,
    [text],
  ));
  return rows.filter(takesPeople).slice(0, SEARCH_LIMIT).map(toFound);
}

module.exports = {
  SchoolError,
  listSchools,
  getSchool,
  getSchoolRow,
  createSchool,
  updateSchool,
  moveSchool,
  deleteSchool,
  listDirectory,
  findSchoolBySlug,
  findSchools,
  ensureSchoolEnumValue,
  checkLinkName,
  NAME_TAKEN,
  nameIsTaken,
  setSchoolStatus,
  uniqueSlug,
};
