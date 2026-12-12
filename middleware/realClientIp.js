// middleware/realClientIp.js
//
// The visitor's own address, as req.ip, for everything after this middleware
// (rate limiters, sign-in limits, login_events, request_events, and the staff
// check-in's school-network test).
//
// `trust proxy` can't find it on Railway: the number of hops in front of us
// isn't fixed (Railway's edge, then CDN hops), so `trust proxy 1` resolved to
// one of a handful of edge addresses shared by every school, parents and staff
// alike, day and night (prod request_events, 2026-12-12). Railway's edge writes
// the visitor's address into X-Real-IP and overwrites any value the client
// sent, so that header is the source of truth there. Without it (local dev,
// tests, traffic over the private network) req.ip keeps Express's own answer.

const net = require('net');

/** The single address in an X-Real-IP value, normalised, or null when it isn't one. */
function parseRealIp(value) {
  if (typeof value !== 'string') return null;
  let ip = value.trim().toLowerCase();
  if (ip.startsWith('::ffff:') && net.isIPv4(ip.slice(7))) ip = ip.slice(7);
  return net.isIP(ip) ? ip : null;
}

function realClientIp(req, _res, next) {
  const ip = parseRealIp(req.headers['x-real-ip']);
  if (ip) Object.defineProperty(req, 'ip', { value: ip, configurable: true, enumerable: true, writable: true });
  next();
}

module.exports = { realClientIp, parseRealIp };
