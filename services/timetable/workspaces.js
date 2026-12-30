// Free timetable workspaces: one per email, opened with a 6-digit email code
// (emailCode.js), no password and no SchoolMule account.
//
// The sign-in token is 32 random bytes (base64url). Only its SHA-256 is
// stored; it lasts TOKEN_TTL_DAYS and is replaced at every sign-in, so a
// workspace has one live token. requireWorkspace (middleware) finds the
// workspace by that hash.
//
//   newWorkspaceFields(body)  the new workspace's names, role, template and
//                             consent; null when no school name was sent (a
//                             sign-in); throws WorkspaceError when one is wrong
//   setupFrom(raw)            { setup } when valid, { setup: null, setupError }
//   openWorkspace(...)        uses the code and makes the workspace or signs
//                             in to it, in one transaction
//   findByEmail, findByToken, saveSetup, removeWorkspace, markRequest, listLeads
//   workspaceView(row), leadView(row)   the JSON shapes the web reads
//
// Marketing consent (CASL) is false unless the box was ticked, and consent_at
// is set only then. A later sign-in never changes consent or the names.
//
// The 3 free timetables belong to the email, not the workspace. Deleting a
// workspace keeps how many it used in timetable_email_runs, under
// emailKey(email) (a keyed hash: no email, no name), and a new workspace for
// the same email starts from that count. A later delete keeps the higher one.

const crypto = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const { consumeCode, emailKey } = require('./emailCode');
const { checkInput } = require('./ai/requests');
const { ReaderError } = require('./ai/errors');
const { TEMPLATES } = require('./templates');
const { FREE_RUNS, TOKEN_TTL_DAYS } = require('../../config/timetableLimits');

const TOKEN_BYTES = 32;
const TOKEN_RE = /^[A-Za-z0-9_-]{32,128}$/;
const MAX_NAME = 120;
const MAX_ROLE = 60;
const CONTROL_RE = /[\u0000-\u001f\u007f]/;
const LEADS_LIMIT = 5000;

class WorkspaceError extends Error {
  constructor(message, status = 400) {
    super(message);
    this.name = 'WorkspaceError';
    this.status = status;
  }
}

// Every column but token_hash and created_ip.
const COLUMN_LIST = [
  'id', 'email', 'school_name', 'person_name', 'role', 'template', 'setup', 'marketing_consent', 'consent_at',
  'runs_used', 'token_expires_at', 'created_at', 'last_active_at', 'move_requested_at', 'wants_more_at',
];
const COLUMNS = COLUMN_LIST.join(', ');
const T_COLUMNS = COLUMN_LIST.map((c) => `t.${c}`).join(', ');

// ─── Tokens ────────────────────────────────────────────────────────────────

const tokenHash = (token) => crypto.createHash('sha256').update(token).digest('hex');

/** A new sign-in token and the hash that is stored. */
function newToken() {
  const token = crypto.randomBytes(TOKEN_BYTES).toString('base64url');
  return { token, hash: tokenHash(token) };
}

// ─── Shapes ────────────────────────────────────────────────────────────────

const iso = (v) => (v ? new Date(v).toISOString() : null);
const runsOf = (row) => Math.max(0, Number(row.runs_used) || 0);

/** The workspace as its owner sees it (GET /workspace, verify). */
function workspaceView(row) {
  const runsUsed = runsOf(row);
  return {
    id: row.id,
    email: row.email,
    schoolName: row.school_name ?? null,
    personName: row.person_name ?? null,
    role: row.role ?? null,
    template: row.template,
    setup: row.setup ?? null,
    runsUsed,
    runsLeft: Math.max(0, FREE_RUNS - runsUsed),
    marketingConsent: row.marketing_consent === true,
    moveRequestedAt: iso(row.move_requested_at),
    wantMoreAt: iso(row.wants_more_at),
    createdAt: iso(row.created_at),
    lastActiveAt: iso(row.last_active_at),
  };
}

/** One row of the owner's leads list: never the setup. */
function leadView(row) {
  return {
    id: row.id,
    orgName: row.school_name ?? null,
    contactName: row.person_name ?? null,
    role: row.role ?? null,
    email: row.email ?? null,
    template: row.template ?? null,
    runsUsed: runsOf(row),
    scheduleCount: Number(row.schedule_count) || 0,
    marketingConsent: row.marketing_consent === true,
    moveRequestedAt: iso(row.move_requested_at),
    wantMoreAt: iso(row.wants_more_at),
    createdAt: iso(row.created_at),
    lastActiveAt: iso(row.last_active_at),
  };
}

// ─── Input ─────────────────────────────────────────────────────────────────

const isTemplate = (v) => typeof v === 'string' && Object.prototype.hasOwnProperty.call(TEMPLATES, v);
const PICK_TEMPLATE = 'Pick what you are scheduling: a school, a camp, an event or a league.';

/** A trimmed one-line string, '' when absent; throws when too long or not one line. */
function text(value, max, tooLong) {
  if (value === undefined || value === null) return '';
  if (typeof value !== 'string') throw new WorkspaceError("That name can't be read.");
  const s = value.trim();
  if (CONTROL_RE.test(s)) throw new WorkspaceError('Keep each name on one line.');
  if (s.length > max) throw new WorkspaceError(tooLong);
  return s;
}

/**
 * The fields of a new workspace from a verify body, or null when it has no
 * school name (the person only wants to sign in).
 */
function newWorkspaceFields(body) {
  const schoolName = text(body.schoolName, MAX_NAME, `Keep the name to ${MAX_NAME} characters.`);
  if (!schoolName) return null;
  const personName = text(body.personName, MAX_NAME, `Keep your name to ${MAX_NAME} characters.`);
  if (!personName) throw new WorkspaceError('Add your name.');
  const role = text(body.role, MAX_ROLE, `Keep the role to ${MAX_ROLE} characters.`) || null;

  let template = body.template;
  if (template === undefined || template === null || template === '') {
    const fromSetup = body.setup && typeof body.setup === 'object' ? body.setup.template : undefined;
    template = isTemplate(fromSetup) ? fromSetup : 'school';
  }
  if (!isTemplate(template)) throw new WorkspaceError(PICK_TEMPLATE);

  return { schoolName, personName, role, template, marketingConsent: body.marketingConsent === true };
}

/** A setup sent with verify: kept when valid; when not, the reason, so the person can fix it. */
function setupFrom(raw) {
  if (raw === undefined || raw === null) return { setup: null };
  try {
    return { setup: checkInput({ body: { setup: raw } }).setup };
  } catch (err) {
    if (err instanceof ReaderError) return { setup: null, setupError: err.message };
    throw err;
  }
}

// ─── Queries ───────────────────────────────────────────────────────────────

// A new workspace starts from the free timetables its email used before
// (a deleted workspace's count, kept under the email's key).
const INSERT_SQL = `
  INSERT INTO timetable_workspaces
    (email, school_name, person_name, role, template, setup, marketing_consent, consent_at,
     token_hash, token_expires_at, created_ip, runs_used)
  VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7::boolean, CASE WHEN $7::boolean THEN now() END,
          $8, now() + make_interval(days => $9::int), $10::inet,
          COALESCE((SELECT runs_used FROM timetable_email_runs WHERE email_key = $11), 0))
  ON CONFLICT (email) DO NOTHING
  RETURNING ${COLUMNS}`;

// What a deleted workspace leaves: its email's key and the free timetables
// used, never lowered.
const KEEP_RUNS_SQL = `
  INSERT INTO timetable_email_runs (email_key, runs_used)
  VALUES ($1, $2)
  ON CONFLICT (email_key) DO UPDATE
    SET runs_used = GREATEST(timetable_email_runs.runs_used, EXCLUDED.runs_used),
        updated_at = now()`;

// A sign-in: a new token, nothing else changes.
const ROTATE_SQL = `
  UPDATE timetable_workspaces
     SET token_hash = $2,
         token_expires_at = now() + make_interval(days => $3::int),
         last_active_at = now()
   WHERE email = $1
  RETURNING ${COLUMNS}`;

const FIND_BY_TOKEN_SQL = `
  UPDATE timetable_workspaces
     SET last_active_at = now()
   WHERE token_hash = $1 AND token_expires_at > now()
  RETURNING ${COLUMNS}`;

async function findByEmail(email) {
  const { rows } = await db.query(`SELECT ${COLUMNS} FROM timetable_workspaces WHERE email = $1`, [email]);
  return rows[0] || null;
}

/** The workspace a live token opens (and its last_active_at is now), or null. */
async function findByToken(token) {
  if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
  const { rows } = await db.query(FIND_BY_TOKEN_SQL, [tokenHash(token)]);
  return rows[0] || null;
}

/**
 * Use the checked code and open the workspace, in one transaction:
 * make it (when `create` is given and the email has none) or give it a new
 * token. Resolves { status: 'ok', row, created }, or { status: 'code_used' }
 * when another request used the code first, or { status: 'gone' } when the
 * workspace to sign in to no longer exists.
 */
async function openWorkspace({ email, code, create, tokenHash: hash, ip }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    if (!(await consumeCode(client, code))) {
      await client.query('ROLLBACK');
      return { status: 'code_used' };
    }
    let row = null;
    if (create) {
      const { rows } = await client.query(INSERT_SQL, [
        email, create.schoolName, create.personName, create.role, create.template,
        create.setup ? JSON.stringify(create.setup) : null, create.marketingConsent === true,
        hash, TOKEN_TTL_DAYS, ip || null, emailKey(email),
      ]);
      row = rows[0] || null;
    }
    const created = Boolean(row);
    // Made by another request a moment ago: this one signs in to it.
    if (!row) row = (await client.query(ROTATE_SQL, [email, hash, TOKEN_TTL_DAYS])).rows[0] || null;
    if (!row) {
      await client.query('ROLLBACK');
      return { status: 'gone' };
    }
    await client.query('COMMIT');
    return { status: 'ok', row, created };
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** Store a valid setup; the workspace's template follows it. */
async function saveSetup(id, setup) {
  const { rows } = await db.query(
    `UPDATE timetable_workspaces SET setup = $2::jsonb, template = $3 WHERE id = $1 RETURNING ${COLUMNS}`,
    [id, JSON.stringify(setup), setup.template],
  );
  return rows[0] || null;
}

/**
 * Delete the workspace and its email codes. Later tables cascade from the
 * workspace. In the same transaction, the free timetables it used are kept
 * under the email's key (only when it used any), so signing up again with
 * the same email doesn't start over.
 */
async function removeWorkspace({ id, email }) {
  const key = emailKey(email);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query('DELETE FROM timetable_email_codes WHERE email = $1', [email]);
    // The count as it is at the delete: a build counting at the same moment
    // either lands first (and is kept) or finds no workspace (and counts nothing).
    const { rows } = await client.query('DELETE FROM timetable_workspaces WHERE id = $1 RETURNING runs_used', [id]);
    const used = rows.length ? Number(rows[0].runs_used) || 0 : 0;
    if (used > 0 && key) await client.query(KEEP_RUNS_SQL, [key, used]);
    else if (used > 0) logger.warn({ workspaceId: id, runsUsed: used }, 'A deleted timetable workspace had an email with no key: its free timetables were not kept');
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

const REQUEST_COLUMNS = { move: 'move_requested_at', more: 'wants_more_at' };

/**
 * Mark a move request ('move') or a wish for more ('more') as now. `notify`
 * is true the first time, and again only a day after the last time, so a
 * button pressed over and over emails the owner once.
 */
async function markRequest(id, which) {
  const column = REQUEST_COLUMNS[which];
  if (!column) throw new Error(`Unknown workspace request: ${which}`);
  const { rows } = await db.query(
    `WITH before AS (
       SELECT id, ${column} AS was FROM timetable_workspaces WHERE id = $1 FOR UPDATE
     )
     UPDATE timetable_workspaces t
        SET ${column} = now()
       FROM before
      WHERE t.id = before.id
     RETURNING ${T_COLUMNS}, (before.was IS NULL OR before.was < now() - interval '1 day') AS notify`,
    [id],
  );
  return rows[0] || null;
}

/** The owner's leads, newest first, without the setup. */
async function listLeads() {
  const { rows } = await db.query(
    `SELECT id, email, school_name, person_name, role, template, runs_used, marketing_consent,
            move_requested_at, wants_more_at, created_at, last_active_at,
            (SELECT count(*)::int FROM timetable_schedules s WHERE s.workspace_id = timetable_workspaces.id) AS schedule_count
       FROM timetable_workspaces
      ORDER BY created_at DESC, id DESC
      LIMIT ${LEADS_LIMIT}`,
  );
  return rows;
}

module.exports = {
  WorkspaceError,
  newToken,
  tokenHash,
  workspaceView,
  leadView,
  newWorkspaceFields,
  setupFrom,
  findByEmail,
  findByToken,
  openWorkspace,
  saveSetup,
  removeWorkspace,
  markRequest,
  listLeads,
};
