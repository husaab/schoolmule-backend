// The visitor's real address. On Railway, `trust proxy` resolves req.ip to an
// edge hop shared by every school (prod request_events, 2026-12-12), so the
// address comes from the X-Real-IP header the edge writes. Without that header
// (local dev, tests, internal traffic) req.ip keeps Express's own answer.

const express = require('express');
const request = require('supertest');

const { realClientIp, parseRealIp } = require('../../../middleware/realClientIp');
const { createGlobalLimiter } = require('../../../middleware/globalRateLimit');

const echoApp = () => {
  const app = express();
  app.set('trust proxy', 1);
  app.use(realClientIp);
  app.get('/ip', (req, res) => res.json({ ip: req.ip }));
  return app;
};

describe('parseRealIp', () => {
  it('accepts one IPv4 or IPv6 address', () => {
    expect(parseRealIp('203.0.113.7')).toBe('203.0.113.7');
    expect(parseRealIp(' 203.0.113.7 ')).toBe('203.0.113.7');
    expect(parseRealIp('2001:DB8::1')).toBe('2001:db8::1');
  });

  it('unwraps an IPv4-mapped IPv6 address', () => {
    expect(parseRealIp('::ffff:203.0.113.7')).toBe('203.0.113.7');
    expect(parseRealIp('::FFFF:203.0.113.7')).toBe('203.0.113.7');
  });

  it('rejects anything that is not a single address', () => {
    expect(parseRealIp(undefined)).toBeNull();
    expect(parseRealIp('')).toBeNull();
    expect(parseRealIp('203.0.113.7, 198.51.100.1')).toBeNull();
    expect(parseRealIp('not-an-ip')).toBeNull();
    expect(parseRealIp(['203.0.113.7'])).toBeNull();
  });
});

describe('realClientIp middleware', () => {
  it('sets req.ip from X-Real-IP, ahead of the forwarded hop', async () => {
    const res = await request(echoApp()).get('/ip')
      .set('X-Forwarded-For', '152.233.40.1')
      .set('X-Real-IP', '203.0.113.7');
    expect(res.body.ip).toBe('203.0.113.7');
  });

  it("keeps Express's answer when there is no usable X-Real-IP", async () => {
    const none = await request(echoApp()).get('/ip').set('X-Forwarded-For', '198.51.100.9');
    expect(none.body.ip).toBe('198.51.100.9');
    const junk = await request(echoApp()).get('/ip')
      .set('X-Forwarded-For', '198.51.100.9')
      .set('X-Real-IP', 'junk');
    expect(junk.body.ip).toBe('198.51.100.9');
  });

  it('gives each visitor their own limiter bucket behind one shared edge hop', async () => {
    const app = express();
    app.set('trust proxy', 1);
    app.use(realClientIp);
    app.use(createGlobalLimiter({ max: 1, windowMs: 60 * 1000 }));
    app.get('/ping', (_req, res) => res.json({ ok: true }));
    const from = (ip) => request(app).get('/ping').set('X-Forwarded-For', '152.233.40.1').set('X-Real-IP', ip);

    expect((await from('203.0.113.7')).status).toBe(200);
    expect((await from('198.51.100.24')).status).toBe(200);
    expect((await from('203.0.113.7')).status).toBe(429);
  });
});
