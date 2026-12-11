// services/bells/health.js
//
// How a bell device is doing, worked out in one place so the page, the app,
// the overview card and the alert worker can't disagree. Pure.
//
// What nobody here can know: whether the amplifier is on, whether Bluetooth
// is connected, and the volume.

const { clock, momentIn, isoDayOf, DAYS } = require('./time');

const OFFLINE_MS = 90 * 1000;
// `hidden` (the bell tab is behind another window) is worth showing, never an
// email: the web page keeps ringing there. The app rings with its screen off,
// and says so (`background`): that's simply running.
const ALERT_STATES = new Set(['offline', 'stopped', 'sound_blocked']);

const nextBellText = (next, today) => {
  if (!next || !Number.isInteger(next.timeMin)) return 'no bells coming up';
  const when = clock(next.timeMin);
  return next.date === today ? `next bell ${when}` : `next bell ${DAYS[isoDayOf(next.date) - 1]} ${when}`;
};

/**
 * @param {object} device  a school_bell_devices row
 * @param {{ now: Date, zone: string, today: string }} at
 * @returns {{ state: 'waiting'|'offline'|'stopped'|'sound_blocked'|'hidden'|'running', line: string }}
 */
function healthOf(device, { now, zone, today }) {
  if (!device.token_hash) return { state: 'waiting', line: 'Waiting for its code' };
  const seen = device.last_seen_at ? new Date(device.last_seen_at) : null;
  if (!seen || now - seen > OFFLINE_MS) {
    return { state: 'offline', line: seen ? `Offline since ${momentIn(zone, seen, today)}` : 'Not opened yet' };
  }
  const status = device.status || {};
  if (!status.running) return { state: 'stopped', line: "Open, but bells aren't started" };
  if (status.audio === 'blocked') return { state: 'sound_blocked', line: 'Sound is blocked on this device' };
  const next = nextBellText(status.nextBell, today);
  // The app (1.0.5 on) keeps ringing with the screen off; it says so as `background`.
  const setup = status.background === 'limited' ? `${next.endsWith('.') ? '' : '.'} Finish its setup on the device, so it starts again by itself` : '';
  if (status.foreground === false && status.background) return { state: 'running', line: `Running with the screen off, ${next}${setup}` };
  if (status.foreground === false) return { state: 'hidden', line: `Running behind another window, ${next}` };
  return { state: 'running', line: `Running, ${next}${setup}` };
}

module.exports = { OFFLINE_MS, ALERT_STATES, healthOf };
