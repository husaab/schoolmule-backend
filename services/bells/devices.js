// services/bells/devices.js
//
// The tablet or computer by the speakers. The office makes a device and
// reads out an 8-character code; typing it on the device swaps it for a
// random token, kept here only as a hash. The token opens nothing but
// /api/bells/device, never expires, and dies with the row. Nobody is signed
// in on a bell device, so a 7-day session can't silence the school.
//
// The device asks for news every few seconds (sync): it says how it is, and
// gets the schedule when its copy is old and Ring now when there is one. A
// command lives 20 seconds: one that can't be delivered must never ring later.

const crypto = require('crypto');
const db = require('../../config/database');
const q = require('../../queries/bells.queries');
const bells = require('./bells');
const time = require('./time');
const { healthOf } = require('./health');

const { BellError, requireId } = bells;
const TOKEN_PREFIX = 'smbd_';
const CODE_MINUTES = 10;
const COMMAND_SECONDS = 20;
const SEEN_EVERY_MS = 20 * 1000;
const MAX_DEVICES = 5;
// No 0/O, 1/I/L: the code is read aloud and typed on a tablet.
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const PLATFORMS = ['web', 'ios', 'android'];

const hash = (value) => crypto.createHash('sha256').update(value).digest('hex');
const cleanCode = (value) => String(value || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
const newCode = () => Array.from({ length: 8 }, () => ALPHABET[crypto.randomInt(ALPHABET.length)]).join('');
const showCode = (code) => `${code.slice(0, 4)}-${code.slice(4)}`;
const isToken = (value) => typeof value === 'string' && value.startsWith(TOKEN_PREFIX) && value.length < 100;

const readName = (value) => {
  const name = typeof value === 'string' ? value.trim() : '';
  if (!name || name.length > 40) throw new BellError(400, 'BAD_REQUEST', 'Give the device a name of up to 40 characters.');
  return name;
};

/** How the last Ring now (or Stop) went: 'pending' until the device answers or its 20 seconds run out. */
function commandOf(row, now) {
  const c = row.command;
  if (!c) return null;
  const answered = row.command_result && row.command_result.id === c.id ? row.command_result.state : null;
  return { id: c.id, kind: c.kind, state: answered || (new Date(c.expiresAt) > now ? 'pending' : 'expired') };
}

function toDevice(row, at) {
  const s = row.status || {};
  return {
    id: row.device_id,
    name: row.name,
    platform: row.platform,
    paired: Boolean(row.token_hash),
    // A code was given out and not used yet (it may have run out).
    codeWaiting: Boolean(row.pair_code_hash),
    lastSeenAt: row.last_seen_at,
    health: healthOf(row, at),
    lastRing: s.lastRing || null,
    missed: s.missed || [],
    command: commandOf(row, at.now),
  };
}

/** Where a school's devices are judged from: now, its zone, its date. */
async function vantage(school, now = new Date()) {
  const { rows: [info] } = await db.query(q.selectSchool, [school]);
  const zone = time.zoneOf(info?.timezone);
  return { now, zone, today: time.schoolNow(zone, now).date };
}

async function listDevices(school, now = new Date()) {
  const [{ rows }, at] = await Promise.all([db.query(q.selectDevices, [school]), vantage(school, now)]);
  return rows.map((r) => toDevice(r, at));
}

const freshCode = () => {
  const code = newCode();
  return { code, codeHash: hash(code), expiresAt: new Date(Date.now() + CODE_MINUTES * 60 * 1000) };
};

async function createDevice(school, userId, name) {
  const clean = readName(name);
  const { rows } = await db.query(q.selectDevices, [school]);
  if (rows.length >= MAX_DEVICES) throw new BellError(409, 'TOO_MANY_DEVICES', `A school can have up to ${MAX_DEVICES} bell devices. Remove one first.`);
  const { code, codeHash, expiresAt } = freshCode();
  const { rows: [row] } = await db.query(q.insertDevice, [school, clean, codeHash, expiresAt, userId]);
  return { device: toDevice(row, await vantage(school)), pairingCode: showCode(code), expiresAt };
}

/** A new code for a device: the last one ran out, or the tablet was wiped. The old token works until the code is used. */
async function newPairingCode(school, deviceId) {
  const { code, codeHash, expiresAt } = freshCode();
  const { rows: [row] } = await db.query(q.setPairCode, [school, requireId(deviceId, 'Device'), codeHash, expiresAt]);
  if (!row) throw new BellError(404, 'NOT_FOUND', 'Device not found');
  return { device: toDevice(row, await vantage(school)), pairingCode: showCode(code), expiresAt };
}

async function renameDevice(school, deviceId, name) {
  const { rows: [row] } = await db.query(q.renameDevice, [school, requireId(deviceId, 'Device'), readName(name)]);
  if (!row) throw new BellError(404, 'NOT_FOUND', 'Device not found');
  return toDevice(row, await vantage(school));
}

async function deleteDevice(school, deviceId) {
  const { rowCount } = await db.query(q.deleteDevice, [school, requireId(deviceId, 'Device')]);
  if (rowCount === 0) throw new BellError(404, 'NOT_FOUND', 'Device not found');
}

/** Ring now or Stop, for every paired device or the ones named. */
async function sendCommand(school, userId, kind, body = {}) {
  let deviceIds = null;
  if (body.deviceIds !== undefined) {
    if (!Array.isArray(body.deviceIds) || body.deviceIds.length === 0) throw new BellError(400, 'BAD_REQUEST', 'Choose a device.');
    deviceIds = body.deviceIds.map((id) => requireId(id, 'Device'));
  }
  const command = { id: crypto.randomUUID(), kind, by: userId, expiresAt: new Date(Date.now() + COMMAND_SECONDS * 1000).toISOString() };
  if (kind === 'ring') {
    command.sound = await bells.readSound(bells.runQuery, school, body.sound);
    command.ringSeconds = bells.readSeconds(body.ringSeconds);
  }
  const { rows } = await db.query(q.setCommand, [school, JSON.stringify(command), deviceIds]);
  if (rows.length === 0) throw new BellError(409, 'NO_DEVICE', "There's no bell device to ring yet. Add one first.");
  return { commandId: command.id, expiresAt: command.expiresAt, deviceIds: rows.map((r) => r.device_id) };
}

// ── From the device ───────────────────────────────────────────────────────

async function pair({ code, platform, appVersion } = {}) {
  const clean = cleanCode(code);
  const refused = new BellError(400, 'BAD_CODE', "That code isn't right, or it has run out. Ask for a new one.");
  if (clean.length !== 8) throw refused;
  const token = TOKEN_PREFIX + crypto.randomBytes(32).toString('base64url');
  const { rows: [row] } = await db.query(q.pairDevice, [
    hash(clean), hash(token), PLATFORMS.includes(platform) ? platform : null, text(appVersion, 20),
  ]);
  if (!row) throw refused;
  return { token, deviceId: row.device_id, name: row.name, schoolName: row.school_name };
}

/** The device a token belongs to, or null. */
async function findByToken(token) {
  if (!isToken(token)) return null;
  const { rows: [row] } = await db.query(q.selectDeviceByToken, [hash(token)]);
  return row || null;
}

const text = (value, max) => (typeof value === 'string' && value ? value.slice(0, max) : null);
const moment = (v) => (v && time.isDate(v.date) && Number.isInteger(v.timeMin) && v.timeMin >= 0 && v.timeMin < 1440 ? { date: v.date, timeMin: v.timeMin } : null);

/** The device's report, kept to the fields we use: it's shown to the office. */
function cleanStatus(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  const ring = moment(s.lastRing);
  return {
    running: s.running === true,
    audio: s.audio === 'blocked' ? 'blocked' : 'ok',
    foreground: s.foreground !== false,
    keepAwake: s.keepAwake === true,
    // The app rings with the screen off: 'ok', or 'limited' while its setup on the device isn't finished.
    background: s.background === 'ok' || s.background === 'limited' ? s.background : null,
    // To the nearest 5 seconds, so a wobble isn't a change worth saving.
    clockOffsetMs: Number.isFinite(s.clockOffsetMs) ? Math.round(s.clockOffsetMs / 5000) * 5000 : null,
    nextBell: moment(s.nextBell),
    lastRing: ring && { ...ring, at: Number.isFinite(s.lastRing.at) ? s.lastRing.at : null, lateSec: Number.isFinite(s.lastRing.lateSec) ? Math.max(0, Math.round(s.lastRing.lateSec)) : 0 },
    missed: (Array.isArray(s.missed) ? s.missed : []).map(moment).filter(Boolean).slice(-10),
  };
}

const COMMAND_STATES = ['rang', 'stopped', 'failed'];
function cleanResult(raw) {
  if (!raw || typeof raw.id !== 'string' || !COMMAND_STATES.includes(raw.state)) return null;
  return { id: raw.id.slice(0, 40), state: raw.state, at: new Date().toISOString() };
}

// Postgres hands JSON back with its keys in another order.
const stable = (value) => JSON.stringify(value, (_k, v) => (v && typeof v === 'object' && !Array.isArray(v)
  ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => (a < b ? -1 : 1))) : v));

/**
 * One poll. `device` is the row findByToken gave.
 * One read per poll; a write only when something changed or 20 s passed.
 */
async function sync(device, body = {}, now = new Date()) {
  const status = cleanStatus(body.status);
  const result = cleanResult(body.result);
  const seen = device.last_seen_at ? new Date(device.last_seen_at) : null;
  if (result || !seen || now - seen > SEEN_EVERY_MS || stable(status) !== stable(device.status || {})) {
    await db.query(q.touchDevice, [
      device.device_id, JSON.stringify(status),
      PLATFORMS.includes(body.status?.platform) ? body.status.platform : null,
      text(body.status?.version, 20), status.running, result && JSON.stringify(result),
    ]);
  }

  const c = device.command;
  const answered = c && ((device.command_result && device.command_result.id === c.id) || (result && result.id === c.id));
  const command = c && !answered && new Date(c.expiresAt) > now
    ? { id: c.id, kind: c.kind, ...(c.kind === 'ring' && { sound: c.sound, ringSeconds: c.ringSeconds ?? null }) }
    : null;

  const rev = Number(device.rev);
  const answer = { serverNow: Date.now(), rev, name: device.name, command };
  if (body.full === true || body.rev !== rev) {
    const { today, ...schedule } = await bells.loadSchedule(device.school, { now, sounds: true });
    answer.rev = schedule.rev;
    answer.schedule = schedule;
  }
  return answer;
}

module.exports = {
  COMMAND_SECONDS, MAX_DEVICES, TOKEN_PREFIX, hash, cleanCode, cleanStatus, cleanResult, commandOf,
  listDevices, createDevice, newPairingCode, renameDevice, deleteDevice, sendCommand, pair, findByToken, sync,
};
