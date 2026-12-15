// services/staffCheckIn/context.js
//
// What check-in reads about a school for a span of days, loaded once and
// passed around: its networks, rules, people's own times, first classes,
// Wi-Fi-free days and the school start time. Plus the row mappers and the
// error the controllers turn into a response.

const db = require('../../config/database');
const q = require('../../queries/staffCheckIn.queries');
const { loadPaySchedule } = require('../staffAttendance/assembly');
const { minuteOfTime, hhmm, isoDayOf } = require('./clock');
const { resolveExpected, firstClassIndex } = require('./expected');

class CheckInError extends Error {
  constructor(status, code, message, data) {
    super(message);
    this.status = status;
    this.code = code;
    this.data = data;
  }
}

const bad = (message, code = 'INVALID') => new CheckInError(400, code, message);

const mapSettings = (row) => ({
  expectedRule: row?.expected_rule ?? 'school_start',
  expectedMinute: minuteOfTime(row?.expected_time),
  graceMinutes: row?.grace_minutes ?? 10,
  morningReminder: row?.morning_reminder ?? true,
  leavingMinute: minuteOfTime(row?.leaving_reminder_time),
});

/** The settings as the API speaks them. */
const settingsOut = (s) => ({
  expectedRule: s.expectedRule,
  expectedTime: hhmm(s.expectedMinute),
  graceMinutes: s.graceMinutes,
  morningReminder: s.morningReminder,
  leavingReminderTime: hhmm(s.leavingMinute),
});

const mapEvent = (row) => ({
  id: row.event_id,
  userId: row.user_id,
  workDate: row.work_date,
  occurredAt: row.occurred_at,
  action: row.action,
  outcome: row.outcome,
  network: row.network,
  networkKey: row.network_key,
  source: row.source,
  correctsEventId: row.corrects_event_id,
  voids: row.voids,
  note: row.note,
  recordedByName: row.recorded_by_name,
});

/** Rows grouped by `${userId}|${date}`. */
function byPersonDay(rows, userKey = 'user_id', dateKey = 'work_date') {
  const map = new Map();
  for (const row of rows) {
    const key = `${row[userKey]}|${row[dateKey]}`;
    if (!map.has(key)) map.set(key, []);
    map.get(key).push(row);
  }
  return map;
}

/** The Wi-Fi-free range covering a date, or null. */
const wifiFreeOn = (ranges, date) => ranges.find((r) => r.start_date <= date && date <= r.end_date) ?? null;

/** A Wi-Fi-free row as the API sends it. */
const wifiFreeOut = (row) => (row ? { startDate: row.start_date, endDate: row.end_date, reason: row.reason ?? null } : null);

/** A staff_seen_days row as the API sends it. */
const seenOut = (row) => (row ? { firstSeen: new Date(row.first_seen).toISOString(), lastSeen: new Date(row.last_seen).toISOString() } : null);

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Just what a tap needs (the networks and the day's Wi-Fi-free range), on
 * the caller's connection: a tap reads it inside its transaction, and must
 * not wait on a second connection from the pool while holding one.
 */
async function loadNetworkCheck(school, date, run) {
  const [networks, wifiFree] = await Promise.all([
    run.query(q.selectNetworks, [school]),
    run.query(q.selectWifiFreeBetween, [school, date, date]),
  ]);
  return { networks: networks.rows, enabled: networks.rows.length > 0, wifiFree: wifiFree.rows };
}

/** Everything about the school check-in needs for [from, to]. */
async function loadContext(school, from, to, run = db) {
  const [networks, settings, overrides, firstClasses, wifiFree, schedule] = await Promise.all([
    run.query(q.selectNetworks, [school]),
    run.query(q.selectSettings, [school]),
    run.query(q.selectOverrides, [school]),
    run.query(q.selectFirstClasses, [school, from, to]),
    run.query(q.selectWifiFreeBetween, [school, from, to]),
    loadPaySchedule(school),
  ]);
  return {
    school,
    networks: networks.rows,
    enabled: networks.rows.length > 0,
    settings: mapSettings(settings.rows[0]),
    overrides: new Map(overrides.rows.map((r) => [r.user_id, { rule: r.rule, minute: minuteOfTime(r.expected_time) }])),
    firstClasses: firstClassIndex(firstClasses.rows),
    wifiFree: wifiFree.rows,
    workDayStart: minuteOfTime(schedule?.workDayStart ?? null),
  };
}

/** { minute, rule } for one person on one day. */
const expectedFor = (ctx, userId, date) =>
  resolveExpected({
    override: ctx.overrides.get(userId) ?? null,
    settings: ctx.settings,
    workDayStart: ctx.workDayStart,
    firstClass: ctx.firstClasses.get(userId)?.get(isoDayOf(date)) ?? null,
  });

/** Is the network check on for this school (a network saved)? */
async function isEnabled(school, run = db) {
  const { rows } = await run.query(q.selectNetworks, [school]);
  return rows.length > 0;
}

const personName = (row) => [row.first_name, row.last_name].filter(Boolean).join(' ').trim() || 'Staff member';

module.exports = {
  CheckInError,
  bad,
  mapSettings,
  settingsOut,
  mapEvent,
  byPersonDay,
  wifiFreeOn,
  loadContext,
  loadNetworkCheck,
  wifiFreeOut,
  seenOut,
  UUID_RE,
  expectedFor,
  isEnabled,
  personName,
};
