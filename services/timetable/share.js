// Share links for a free workspace's saved timetables, and what a shared or
// downloaded timetable shows: names, days and lessons, nothing else.
//
//   tokenFor(scheduleId, version) -> 32 characters: 24 bytes of
//       HMAC-SHA256(key, "<scheduleId>:<version>"), base64url. Sharing again
//       gives the same link, so links already sent keep working; turning the
//       link off moves the version on, so the next share is a new link.
//   hashToken(token)                 -> its SHA-256 (hex), the only thing stored
//   isTokenShape(token)              -> true for 32 base64url characters
//   shareUrl(token)                  -> FRONTEND_URL + /timetable/<token> (the web's share page)
//   shareSchedule(workspaceId, id)   -> the token, or null (not this workspace's timetable)
//   unshareSchedule(workspaceId, id) -> true, or false (not found)
//   findShared(token)                -> { id, workspaceId, title, sessions, setup, schoolName } or null
//   sharedView({ title, schoolName, setup, sessions }) -> GET /share/:token's reply
//   exportArgs({ title, schoolName, setup, sessions, view }) -> scheduleDoc's arguments for a download
//
// The key is TIMETABLE_SHARE_KEY (32 characters or more) or, when that isn't
// set, a key derived from JWT_SECRET for this one purpose. A token is never
// stored or logged; a lookup is by its hash, then the token is checked
// against the timetable's current version in constant time.
//
// What a shared page gets is built from the run's setup_snapshot: the names
// of the classes, teachers, rooms and lessons, the days with their hours and
// breaks, and the lessons. Never the rules, how often lessons come, a
// person's role, email or notes, the setup's own text, or anything of the
// workspace but its school's name.

const crypto = require('crypto');
const db = require('../../config/database');
const { TEMPLATES, wordsFor } = require('./templates');
const { expandPairings } = require('./roundRobin');
const { isUuid } = require('./runs');

const TOKEN_BYTES = 24;
const TOKEN_RE = /^[A-Za-z0-9_-]{32}$/;
const MIN_KEY_CHARS = 32;
const KEY_LABEL = 'timetable-share';

const GONE = "This link doesn't work any more. Ask for a new one.";

// ─── Tokens ────────────────────────────────────────────────────────────────

function shareKey() {
  const key = process.env.TIMETABLE_SHARE_KEY;
  if (key) {
    // A short key is a mistake in the config: say so, never what it is.
    if (key.length < MIN_KEY_CHARS) {
      const err = new Error(`TIMETABLE_SHARE_KEY must be at least ${MIN_KEY_CHARS} characters. Set a longer random value, or unset it.`);
      err.name = 'ConfigError';
      throw err;
    }
    return key;
  }
  const jwtSecret = process.env.JWT_SECRET;
  if (!jwtSecret) {
    const err = new Error('TIMETABLE_SHARE_KEY or JWT_SECRET must be set');
    err.name = 'ConfigError';
    throw err;
  }
  return crypto.createHmac('sha256', jwtSecret).update(KEY_LABEL).digest();
}

const tokenFor = (scheduleId, version) =>
  crypto.createHmac('sha256', shareKey()).update(`${scheduleId}:${version}`).digest().subarray(0, TOKEN_BYTES).toString('base64url');

const hashToken = (token) => crypto.createHash('sha256').update(token).digest('hex');

const isTokenShape = (token) => typeof token === 'string' && TOKEN_RE.test(token);

function sameToken(a, b) {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && crypto.timingSafeEqual(x, y);
}

const shareUrl = (token) => `${(process.env.FRONTEND_URL || '').replace(/\/+$/, '')}/timetable/${token}`;

// ─── The database ──────────────────────────────────────────────────────────

const VERSION_SQL = 'SELECT id, share_version FROM timetable_schedules WHERE id = $1 AND workspace_id = $2';
// Only while the version is still the one the token was made from: a link
// turned off meanwhile must not come back to life.
const SET_HASH_SQL = `
  UPDATE timetable_schedules SET share_token_hash = $3
   WHERE id = $1 AND workspace_id = $2 AND share_version = $4
  RETURNING id`;
const UNSHARE_SQL = `
  UPDATE timetable_schedules SET share_version = share_version + 1, share_token_hash = NULL
   WHERE id = $1 AND workspace_id = $2
  RETURNING id`;
const FIND_SQL = `
  SELECT s.id, s.workspace_id, s.title, s.sessions, s.share_version, r.setup_snapshot, w.school_name
    FROM timetable_schedules s
    JOIN timetable_runs r ON r.id = s.run_id
    JOIN timetable_workspaces w ON w.id = s.workspace_id
   WHERE s.share_token_hash = $1`;

const TRIES = 3;

async function shareSchedule(workspaceId, scheduleId) {
  if (!isUuid(scheduleId)) return null;
  for (let i = 0; i < TRIES; i++) {
    const { rows } = await db.query(VERSION_SQL, [scheduleId, workspaceId]);
    if (!rows.length) return null;
    const version = Number(rows[0].share_version) || 0;
    // The id as the database has it (lower case), which is what findShared
    // checks a token against: an upper-case id in the address still works.
    const token = tokenFor(rows[0].id, version);
    const set = await db.query(SET_HASH_SQL, [scheduleId, workspaceId, hashToken(token), version]);
    if (set.rows.length) return token;
  }
  throw new Error('The share link kept changing while it was being made');
}

async function unshareSchedule(workspaceId, scheduleId) {
  if (!isUuid(scheduleId)) return false;
  const { rows } = await db.query(UNSHARE_SQL, [scheduleId, workspaceId]);
  return rows.length === 1;
}

async function findShared(token) {
  if (!isTokenShape(token)) return null;
  const { rows } = await db.query(FIND_SQL, [hashToken(token)]);
  const row = rows[0];
  if (!row) return null;
  // The hash matched. The token must also be this timetable's for its version
  // now, under today's key: a changed key ends every link.
  if (!sameToken(tokenFor(row.id, Number(row.share_version) || 0), token)) return null;
  return {
    id: row.id,
    workspaceId: row.workspace_id,
    title: row.title,
    sessions: row.sessions,
    setup: row.setup_snapshot,
    schoolName: row.school_name ?? null,
  };
}

// ─── What a shared or downloaded timetable shows ───────────────────────────

const isObj = (v) => typeof v === 'object' && v !== null && !Array.isArray(v);
const list = (v) => (Array.isArray(v) ? v : []);
const str = (v) => (typeof v === 'string' ? v : '');
const strings = (v) => list(v).filter((x) => typeof x === 'string');
const isSpan = (r) => isObj(r) && Number.isInteger(r.startMin) && Number.isInteger(r.endMin);
const templateOf = (setup) =>
  (isObj(setup) && Object.prototype.hasOwnProperty.call(TEMPLATES, setup.template) ? setup.template : 'school');

const named = (items) => list(items).filter((n) => isObj(n) && typeof n.id === 'string').map((n) => ({ id: n.id, name: str(n.name) }));

function games(setup) {
  try {
    return expandPairings(setup);
  } catch {
    return [];
  }
}

/** The names a grid draws: classes, teachers, rooms, and each lesson's name, classes and room. */
function setupNames(setup) {
  const s = isObj(setup) ? setup : {};
  const activities = [...list(s.activities), ...games(s)]
    .filter((a) => isObj(a) && typeof a.id === 'string')
    .map((a) => ({
      id: a.id,
      name: str(a.name),
      groupIds: strings(a.groupIds),
      ...(typeof a.placeId === 'string' && a.placeId ? { placeId: a.placeId } : {}),
    }));
  return { groups: named(s.groups), people: named(s.people), places: named(s.places), activities };
}

/**
 * The days with their hours and breaks. `iso` is the day number the build
 * gave its lessons (services/timetable/compile.js): the weekday for a school,
 * 1, 2, 3... in order for the other templates.
 */
function setupDays(setup) {
  if (!isObj(setup)) return [];
  const weekdays = (TEMPLATES[templateOf(setup)] || TEMPLATES.school).dayMode === 'weekday';
  return list(setup.days)
    .map((d, i) => {
      if (!isObj(d)) return null;
      const iso = weekdays ? d.iso : i + 1;
      if (!Number.isInteger(iso)) return null;
      return {
        id: str(d.id),
        label: str(d.label),
        iso,
        ranges: list(d.ranges).filter(isSpan).map((r) => ({ startMin: r.startMin, endMin: r.endMin })),
        breaks: list(d.breaks).filter(isSpan).map((b) => ({
          id: str(b.id),
          label: str(b.label),
          startMin: b.startMin,
          endMin: b.endMin,
          ...(strings(b.groupIds).length ? { groupIds: strings(b.groupIds) } : {}),
        })),
      };
    })
    .filter(Boolean);
}

/** Each lesson with only what a grid needs, and whole numbers where numbers go. */
function cleanSessions(sessions) {
  return list(sessions).flatMap((s) => {
    if (!isObj(s) || typeof s.courseId !== 'string' || typeof s.classGroupId !== 'string') return [];
    if (!['sessionIndex', 'day', 'startMin', 'endMin'].every((k) => Number.isInteger(s[k]))) return [];
    const out = { courseId: s.courseId, sessionIndex: s.sessionIndex };
    if (typeof s.courseName === 'string') out.courseName = s.courseName;
    out.classGroupId = s.classGroupId;
    if (strings(s.classGroupIds).length) out.classGroupIds = strings(s.classGroupIds);
    out.teacherId = str(s.teacherId);
    out.roomId = typeof s.roomId === 'string' && s.roomId ? s.roomId : null;
    out.day = s.day;
    out.startMin = s.startMin;
    out.endMin = s.endMin;
    return [out];
  });
}

/** GET /share/:token: { title, schoolName, template, setupNames, sessions, days }. */
function sharedView({ title, schoolName, setup, sessions }) {
  return {
    title: str(title),
    schoolName: typeof schoolName === 'string' && schoolName.trim() ? schoolName : null,
    template: templateOf(setup),
    setupNames: setupNames(setup),
    sessions: cleanSessions(sessions),
    days: setupDays(setup),
  };
}

const VIEW_LIST = { class: 'groups', teacher: 'people', room: 'places' };

/**
 * The arguments services/scheduleExport.js scheduleDoc takes for one of
 * these timetables: its own names and days, lists in the setup's order, a
 * lesson nobody leads never named, the grid from the day's opening to its close.
 */
function exportArgs({ title, schoolName, setup, sessions, view }) {
  const names = setupNames(setup);
  const lessons = cleanSessions(sessions);
  const open = setupDays(setup).filter((d) => d.ranges.length > 0);
  const starts = [...open.flatMap((d) => d.ranges.map((r) => r.startMin)), ...lessons.map((s) => s.startMin)];
  const ends = [...open.flatMap((d) => d.ranges.map((r) => r.endMin)), ...lessons.map((s) => s.endMin)];
  const words = wordsFor(templateOf(setup));
  return {
    sessions: lessons,
    names: {
      ...names,
      days: open.map((d) => ({ iso: d.iso, label: d.label })),
      unknown: { person: null, group: null },
    },
    view,
    title: str(title),
    schoolName: typeof schoolName === 'string' ? schoolName : '',
    order: 'list',
    ...(starts.length ? { range: { startMin: Math.min(...starts), endMin: Math.max(...ends) } } : {}),
    emptyTitle: `No ${words.many[VIEW_LIST[view] || 'groups']} in this timetable`,
  };
}

module.exports = {
  GONE,
  tokenFor,
  hashToken,
  isTokenShape,
  shareUrl,
  shareSchedule,
  unshareSchedule,
  findShared,
  setupNames,
  setupDays,
  cleanSessions,
  sharedView,
  exportArgs,
};
