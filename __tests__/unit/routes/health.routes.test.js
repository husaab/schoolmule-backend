const db = require('../../__mocks__/config/database');
const request = require('supertest');
const { getApp } = require('../../helpers/testApp');

describe('GET /api/health', () => {
  it('is public and reports db ok', async () => {
    db.query.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
    const res = await request(getApp()).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toEqual(expect.objectContaining({ ok: true, db: 'ok' }));
    expect(typeof res.body.uptime_s).toBe('number');
    expect(res.body.buffer).toEqual(expect.objectContaining({ pending: expect.any(Number) }));
  });
  it('GET /api/health/ip echoes the address from X-Real-IP, not the proxy hop', async () => {
    const res = await request(getApp()).get('/api/health/ip')
      .set('X-Forwarded-For', '152.233.40.1')
      .set('X-Real-IP', '203.0.113.7');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ ip: '203.0.113.7' });
    expect(res.headers['cache-control']).toBe('no-store');
  });
  it('returns 503 when the db check fails', async () => {
    db.query.mockRejectedValueOnce(new Error('down'));
    const res = await request(getApp()).get('/api/health');
    expect(res.status).toBe(503);
    expect(res.body.ok).toBe(false);
    expect(res.body.db).toBe('down');
  });
});
