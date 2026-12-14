// services/staffCheckIn/service.js
//
// Staff check-in: a person's own day (today, tap, absent, seen) and the
// office's (the board, and fixes with a reason). Every time is the server's;
// a client never sends a date or a time for its own tap.
//
// A tap and the pay record it implies are written in one transaction, so
// teacher_attendance (pay) and the taps can never disagree: the first
// counted check-in of a day makes it PRESENT, an absence makes it ABSENT.
// A refused tap is written and committed before the refusal is returned.

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/staffCheckIn.queries');
const { loadSchoolDays, loadWorkDays, expectedDaysFor, DEFAULT_PROFILE } = require('../staffAttendance/assembly');
const { queueStaffHoursSync } = require('../staffAttendance/sheetSync');
const { torontoNow, parseTime, instantAt, isDate } = require('./clock');
const { keyOf, matchNetwork } = require('./network');
const { describeExpected } = require('./expected');
const { summarizeDay, payStatusFor, nextAction, canMarkAbsent, tapConflict } = require('./day');
const {
  CheckInError, bad, mapEvent, byPersonDay, wifiFreeOn, loadContext, expectedFor, personName,
} = require('./context');

const SOURCES = new Set(['app', 'web']);
const NOTE_MAX = 300;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const OFF_NETWORK = "You're not on the school Wi-Fi. Connect to it and try again.";
const OUTSIDE_YEAR = 'Check-in is closed outside the school year.';

const cleanNote = (value) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > NOTE_MAX) throw bad(`Keep the note under ${NOTE_MAX} characters.`);
  return s || null;
};

/** Runs fn(client) in a transaction. */
async function inTransaction(fn) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    const result = await fn(client);
    await client.query('COMMIT');
    return result;
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

/** One person's day, read inside a transaction (or not), as events. */
async function dayEvents(run, school, userId, date) {
  const { rows } = await run.query(q.selectEvents, [school, date, date, userId]);
  return rows.map(mapEvent);
}

/** Writes the pay status the day's events imply (only when it changes). @returns whether it wrote */
async function syncPay(run, school, userId, date, summary, note = null) {
  const status = payStatusFor(summary);
  if (!status) return false;
  const { rows } = await run.query(q.syncPayStatus, [userId, date, status, school, status === 'ABSENT' ? note : null]);
  return rows.length > 0;
}

/** Does the person work this day ({ schoolDay, scheduled })? */
async function workDayOf(school, userId, date) {
  const [{ openDays }, profiles] = await Promise.all([
    loadSchoolDays(date, date, school),
    loadWorkDays(date, date, school, userId),
  ]);
  const profile = profiles.get(userId) ?? DEFAULT_PROFILE;
  return { schoolDay: openDays.length > 0, scheduled: expectedDaysFor(openDays, profile).length > 0 };
}

// ─── A person's own day ────────────────────────────────────────────────

/** Everything the check-in card and the dashboard prompt show. */
async function today({ userId, school }, ip, now = new Date()) {
  const { date } = torontoNow(now);
  const [ctx, events, seen, work] = await Promise.all([
    loadContext(school, date, date),
    dayEvents(db, school, userId, date),
    db.query(q.selectSeen, [school, date, date, userId]),
    workDayOf(school, userId, date),
  ]);
  const expected = expectedFor(ctx, userId, date);
  const summary = summarizeDay(events, { expectedMinute: expected.minute, now, isToday: true });
  const onNetwork = ctx.enabled ? !!matchNetwork(ip, ctx.networks) : null;
  const free = ctx.enabled ? wifiFreeOn(ctx.wifiFree, date) : null;
  const seenRow = seen.rows[0];
  return {
    date,
    serverNow: now.toISOString(),
    // The school checks the network (it has saved one).
    networkCheck: ctx.enabled,
    onSchoolNetwork: onNetwork,
    wifiFree: free ? { startDate: free.start_date, endDate: free.end_date, reason: free.reason ?? null } : null,
    // Would a tap from this device be taken?
    canTapHere: !ctx.enabled || onNetwork || !!free,
    schoolDay: work.schoolDay,
    scheduled: work.scheduled,
    expected: describeExpected(expected),
    summary,
    seen: seenRow ? { firstSeen: new Date(seenRow.first_seen).toISOString(), lastSeen: new Date(seenRow.last_seen).toISOString() } : null,
    nextAction: nextAction(summary),
    canMarkAbsent: canMarkAbsent(summary),
  };
}

/**
 * A person's own tap: 'in', 'out' or 'absent' (from anywhere, with an
 * optional note). Throws CheckInError: 409 when the tap doesn't fit their day,
 * 403 OFF_NETWORK when it came from outside the school network (the try is
 * kept), 400 outside the school year.
 * @returns the person's day after it, as today() gives it
 */
async function tap(user, { action, source, note } = {}, ip, now = new Date()) {
  if (!['in', 'out', 'absent'].includes(action)) throw bad('action must be in, out or absent.');
  const from = SOURCES.has(source) ? source : 'web';
  const absentNote = action === 'absent' ? cleanNote(note) : null;
  const { school, userId } = user;
  const { date } = torontoNow(now);

  const outcome = await inTransaction(async (client) => {
    // One tap a person at a time: a double tap waits, then sees the first.
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`staff-check-in:${userId}:${date}`]);
    const { rows: year } = await client.query(q.insideSchoolYear, [school, date]);
    if (year.length === 0) throw new CheckInError(400, 'OUTSIDE_YEAR', OUTSIDE_YEAR);

    const ctx = await loadContext(school, date, date, client);
    const before = summarizeDay(await dayEvents(client, school, userId, date), { now, isToday: true });
    const conflict = tapConflict(before, action);
    if (conflict) throw new CheckInError(409, conflict.code, conflict.message);

    let network = 'not_checked';
    let key = null;
    if (action !== 'absent' && ctx.enabled) {
      key = keyOf(ip);
      if (matchNetwork(ip, ctx.networks)) network = 'school';
      else if (wifiFreeOn(ctx.wifiFree, date)) network = 'waived';
      else network = 'refused';
    }
    const refused = network === 'refused';
    await client.query(q.insertEvent, [
      school, userId, date, null, action, refused ? 'refused' : 'accepted', network, key, from, null, false, null, absentNote,
    ]);
    if (refused) return { refused: true };

    const after = summarizeDay(await dayEvents(client, school, userId, date), { now, isToday: true });
    return { payChanged: await syncPay(client, school, userId, date, after, absentNote) };
  });

  if (outcome.payChanged) await queueStaffHoursSync(school);
  const day = await today(user, ip, now);
  if (outcome.refused) throw new CheckInError(403, 'OFF_NETWORK', OFF_NETWORK, day);
  return day;
}

// "Seen at school": at most one write a person a minute, whatever the clients send.
const SEEN_EVERY_MS = 60 * 1000;
const lastSeenWrite = new Map();

/**
 * SchoolMule was opened on this device: note the person as seen at school
 * when it's on the school network. History only, never a check-in, and
 * says nothing back about the network. Never throws.
 */
async function seen({ userId, school }, ip, now = new Date()) {
  const last = lastSeenWrite.get(userId);
  if (last && now - last < SEEN_EVERY_MS) return;
  lastSeenWrite.set(userId, now);
  if (lastSeenWrite.size > 5000) lastSeenWrite.clear();
  try {
    const { rows: networks } = await db.query(q.selectNetworks, [school]);
    if (!matchNetwork(ip, networks)) return;
    await db.query(q.upsertSeen, [userId, torontoNow(now).date, school, now]);
  } catch (err) {
    logger.warn({ err }, 'Could not note a staff member as seen at school');
  }
}

// ─── The office ────────────────────────────────────────────────────────

const seenOut = (row) => (row ? { firstSeen: new Date(row.first_seen).toISOString(), lastSeen: new Date(row.last_seen).toISOString() } : null);

/** Everyone's day on a date: the office's Today board. */
async function board(school, date, now = new Date()) {
  const today = torontoNow(now).date;
  if (!isDate(date)) throw bad('date must be YYYY-MM-DD.');
  if (date > today) throw bad("That day hasn't happened yet.");
  const [ctx, staff, events, seenRows, pay, { openDays }, profiles] = await Promise.all([
    loadContext(school, date, date),
    db.query(q.selectStaff, [school, null, false]),
    db.query(q.selectEvents, [school, date, date, null]),
    db.query(q.selectSeen, [school, date, date, null]),
    db.query(q.selectPayRecords, [school, date, date, null]),
    loadSchoolDays(date, date, school),
    loadWorkDays(date, date, school),
  ]);
  const eventsBy = byPersonDay(events.rows);
  const seenBy = new Map(seenRows.rows.map((r) => [r.user_id, r]));
  const payBy = new Map(pay.rows.map((r) => [r.user_id, r.status]));
  const isToday = date === today;

  const people = staff.rows.map((p) => {
    const expected = expectedFor(ctx, p.user_id, date);
    const summary = summarizeDay((eventsBy.get(`${p.user_id}|${date}`) ?? []).map(mapEvent), {
      expectedMinute: expected.minute, now, isToday,
    });
    return {
      userId: p.user_id,
      name: personName(p),
      firstName: p.first_name,
      lastName: p.last_name,
      scheduled: expectedDaysFor(openDays, profiles.get(p.user_id) ?? DEFAULT_PROFILE).length > 0,
      expected: describeExpected(expected),
      summary,
      seen: seenOut(seenBy.get(p.user_id)),
      payStatus: payBy.get(p.user_id) ?? null,
    };
  });

  const free = wifiFreeOn(ctx.wifiFree, date);
  return {
    date,
    today,
    networkCheck: ctx.enabled,
    wifiFree: free ? { startDate: free.start_date, endDate: free.end_date, reason: free.reason ?? null } : null,
    schoolDay: openDays.length > 0,
    people,
  };
}

async function requireStaffMember(run, school, userId) {
  if (!UUID_RE.test(String(userId))) throw new CheckInError(404, 'NOT_FOUND', 'Staff member not found.');
  const { rows } = await run.query(q.selectStaffMember, [userId, school]);
  if (rows.length === 0) throw new CheckInError(404, 'NOT_FOUND', 'Staff member not found.');
}

function officeReason(value) {
  const reason = typeof value === 'string' ? value.trim() : '';
  if (!reason) throw bad('Say why, so the change is clear later.', 'REASON_REQUIRED');
  if (reason.length > NOTE_MAX) throw bad(`Keep the reason under ${NOTE_MAX} characters.`);
  return reason;
}

/** The instant of an office time on a date, never in the future. */
function officeInstant(date, time, now) {
  const minute = parseTime(time);
  if (minute === null) throw bad('Time must be HH:MM.');
  const at = instantAt(date, minute);
  if (at > now) throw bad("That time hasn't happened yet.");
  return at;
}

/** One person's day for the office's fix window. */
async function personDay(school, userId, date, now = new Date()) {
  const result = await board(school, date, now);
  const person = result.people.find((p) => p.userId === userId);
  if (!person) throw new CheckInError(404, 'NOT_FOUND', 'Staff member not found.');
  return { date: result.date, today: result.today, person };
}

/**
 * The office adds a missed tap, changes one or removes one, always with a
 * reason. A change or removal is a new row; the original stays.
 *   add:    { userId, date, action, time, reason }
 *   change: { eventId, time, action?, reason }
 *   remove: { eventId, reason }
 * @returns the person's day after it
 */
async function officeFix(office, kind, body = {}, now = new Date()) {
  const { school } = office;
  const reason = officeReason(body.reason);

  const { userId, date } = await inTransaction(async (client) => {
    let target = null;
    let userId = body.userId;
    let date = body.date;
    if (kind !== 'add') {
      if (!UUID_RE.test(String(body.eventId))) throw new CheckInError(404, 'NOT_FOUND', 'That tap was not found.');
      const { rows } = await client.query(q.selectEvent, [body.eventId, school]);
      target = rows[0];
      if (!target) throw new CheckInError(404, 'NOT_FOUND', 'That tap was not found.');
      userId = target.user_id;
      date = target.work_date;
    } else if (!isDate(date)) {
      throw bad('date must be YYYY-MM-DD.');
    }
    await client.query('SELECT pg_advisory_xact_lock(hashtext($1))', [`staff-check-in:${userId}:${date}`]);
    await requireStaffMember(client, school, userId);
    if (date > torontoNow(now).date) throw bad("That day hasn't happened yet.");
    const { rows: year } = await client.query(q.insideSchoolYear, [school, date]);
    if (year.length === 0) throw new CheckInError(400, 'OUTSIDE_YEAR', 'That day is outside the school year.');

    if (target) {
      const current = summarizeDay(await dayEvents(client, school, userId, date), { now });
      if (!current.taps.some((t) => t.id === target.event_id && t.state === 'counted')) {
        throw new CheckInError(409, 'NOT_COUNTED', 'That tap was already changed or removed. Reload and try again.');
      }
    }

    let action = body.action ?? target?.action;
    if (!['in', 'out', 'absent'].includes(action)) throw bad('action must be in, out or absent.');
    let at = null;
    if (kind === 'remove') action = target.action;
    else at = officeInstant(date, body.time, now);

    await client.query(q.insertEvent, [
      school, userId, date, at, action, 'accepted', 'not_checked', null, 'office',
      target ? target.event_id : null, kind === 'remove', office.userId, reason,
    ]);
    const after = summarizeDay(await dayEvents(client, school, userId, date), { now });
    const payChanged = await syncPay(client, school, userId, date, after);
    return { userId, date, payChanged };
  }).then(async (r) => {
    if (r.payChanged) await queueStaffHoursSync(school);
    return r;
  });

  return personDay(school, userId, date, now);
}

module.exports = { today, tap, seen, board, personDay, officeFix, CheckInError, OFF_NETWORK };
