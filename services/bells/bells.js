// services/bells/bells.js
//
// The school's bells: the list, one-day changes, sounds and the pause
// switch. Everything takes the school from the caller's token. Each write
// bumps school_bell_settings.rev in its own transaction, which is how a
// bell device learns that its copy is old (services/bells/devices.js).

const crypto = require('crypto');
const db = require('../../config/database');
const supabase = require('../../config/supabaseClient');
const logger = require('../../logger');
const q = require('../../queries/bells.queries');
const plannerQueries = require('../../queries/schedulePlanner.queries');
const time = require('./time');
const { suggestBells } = require('./timetable');

const BUCKET = 'bell-sounds';
const SIGNED_URL_SECONDS = 3600;
const WINDOW_DAYS = 14;        // closed days a device is told about
const MAX_BELLS = 60;
const MAX_SOUNDS = 20;
const MAX_SOUND_MS = 10 * 60 * 1000;  // a file's length
const MAX_TRIM_MS = 60 * 60 * 1000;   // where a sound starts or ends
const MIN_PLAY_MS = 500;
const MAX_DAYS_AHEAD = 400;
const RING_SECONDS = [5, 10, 15, 20, 30, 45, 60];
const BUILTIN_SOUNDS = ['builtin:bell', 'builtin:chime', 'builtin:tone'];
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** A refusal the caller is told about. */
class BellError extends Error {
  constructor(status, code, message, extra = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.extra = extra;
  }
}
const bad = (message) => new BellError(400, 'BAD_REQUEST', message);
const notFound = (what) => new BellError(404, 'NOT_FOUND', `${what} not found`);
const requireId = (id, what) => { if (!UUID_RE.test(String(id || ''))) throw notFound(what); return id; };

const runQuery = (text, params) => db.query(text, params);

/** One school's write: its settings row is locked and `rev` bumped with it. */
async function write(school, userId, fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(q.bumpRev, [school, userId]);
    const result = await fn((text, params) => client.query(text, params));
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

// ── Reading input ─────────────────────────────────────────────────────────

const readTime = (value) => {
  if (!Number.isInteger(value) || value < 0 || value > 1439) throw bad('Choose a time for the bell.');
  return value;
};
const readDays = (value) => {
  const days = Array.isArray(value) ? [...new Set(value)] : [];
  if (days.length === 0 || days.some((d) => !Number.isInteger(d) || d < 1 || d > 7)) throw bad('Choose at least one day.');
  return days.sort((a, b) => a - b);
};
const readLabel = (value) => {
  const label = typeof value === 'string' ? value.trim() : '';
  if (label.length > 60) throw bad('A label can be up to 60 characters.');
  return label;
};
const readSeconds = (value) => {
  if (value === null || value === undefined) return null;
  if (!RING_SECONDS.includes(value)) throw bad('Choose how long the bell rings.');
  return value;
};
/** A built-in sound's key, or the id of one of this school's sounds. */
async function readSound(run, school, value) {
  const sound = value === undefined || value === null || value === '' ? 'builtin:bell' : value;
  if (BUILTIN_SOUNDS.includes(sound)) return sound;
  if (typeof sound === 'string' && UUID_RE.test(sound)) {
    const { rows } = await run(q.selectSound, [school, sound]);
    if (rows.length > 0) return sound.toLowerCase();
  }
  throw bad("That sound isn't there any more. Choose another.");
}

const listDays = (days) => {
  if (days.join('') === '12345') return 'Monday to Friday';
  const names = days.map((d) => time.DAYS[d - 1]);
  return names.length < 3 ? names.join(' and ') : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
};

async function refuseClash(run, school, { timeMin, days, enabled }, bellId = null) {
  if (!enabled) return;
  const { rows: [other] } = await run(q.selectClash, [school, timeMin, days, bellId]);
  if (!other) return;
  const shared = days.filter((d) => other.days.includes(d));
  throw new BellError(409, 'BELL_CLASH', `There's already a bell at ${time.clock(timeMin)}, ${listDays(shared)}.`);
}

// ── Shapes ────────────────────────────────────────────────────────────────

const toBell = (r) => ({
  id: r.bell_id, timeMin: r.time_min, days: r.days, label: r.label, sound: r.sound,
  ringSeconds: r.ring_seconds, enabled: r.enabled, fromTimetable: r.from_timetable,
});
const toDay = (r) => ({ date: r.date, silent: r.silent, bells: r.bells || [], note: r.note || null });

/** Signed URLs for sounds, for a page or a device to play. A sound that can't be signed has url null. */
async function withUrls(rows) {
  if (rows.length === 0) return [];
  const signed = new Map();
  try {
    const { data, error } = await supabase.storage.from(BUCKET).createSignedUrls(rows.map((r) => r.storage_path), SIGNED_URL_SECONDS);
    if (error) throw error;
    (data || []).forEach((d) => { if (d.signedUrl && !d.error) signed.set(d.path, d.signedUrl); });
  } catch (err) {
    logger.error({ err }, 'Bell sounds: could not sign URLs');
  }
  return rows.map((r) => ({
    id: r.sound_id, name: r.name, bytes: r.bytes, url: signed.get(r.storage_path) || null,
    durationMs: r.duration_ms, startMs: r.start_ms, endMs: r.end_ms,
  }));
}

// ── The schedule ──────────────────────────────────────────────────────────

const schoolOf = async (run, school) => (await run(q.selectSchool, [school])).rows[0] || null;

/** Closed days from `from` for two weeks. */
async function closedFrom(run, school, from) {
  const to = time.addDays(from, WINDOW_DAYS - 1);
  const { rows: closures } = await run(q.selectClosures, [school, from, to]);
  const { rows: years } = await run(q.selectYears, [school]);
  return { to, closed: time.closedDates({ from, to, closures, years }) };
}

/**
 * Everything that decides what rings: for a bell device, the overview card
 * and the health worker. `run` is a query function, so a caller with its own
 * connection can lend it. `bells` holds only the ones switched on.
 */
async function loadSchedule(school, { run = runQuery, now = new Date(), sounds = false } = {}) {
  const info = await schoolOf(run, school);
  const zone = time.zoneOf(info?.timezone);
  const today = time.schoolNow(zone, now);
  const settings = (await run(q.selectSettings, [school])).rows[0];
  const bells = (await run(q.selectBells, [school])).rows.map(toBell);
  const days = (await run(q.selectDays, [school, today.date])).rows.map(toDay);
  const { to, closed } = await closedFrom(run, school, today.date);
  return {
    rev: Number(settings?.rev ?? 1),
    timezone: zone,
    enabled: settings?.enabled ?? true,
    schoolName: info?.name || '',
    window: { from: today.date, to },
    bells: bells.filter((b) => b.enabled).map(({ id, timeMin, days: on, label, sound, ringSeconds }) => ({ id, timeMin, days: on, label, sound, ringSeconds })),
    days: days.map(({ date, silent, bells: list }) => ({ date, silent, bells: list })),
    closed,
    ...(sounds && { sounds: (await withUrls((await run(q.selectSounds, [school])).rows)).filter((s) => s.url).map(({ id, url, startMs, endMs }) => ({ id, url, startMs, endMs })) }),
    today,
  };
}

/** The School Bells page: all of it but the devices. */
async function loadPage(school, now = new Date()) {
  const [info, settings, bells, sounds] = await Promise.all([
    schoolOf(runQuery, school),
    db.query(q.selectSettings, [school]),
    db.query(q.selectBells, [school]),
    db.query(q.selectSounds, [school]),
  ]);
  const zone = time.zoneOf(info?.timezone);
  const { date } = time.schoolNow(zone, now);
  const [days, { to, closed }, signed, timetable] = await Promise.all([
    db.query(q.selectDays, [school, date]),
    closedFrom(runQuery, school, date),
    withUrls(sounds.rows),
    publishedSchedule(school),
  ]);
  return {
    serverNow: now.getTime(),
    timezone: zone,
    today: date,
    window: { from: date, to },
    settings: { enabled: settings.rows[0]?.enabled ?? true, rev: Number(settings.rows[0]?.rev ?? 1) },
    bells: bells.rows.map(toBell),
    days: days.rows.map(toDay),
    closed,
    sounds: signed,
    timetable: timetable ? { name: timetable.name } : null,
  };
}

// ── Bells ─────────────────────────────────────────────────────────────────

async function readBell(run, school, body = {}) {
  return {
    timeMin: readTime(body.timeMin),
    days: readDays(body.days),
    label: readLabel(body.label),
    sound: await readSound(run, school, body.sound),
    ringSeconds: readSeconds(body.ringSeconds),
    enabled: body.enabled !== false,
  };
}

async function refuseTooMany(run, school, adding) {
  const { rows: [{ n }] } = await run(q.countBells, [school]);
  if (n + adding > MAX_BELLS) throw new BellError(409, 'TOO_MANY_BELLS', `A school can have up to ${MAX_BELLS} bells.`);
}

const insert = async (run, school, userId, b, fromTimetable = false) => toBell((await run(q.insertBell, [
  school, b.label, b.timeMin, b.days, b.sound, b.ringSeconds, b.enabled, fromTimetable, userId,
])).rows[0]);

const createBell = (school, userId, body) => write(school, userId, async (run) => {
  const bell = await readBell(run, school, body);
  await refuseTooMany(run, school, 1);
  await refuseClash(run, school, bell);
  return insert(run, school, userId, bell);
});

/** Changes the fields given; the rest stay. */
const updateBell = (school, userId, bellId, body = {}) => write(school, userId, async (run) => {
  const { rows: [row] } = await run(q.selectBell, [school, requireId(bellId, 'Bell')]);
  if (!row) throw notFound('Bell');
  // Only a new sound is checked: switching a bell off must work even if its sound is gone.
  const current = toBell(row);
  const given = body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(given, k);
  const bell = {
    timeMin: has('timeMin') ? readTime(given.timeMin) : current.timeMin,
    days: has('days') ? readDays(given.days) : current.days,
    label: has('label') ? readLabel(given.label) : current.label,
    sound: has('sound') ? await readSound(run, school, given.sound) : current.sound,
    ringSeconds: has('ringSeconds') ? readSeconds(given.ringSeconds) : current.ringSeconds,
    enabled: has('enabled') ? given.enabled !== false : current.enabled,
  };
  await refuseClash(run, school, bell, bellId);
  const { rows: [saved] } = await run(q.updateBell, [
    school, bellId, bell.label, bell.timeMin, bell.days, bell.sound, bell.ringSeconds, bell.enabled, userId,
  ]);
  return toBell(saved);
});

const deleteBell = (school, userId, bellId) => write(school, userId, async (run) => {
  const { rowCount } = await run(q.deleteBell, [school, requireId(bellId, 'Bell')]);
  if (rowCount === 0) throw notFound('Bell');
});

const setEnabled = (school, userId, enabled) => {
  if (typeof enabled !== 'boolean') throw bad('Say whether the bells are on.');
  return write(school, userId, async (run) => {
    await run(q.setEnabled, [school, enabled]);
    return { enabled };
  });
};

// ── The timetable ─────────────────────────────────────────────────────────

async function publishedSchedule(school) {
  const { rows: [year] } = await db.query(q.selectActiveYear, [school]);
  if (!year) return null;
  const { rows: [schedule] } = await db.query(plannerQueries.selectPublishedSchedule, [school, year.school_year_id]);
  return schedule ? { name: schedule.name, yearId: year.school_year_id } : null;
}

/** Times in the published timetable that have no bell yet. */
async function suggestions(school) {
  const schedule = await publishedSchedule(school);
  if (!schedule) throw new BellError(404, 'NO_TIMETABLE', 'No timetable is published yet.');
  const [sessions, blocks, bells] = await Promise.all([
    db.query(plannerQueries.selectSchoolSessions, [school, schedule.yearId]),
    db.query(plannerQueries.selectMyFixedBlocks, [school, schedule.yearId]),
    db.query(q.selectBells, [school]),
  ]);
  return { name: schedule.name, bells: suggestBells({ sessions: sessions.rows, blocks: blocks.rows, bells: bells.rows.map(toBell) }) };
}

/** Adds the times the office ticked, with one sound and length for all of them. */
const addMany = (school, userId, body = {}) => write(school, userId, async (run) => {
  if (!Array.isArray(body.bells) || body.bells.length === 0) throw bad('Tick at least one time.');
  if (body.bells.length > MAX_BELLS) throw bad(`A school can have up to ${MAX_BELLS} bells.`);
  await refuseTooMany(run, school, body.bells.length);
  const added = [];
  for (const item of body.bells) {
    const bell = await readBell(run, school, { ...item, sound: body.sound, ringSeconds: body.ringSeconds, enabled: true });
    await refuseClash(run, school, bell);
    added.push(await insert(run, school, userId, bell, true));
  }
  return added;
});

// ── One-day changes ───────────────────────────────────────────────────────

async function todayOf(school) {
  const info = await schoolOf(runQuery, school);
  return time.schoolNow(time.zoneOf(info?.timezone)).date;
}

async function saveDay(school, userId, date, body = {}) {
  if (!time.isDate(date)) throw bad('Choose a date.');
  const today = await todayOf(school);
  if (date < today) throw bad('That day has passed.');
  if (date > time.addDays(today, MAX_DAYS_AHEAD)) throw bad('Choose a date within the next year.');
  const note = typeof body.note === 'string' && body.note.trim() ? body.note.trim() : null;
  if (note && note.length > 120) throw bad('A note can be up to 120 characters.');
  const silent = body.silent === true;
  const items = silent ? [] : body.bells;
  if (!Array.isArray(items) || (!silent && items.length === 0)) throw bad('Add at least one bell, or choose no bells for this day.');
  if (items.length > MAX_BELLS) throw bad(`A day can have up to ${MAX_BELLS} bells.`);
  return write(school, userId, async (run) => {
    const bells = [];
    for (const item of items) {
      const bell = {
        timeMin: readTime(item?.timeMin), label: readLabel(item?.label),
        sound: await readSound(run, school, item?.sound), ringSeconds: readSeconds(item?.ringSeconds),
      };
      if (bells.some((b) => b.timeMin === bell.timeMin)) {
        throw new BellError(409, 'BELL_CLASH', `There are two bells at ${time.clock(bell.timeMin)} on this day.`);
      }
      bells.push(bell);
    }
    bells.sort((a, b) => a.timeMin - b.timeMin);
    const { rows: [row] } = await run(q.upsertDay, [school, date, silent, JSON.stringify(bells), note, userId]);
    return toDay(row);
  });
}

async function deleteDay(school, userId, date) {
  if (!time.isDate(date)) throw bad('Choose a date.');
  return write(school, userId, async (run) => {
    const { rowCount } = await run(q.deleteDay, [school, date]);
    if (rowCount === 0) throw notFound('One-day change');
  });
}

// ── Sounds ────────────────────────────────────────────────────────────────

/** What the file really is, from its first bytes; a name can lie. */
function sniffAudio(buffer) {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;
  if (buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WAVE') return { mime: 'audio/wav', ext: 'wav' };
  const layer3 = buffer[0] === 0xff && (buffer[1] & 0xe0) === 0xe0 && (buffer[1] & 0x06) === 0x02;
  if (buffer.toString('latin1', 0, 3) === 'ID3' || layer3) return { mime: 'audio/mpeg', ext: 'mp3' };
  return null;
}

const readName = (value) => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name) throw bad('Give the sound a name.');
  if (name.length > 60) throw bad('A name can be up to 60 characters.');
  return name;
};

/** Whole milliseconds from JSON or a form field (which sends text). null when not given, NaN when not a number. */
const readMs = (value) => {
  const raw = typeof value === 'string' ? value.trim() : value;
  if (raw === null || raw === undefined || raw === '') return null;
  const n = typeof raw === 'number' || typeof raw === 'string' ? Number(raw) : NaN;
  return Number.isFinite(n) ? Math.round(n) : NaN;
};

/**
 * The part of a sound that plays: a null start is the file's start, a null
 * end its end. Not checked against the file's length: browsers measure it a
 * little differently, and a device stops at the end of the file anyway.
 */
function readTrim({ startMs, endMs } = {}) {
  const start = readMs(startMs);
  const end = readMs(endMs);
  const ok = !Number.isNaN(start) && !Number.isNaN(end)
    && (start === null || (start >= 0 && start <= MAX_TRIM_MS))
    && (end === null || (end <= MAX_TRIM_MS && end - (start ?? 0) >= MIN_PLAY_MS));
  if (!ok) throw new BellError(400, 'BAD_TRIM', 'Choose where the sound starts and ends.');
  return { startMs: start, endMs: end };
}

/** The file's length as the uploader's browser measured it; null when it didn't say. */
function readDuration(value) {
  const ms = readMs(value);
  if (ms === null) return null;
  if (Number.isNaN(ms) || ms < 1) throw bad("The sound couldn't be read. Try again.");
  if (ms > MAX_SOUND_MS) throw new BellError(400, 'SOUND_TOO_LONG', 'A sound can be up to 10 minutes long.');
  return ms;
}

const oneSound = async (row) => (await withUrls([row]))[0];

async function addSound(school, userId, { buffer, name, startMs, endMs, durationMs }) {
  const clean = readName(name);
  const kind = sniffAudio(buffer);
  if (!kind) throw new BellError(400, 'NOT_AUDIO', 'Choose an mp3 or wav file.');
  const duration = readDuration(durationMs);
  const trim = readTrim({ startMs, endMs });
  const id = crypto.randomUUID();
  const storagePath = `${school}/${id}.${kind.ext}`;
  const { error } = await supabase.storage.from(BUCKET).upload(storagePath, buffer, { contentType: kind.mime, upsert: false });
  if (error) {
    logger.error({ err: error }, 'Bell sounds: upload failed');
    throw new BellError(502, 'UPLOAD_FAILED', "The sound couldn't be uploaded. Try again.");
  }
  try {
    const row = await write(school, userId, async (run) => {
      const { rows } = await run(q.selectSounds, [school]);
      if (rows.length >= MAX_SOUNDS) throw new BellError(409, 'TOO_MANY_SOUNDS', `A school can keep up to ${MAX_SOUNDS} sounds.`);
      return (await run(q.insertSound, [
        id, school, clean, storagePath, kind.mime, buffer.length, userId, duration, trim.startMs, trim.endMs,
      ])).rows[0];
    });
    return oneSound(row);
  } catch (err) {
    await removeFile(storagePath);
    throw err;
  }
}

async function removeFile(storagePath) {
  try {
    const { error } = await supabase.storage.from(BUCKET).remove([storagePath]);
    if (error) throw error;
  } catch (err) {
    logger.warn({ err, storagePath }, 'Bell sounds: a file was left behind');
  }
}

/**
 * Renames a sound or changes the part that plays. A key left out keeps its
 * value; a null start or end goes back to the file's own. Bumps rev, so a
 * device fetches the new start and end.
 */
async function updateSound(school, userId, soundId, body = {}) {
  requireId(soundId, 'Sound');
  const given = body || {};
  const has = (k) => Object.prototype.hasOwnProperty.call(given, k);
  if (!['name', 'startMs', 'endMs'].some(has)) throw bad('Say what to change about the sound.');
  const name = has('name') ? readName(given.name) : null;
  const row = await write(school, userId, async (run) => {
    const { rows: [current] } = await run(q.selectSound, [school, soundId]);
    if (!current) throw notFound('Sound');
    const trim = readTrim({
      startMs: has('startMs') ? given.startMs : current.start_ms,
      endMs: has('endMs') ? given.endMs : current.end_ms,
    });
    return (await run(q.updateSound, [school, soundId, name ?? current.name, trim.startMs, trim.endMs])).rows[0];
  });
  return oneSound(row);
}

async function deleteSound(school, userId, soundId) {
  requireId(soundId, 'Sound');
  const today = await todayOf(school);
  const row = await write(school, userId, async (run) => {
    const { rows: uses } = await run(q.selectSoundUses, [school, soundId.toLowerCase(), today]);
    if (uses.length > 0) {
      const names = [...new Set(uses.map((u) => u.label || `the ${time.clock(u.time_min)} bell`))].slice(0, 3);
      throw new BellError(409, 'SOUND_IN_USE', `This sound is used by ${names.join(', ')}. Choose another sound there first.`);
    }
    const { rows: [gone] } = await run(q.deleteSound, [school, soundId]);
    if (!gone) throw notFound('Sound');
    return gone;
  });
  await removeFile(row.storage_path);
}

module.exports = {
  BellError, BUCKET, MAX_BELLS, RING_SECONDS, BUILTIN_SOUNDS, runQuery, requireId, readSound, readSeconds, sniffAudio,
  readTrim, readDuration,
  loadSchedule, loadPage, createBell, updateBell, deleteBell, setEnabled, suggestions, addMany,
  saveDay, deleteDay, addSound, updateSound, deleteSound,
};
