// Express middleware for the timetable generator's rate limits.
//
//   timetableLimit('appGenerate', { school: (req) => req.user.school, user: (req) => req.user.userId }, { failOpen: true })
//
// Every entry of LIMITS[name] is consumed in order. A scope whose key function
// returns null or undefined is skipped. `ip` defaults to req.ip (already the
// real visitor, see realClientIp) and `global` to 'all'. If any entry refuses,
// the entries already counted for this request are refunded and the request
// gets a 429 with the longest wait among the refusals.
//
// onRefused(entries, req), when given, hears about each refusal (the entries
// that refused), in the background: the daily cap alert uses it.
//
// If the counter query fails: failOpen true lets the request through (in-app
// routes, so a limiter outage never blocks a paying school); false answers 503
// (public routes).
//
// The ip scope counts limitIp(req.ip): an IPv4 address as it is, an IPv6
// address by its /64 (one home or phone network gets a whole /64, and can
// take a new address in it at will), and an IPv4-mapped IPv6 address as the
// IPv4 address.

const { LIMITS } = require('../config/timetableLimits');
const { consume, refund, retryMessage } = require('../services/timetable/limits');
const { parseRealIp } = require('./realClientIp');
const logger = require('../logger');

/** An IPv6 address's 8 groups as numbers, or null when it can't be read. */
function ipv6Groups(ip) {
  let s = ip;
  // A dotted IPv4 tail ("64:ff9b::192.0.2.1") is the last two groups.
  const tail = /(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (tail) {
    const [a, b, c, d] = tail.slice(1).map(Number);
    s = `${s.slice(0, tail.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const head = halves[0] ? halves[0].split(':') : [];
  const rest = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  const fill = halves.length === 2 ? 8 - head.length - rest.length : 0;
  const all = [...head, ...Array(Math.max(fill, 0)).fill('0'), ...rest];
  if (fill < 0 || all.length !== 8 || !all.every((h) => /^[0-9a-f]{1,4}$/.test(h))) return null;
  return all.map((h) => parseInt(h, 16));
}

/** The address a per-address limit counts (see the top of the file); anything else as it is. */
function limitIp(raw) {
  if (typeof raw !== 'string') return raw;
  const ip = parseRealIp(raw.split('%')[0]);
  if (!ip || !ip.includes(':')) return ip || raw;
  const g = ipv6Groups(ip);
  if (!g) return ip;
  if (g.slice(0, 5).every((x) => x === 0) && g[5] === 0xffff) {
    return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  }
  return `${g.slice(0, 4).map((x) => x.toString(16)).join(':')}::/64`;
}

const DEFAULT_KEYS = {
  ip: (req) => limitIp(req.ip),
  global: () => 'all',
};

function timetableLimit(name, keyFns = {}, { failOpen = false, onRefused = null } = {}) {
  const entries = LIMITS[name];
  if (!Array.isArray(entries)) throw new Error(`Unknown timetable limit: ${name}`);
  const fns = { ...DEFAULT_KEYS, ...keyFns };
  for (const e of entries) {
    if (typeof fns[e.scope] !== 'function') {
      throw new Error(`Timetable limit ${name} needs a key function for scope ${e.scope}`);
    }
  }

  // A scope's first entry keeps the plain key; a later one on the same scope
  // (read: ip an hour, then ip a day) names its window, or both would count
  // in one row whenever their windows start together (midnight UTC).
  const seen = new Set();
  const prefixes = entries.map((e) => {
    const prefix = seen.has(e.scope) ? `${name}:${e.scope}@${e.windowSeconds}` : `${name}:${e.scope}`;
    seen.add(e.scope);
    return prefix;
  });

  return async function timetableLimitMiddleware(req, res, next) {
    const counted = [];
    const refused = [];
    try {
      let worst = 0;
      for (const [i, e] of entries.entries()) {
        const id = fns[e.scope](req);
        if (id === null || id === undefined || id === '') continue;
        const key = `${prefixes[i]}:${id}`;
        const r = await consume(key, e);
        if (r.ok) counted.push({ key, windowStart: r.windowStart });
        else {
          worst = Math.max(worst, r.retryAfterSeconds);
          refused.push(e);
        }
      }
      if (worst > 0) {
        if (onRefused) {
          Promise.resolve()
            .then(() => onRefused(refused, req))
            .catch((err) => logger.warn({ err, limit: name }, 'Timetable limit onRefused failed'));
        }
        await Promise.all(counted.map((c) => refund(c.key, c.windowStart).catch((err) =>
          logger.warn({ err, key: c.key }, 'Timetable limit refund failed'))));
        res.set('Retry-After', String(worst));
        return res.status(429).json({
          error: 'RATE_LIMITED',
          message: retryMessage(worst),
          retryAfterSeconds: worst,
        });
      }
      return next();
    } catch (err) {
      // Put back whatever this request already counted, then fail open or closed.
      await Promise.all(counted.map((c) => refund(c.key, c.windowStart).catch((e) =>
        logger.warn({ err: e, key: c.key }, 'Timetable limit refund failed'))));
      if (failOpen) {
        logger.warn({ err, limit: name }, 'Timetable limit check failed, letting the request through');
        return next();
      }
      logger.error({ err, limit: name }, 'Timetable limit check failed, refusing the request');
      return res.status(503).json({
        error: 'LIMITER_UNAVAILABLE',
        message: 'Something went wrong on our side. Try again in a minute.',
      });
    }
  };
}

module.exports = { timetableLimit, limitIp };
