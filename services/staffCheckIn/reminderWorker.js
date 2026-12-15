// services/staffCheckIn/reminderWorker.js
//
// Once a minute, pushes the check-in reminders that are due (reminders.js)
// to staff at schools that check the network (a network saved). Only on an
// open school day, only for people who work that day, at most once a person
// a reminder a day: the reminder is written down first, and only the server
// that wrote it sends it.
//
// Runs only where STAFF_CHECK_IN_REMINDERS=true, which is set on Railway
// alone: a local backend talks to the production database and must never
// push to real staff.
//
// IMPORTANT: startWorker() must only be called from a real server process
// (see the require.main guard in server.js).

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/staffCheckIn.queries');
const pushQueue = require('../push/pushQueue');
const { loadSchoolDays, loadWorkDays, expectedDaysFor, DEFAULT_PROFILE } = require('../staffAttendance/assembly');
const { torontoNow } = require('./clock');
const { summarizeDay } = require('./day');
const { mapEvent, byPersonDay, loadContext, expectedFor } = require('./context');
const { dueReminders } = require('./reminders');

const TICK_MS = 60 * 1000;
// The day's people and rules change rarely; re-read them every 10 minutes.
const DAY_CACHE_MS = 10 * 60 * 1000;
// Nothing is due outside these Toronto hours.
const FIRST_MINUTE = 5 * 60;
const LAST_MINUTE = 21 * 60;
const UNDEFINED_TABLE = '42P01';
const PATH = '/my-attendance';

let timer = null;
let running = false;
const dayCache = new Map();

const enabled = () => process.env.STAFF_CHECK_IN_REMINDERS === 'true';

/** Who works today at a school, with their expected time, cached a while. */
async function dayOf(school, date, now) {
  const cached = dayCache.get(school);
  if (cached && cached.date === date && now - cached.at < DAY_CACHE_MS) return cached;
  const [ctx, staff, { openDays }, profiles] = await Promise.all([
    loadContext(school, date, date),
    db.query(q.selectStaff, [school, null, false]),
    loadSchoolDays(date, date, school),
    loadWorkDays(date, date, school),
  ]);
  const people = openDays.length === 0 ? [] : staff.rows
    .filter((p) => expectedDaysFor(openDays, profiles.get(p.user_id) ?? DEFAULT_PROFILE).length > 0)
    .map((p) => ({ userId: p.user_id, expectedMinute: expectedFor(ctx, p.user_id, date).minute }));
  const entry = { date, at: now, settings: ctx.settings, enabled: ctx.enabled, people };
  dayCache.set(school, entry);
  return entry;
}

/** One school's due reminders, written down and queued. @returns the number queued */
async function remindSchool(school, now) {
  const { date, minute } = torontoNow(now);
  const day = await dayOf(school, date, now);
  if (!day.enabled || day.people.length === 0) return 0;
  if (!day.settings.morningReminder && day.settings.leavingMinute === null) return 0;

  const [events, seen, sent, pay] = await Promise.all([
    db.query(q.selectEvents, [school, date, date, null]),
    db.query(q.selectSeen, [school, date, date, null]),
    db.query(q.selectSentReminders, [school, date]),
    db.query(q.selectPayRecords, [school, date, date, null]),
  ]);
  const eventsBy = byPersonDay(events.rows);
  const seenIds = new Set(seen.rows.map((r) => r.user_id));
  // Someone the office has already marked absent (a sick day, leave) isn't reminded.
  const absentIds = new Set(pay.rows.filter((r) => r.status === 'ABSENT').map((r) => r.user_id));
  const due = dueReminders({
    minute,
    settings: day.settings,
    sent: new Set(sent.rows.map((r) => `${r.user_id}:${r.kind}`)),
    people: day.people.filter((p) => !absentIds.has(p.userId)).map((p) => ({
      ...p,
      seen: seenIds.has(p.userId),
      summary: summarizeDay((eventsBy.get(`${p.userId}|${date}`) ?? []).map(mapEvent), { now, isToday: true }),
    })),
  });

  let queued = 0;
  for (const r of due) {
    const { rows } = await db.query(q.insertReminder, [r.userId, date, r.kind]);
    if (rows.length === 0) continue; // another server sent it
    queued += await pushQueue.enqueue([{
      recipientId: r.userId,
      kind: 'staff_check_in',
      category: 'reminders',
      dedupeKey: `staff-check-in:${r.kind}:${date}`,
      title: r.title,
      body: r.body,
      path: PATH,
    }]);
  }
  return queued;
}

/** One pass over every school that checks the network. @returns reminders queued */
async function tick(now = new Date()) {
  const { minute } = torontoNow(now);
  if (minute < FIRST_MINUTE || minute > LAST_MINUTE) return 0;
  const { rows } = await db.query(q.selectSchoolsWithNetworks);
  let queued = 0;
  for (const { school } of rows) {
    try {
      queued += await remindSchool(school, now);
    } catch (err) {
      logger.error({ err, school }, 'Staff check-in reminders failed for a school');
    }
  }
  return queued;
}

async function run() {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) logger.warn('Staff check-in reminders: staff_check_in_migration.sql is not applied yet');
    else logger.error({ err }, 'Staff check-in reminder worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (timer) return;
  if (!enabled()) {
    logger.info('Staff check-in reminders not started: STAFF_CHECK_IN_REMINDERS is not true');
    return;
  }
  timer = setInterval(run, TICK_MS);
  timer.unref();
  logger.info('Staff check-in reminder worker started');
}

function stopWorker() {
  clearInterval(timer);
  timer = null;
  dayCache.clear();
}

module.exports = { tick, remindSchool, startWorker, stopWorker, enabled };
