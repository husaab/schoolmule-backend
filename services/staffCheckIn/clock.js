// services/staffCheckIn/clock.js
//
// School time for staff check-in. Every school is in Ontario and staff
// attendance has always used Toronto's day (assembly.torontoToday), so check-in
// does too: a tap's work_date, "today", and the minute of the day a time is
// compared at are all Toronto's, whatever the server's own clock zone. Pure.

const { schoolNow, clock } = require('../bells/time');

const ZONE = 'America/Toronto';
const TIME_RE = /^([01]\d|2[0-3]):([0-5]\d)$/;

/** { date: 'YYYY-MM-DD', isoDay (Monday = 1), minute (of the day) } in Toronto at an instant. */
function torontoNow(at = new Date()) {
  const { date, isoDay, secOfDay } = schoolNow(ZONE, at);
  return { date, isoDay, minute: Math.floor(secOfDay / 60) };
}

/** Minute of the Toronto day an instant falls on. */
const minuteOf = (at) => torontoNow(new Date(at)).minute;

/** 'HH:MM' -> minute of the day, or null when it isn't a 24-hour time. */
function parseTime(value) {
  const m = typeof value === 'string' ? TIME_RE.exec(value.trim()) : null;
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** A Postgres TIME ('08:30:00') or 'HH:MM' -> minute of the day; null stays null. */
function minuteOfTime(value) {
  if (value === null || value === undefined) return null;
  const [h, m] = String(value).split(':').map(Number);
  return Number.isFinite(h) && Number.isFinite(m) ? h * 60 + m : null;
}

/** minute -> 'HH:MM' (24-hour), the API's and the export's form. */
const hhmm = (minute) =>
  minute === null || minute === undefined ? null : `${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

/** minute -> '8:30 a.m.' */
const label = (minute) => (minute === null || minute === undefined ? null : clock(minute));

/** Toronto's offset from UTC at an instant, in ms (negative in Ontario). */
function offsetMs(ts) {
  const { date, minute } = torontoNow(new Date(ts));
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, Math.floor(minute / 60), minute % 60);
  return wall - Math.floor(ts / 60000) * 60000;
}

/**
 * The instant a Toronto wall time happens on a date ('2026-12-14', 8 * 60).
 * On the spring-forward day a time in the missing hour lands an hour
 * earlier; on the fall-back day an hour that happens twice is its first time.
 */
function instantAt(date, minute) {
  const [y, m, d] = date.split('-').map(Number);
  const wall = Date.UTC(y, m - 1, d, Math.floor(minute / 60), minute % 60);
  const first = wall - offsetMs(wall);
  const second = wall - offsetMs(first);
  return new Date(Math.min(first, second));
}

/** The calendar day n days from a 'YYYY-MM-DD' date. */
function addDays(date, n) {
  const t = new Date(`${date}T00:00:00Z`);
  t.setUTCDate(t.getUTCDate() + n);
  return t.toISOString().slice(0, 10);
}

/** ISO weekday (Monday = 1) of a 'YYYY-MM-DD' date. */
const isoDayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

/** Is this a real calendar date? ('2026-02-30' is not.) */
function isDate(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  return new Date(`${value}T00:00:00Z`).toISOString().slice(0, 10) === value;
}

module.exports = { ZONE, torontoNow, minuteOf, parseTime, minuteOfTime, hhmm, label, instantAt, addDays, isoDayOf, isDate };
