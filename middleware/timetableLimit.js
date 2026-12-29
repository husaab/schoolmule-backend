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

const { LIMITS } = require('../config/timetableLimits');
const { consume, refund, retryMessage } = require('../services/timetable/limits');
const logger = require('../logger');

const DEFAULT_KEYS = {
  ip: (req) => req.ip,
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

module.exports = { timetableLimit };
