// services/staffCheckIn/setup.js
//
// The office's check-in settings (Staff Attendance → Check-in settings):
//   - the school's networks; "Add the network I'm on now" saves the address
//     of the device asking, so nobody types or even sees an address to add one
//   - days the Wi-Fi isn't needed (it's down, staff are on a trip)
//   - when staff are expected in: the school's rule and each person's own
//   - the reminders
// Every change answers with the whole settings page again.

const db = require('../../config/database');
const q = require('../../queries/staffCheckIn.queries');
const { loadPaySchedule } = require('../staffAttendance/assembly');
const { torontoNow, parseTime, hhmm, isDate, addDays, minuteOfTime } = require('./clock');
const { keyOf, familyOf, isPublic, normalizeIp } = require('./network');
const { CheckInError, bad, mapSettings, settingsOut, personName } = require('./context');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const RULES = new Set(['school_start', 'fixed', 'first_class']);
const PERSON_RULES = new Set(['fixed', 'first_class']);
const MAX_FREE_SPAN = 31;
const notFound = (what) => new CheckInError(404, 'NOT_FOUND', `${what} not found.`);

/** The settings page: everything at once. */
async function load(school, ip, now = new Date()) {
  const today = torontoNow(now).date;
  const [networks, settings, overrides, freeDays, staff, schedule] = await Promise.all([
    db.query(q.selectNetworks, [school]),
    db.query(q.selectSettings, [school]),
    db.query(q.selectOverrides, [school]),
    db.query(q.selectWifiFreeDays, [school, today]),
    db.query(q.selectStaff, [school, null, false]),
    loadPaySchedule(school),
  ]);
  const deviceKey = keyOf(ip);
  const savedAs = networks.rows.find((n) => n.network_key === deviceKey) ?? null;
  const own = new Map(overrides.rows.map((r) => [r.user_id, r]));
  return {
    today,
    networks: networks.rows.map((n) => ({ id: n.network_id, label: n.label, address: n.network_key, family: n.family, createdAt: n.created_at })),
    // The device asking: can it be saved, and is it already?
    device: { address: deviceKey, usable: !!deviceKey && isPublic(ip), savedAs: savedAs ? savedAs.network_id : null },
    settings: settingsOut(mapSettings(settings.rows[0])),
    workDayStart: schedule?.workDayStart ?? null,
    wifiFreeDays: freeDays.rows.map((d) => ({ id: d.free_day_id, startDate: d.start_date, endDate: d.end_date, reason: d.reason ?? null })),
    people: staff.rows.map((p) => {
      const o = own.get(p.user_id);
      return {
        userId: p.user_id,
        name: personName(p),
        override: o ? { rule: o.rule, time: hhmm(minuteOfTime(o.expected_time)) } : null,
      };
    }),
  };
}

// ─── Networks ──────────────────────────────────────────────────────────

const cleanLabel = (value, fallback) => {
  const s = typeof value === 'string' ? value.trim() : '';
  if (s.length > 80) throw bad('Keep the name under 80 characters.');
  return s || fallback;
};

/** Saves the network of the device asking. */
async function addNetwork(office, ip, body = {}) {
  const key = keyOf(ip);
  if (!key || !isPublic(ip)) {
    throw new CheckInError(400, 'ADDRESS_UNUSABLE', "This device's network can't be saved. Make sure it's on the school Wi-Fi, not mobile data or a VPN, and try again.");
  }
  const { rows } = await db.query(q.insertNetwork, [
    office.school, cleanLabel(body.label, 'School Wi-Fi'), key, familyOf(normalizeIp(ip)), office.userId,
  ]);
  if (rows.length === 0) throw new CheckInError(409, 'ALREADY_SAVED', 'This network is already saved.');
}

async function renameNetwork(office, id, body = {}) {
  if (!UUID_RE.test(String(id))) throw notFound('Network');
  const label = cleanLabel(body.label, '');
  if (!label) throw bad('Give the network a name.');
  const { rows } = await db.query(q.updateNetworkLabel, [id, office.school, label]);
  if (rows.length === 0) throw notFound('Network');
}

async function removeNetwork(office, id) {
  if (!UUID_RE.test(String(id))) throw notFound('Network');
  const { rows } = await db.query(q.deleteNetwork, [id, office.school]);
  if (rows.length === 0) throw notFound('Network');
}

// ─── Days the Wi-Fi isn't needed ───────────────────────────────────────

function readFreeDay(body, today) {
  const startDate = body.startDate;
  const endDate = body.endDate || startDate;
  if (!isDate(startDate) || !isDate(endDate)) throw bad('Pick a day.');
  if (endDate < startDate) throw bad('The last day is before the first.');
  if (endDate < today) throw bad("That day has passed. Pick today or a day to come.");
  if (startDate > addDays(today, 365)) throw bad('Pick a day within the next year.');
  if (addDays(startDate, MAX_FREE_SPAN) < endDate) throw bad(`Pick at most ${MAX_FREE_SPAN + 1} days at a time.`);
  const reason = typeof body.reason === 'string' ? body.reason.trim() : '';
  if (reason.length > 200) throw bad('Keep the reason under 200 characters.');
  return { startDate, endDate, reason: reason || null };
}

async function addFreeDay(office, body = {}, now = new Date()) {
  const d = readFreeDay(body, torontoNow(now).date);
  await db.query(q.insertWifiFreeDay, [office.school, d.startDate, d.endDate, d.reason, office.userId]);
}

async function updateFreeDay(office, id, body = {}, now = new Date()) {
  if (!UUID_RE.test(String(id))) throw notFound('Day');
  const d = readFreeDay(body, torontoNow(now).date);
  const { rows } = await db.query(q.updateWifiFreeDay, [id, office.school, d.startDate, d.endDate, d.reason]);
  if (rows.length === 0) throw notFound('Day');
}

async function removeFreeDay(office, id) {
  if (!UUID_RE.test(String(id))) throw notFound('Day');
  const { rows } = await db.query(q.deleteWifiFreeDay, [id, office.school]);
  if (rows.length === 0) throw notFound('Day');
}

// ─── Expected times and reminders ──────────────────────────────────────

function readTime(value, what) {
  if (value === null || value === undefined || value === '') return null;
  const minute = parseTime(value);
  if (minute === null) throw bad(`${what} must be HH:MM.`);
  return hhmm(minute);
}

async function saveSettings(office, body = {}) {
  const rule = body.expectedRule;
  if (!RULES.has(rule)) throw bad('Pick when staff are expected in.');
  const time = readTime(body.expectedTime, 'The check-in time');
  if (rule === 'fixed' && !time) throw bad('Set the time staff are expected in.');
  const grace = Number(body.graceMinutes);
  if (!Number.isInteger(grace) || grace < 0 || grace > 120) throw bad('Grace must be 0 to 120 minutes.');
  if (typeof body.morningReminder !== 'boolean') throw bad('morningReminder must be true or false.');
  const leaving = readTime(body.leavingReminderTime, 'The leaving reminder');
  await db.query(q.upsertSettings, [
    office.school, rule, rule === 'fixed' ? time : null, grace, body.morningReminder, leaving, office.userId,
  ]);
}

async function setOverride(office, userId, body = {}) {
  if (!UUID_RE.test(String(userId))) throw notFound('Staff member');
  const { rows } = await db.query(q.selectStaffMember, [userId, office.school]);
  if (rows.length === 0) throw notFound('Staff member');
  if (!PERSON_RULES.has(body.rule)) throw bad('Pick a set time or their first class.');
  const time = body.rule === 'fixed' ? readTime(body.time, 'The time') : null;
  if (body.rule === 'fixed' && !time) throw bad('Set their time.');
  await db.query(q.upsertOverride, [userId, office.school, body.rule, time, office.userId]);
}

async function clearOverride(office, userId) {
  if (!UUID_RE.test(String(userId))) throw notFound('Staff member');
  await db.query(q.deleteOverride, [userId, office.school]);
}

module.exports = {
  load,
  addNetwork,
  renameNetwork,
  removeNetwork,
  addFreeDay,
  updateFreeDay,
  removeFreeDay,
  saveSettings,
  setOverride,
  clearOverride,
};
