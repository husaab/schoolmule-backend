// services/bells/healthWorker.js
//
// Once a minute, notices a bell device that should be ringing and isn't,
// and emails the people who look after the bells (alertEmail.js). Quiet by
// design: only for a device that has run before, only on a day with bells,
// only from 30 minutes before the first bell to the last one, only after 3
// minutes of trouble, and once for each stretch of it (at most hourly).
//
// Runs only where BELLS_WORKER=true, which is set on Railway alone: a local
// backend talks to the production database and must never email a school.
//
// IMPORTANT: startWorker() must only be called from a real server process
// (see the require.main guard in server.js).

const db = require('../../config/database');
const logger = require('../../logger');
const q = require('../../queries/bells.queries');
const outbox = require('../email/outbox');
const bells = require('./bells');
const time = require('./time');
const { bellsForDate } = require('./resolve');
const { healthOf, ALERT_STATES } = require('./health');
const { alertRows } = require('./alertEmail');

const TICK_MS = 60 * 1000;
const LEAD_MIN = 30;
const TROUBLE_MS = 3 * 60 * 1000;
const AGAIN_MS = 60 * 60 * 1000;
const UNDEFINED_TABLE = '42P01';

let timer = null;
let running = false;

const enabled = () => process.env.BELLS_WORKER === 'true';

/** Is the school inside its bell hours right now? */
function inBellHours(schedule, at) {
  const today = bellsForDate(schedule, at.date, at.isoDay).bells;
  if (today.length === 0) return false;
  const minute = at.secOfDay / 60;
  return minute >= today[0].timeMin - LEAD_MIN && minute <= today.at(-1).timeMin;
}

async function checkDevice(device, schedule, now) {
  const at = time.schoolNow(schedule.timezone, now);
  const { state } = healthOf(device, { now, zone: schedule.timezone, today: at.date });
  if (!inBellHours(schedule, at) || !ALERT_STATES.has(state)) {
    if (device.unhealthy_since || device.alert_open) await db.query(q.clearUnhealthy, [device.device_id]);
    return false;
  }
  const { rows: [marked] } = await db.query(q.markUnhealthy, [device.device_id, now]);
  if (!marked) return false; // removed meanwhile
  const lastAlert = device.last_alert_at ? new Date(device.last_alert_at) : null;
  if (device.alert_open || now - new Date(marked.unhealthy_since) < TROUBLE_MS) return false;
  if (lastAlert && now - lastAlert < AGAIN_MS) return false;

  // The email and the note that it was queued commit together: never twice, never lost.
  const rows = await alertRows(device, marked.unhealthy_since);
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await outbox.enqueue(client, rows);
    await client.query(q.openAlert, [device.device_id, now]);
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
  logger.warn({ deviceId: device.device_id, school: device.school, state }, 'Bell device is not running; the school was emailed');
  return true;
}

/** One pass over every watched device. @returns {Promise<number>} alerts queued */
async function tick(now = new Date()) {
  const { rows } = await db.query(q.selectWatchedDevices);
  const schedules = new Map();
  let alerts = 0;
  for (const device of rows) {
    try {
      if (!schedules.has(device.school)) schedules.set(device.school, await bells.loadSchedule(device.school, { now }));
      if (await checkDevice(device, schedules.get(device.school), now)) alerts += 1;
    } catch (err) {
      logger.error({ err, deviceId: device.device_id }, 'Bell health check failed for a device');
    }
  }
  if (alerts > 0) outbox.kick();
  return alerts;
}

async function run() {
  if (running) return;
  running = true;
  try {
    await tick();
  } catch (err) {
    if (err.code === UNDEFINED_TABLE) logger.warn('Bell health worker: school_bells_migration.sql is not applied yet');
    else logger.error({ err }, 'Bell health worker failed');
  } finally {
    running = false;
  }
}

function startWorker() {
  if (!enabled() || timer) return;
  timer = setInterval(run, TICK_MS);
  timer.unref();
  logger.info('Bell health worker started');
}

function stopWorker() {
  clearInterval(timer);
  timer = null;
}

module.exports = { tick, startWorker, stopWorker, enabled };
