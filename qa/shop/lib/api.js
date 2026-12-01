// qa/shop/lib/api.js
//
// Talks to the kit's backend over HTTP, as the website and the app do.
// Before anything is written, `assertKitBackend` proves the server on the
// kit's port is the kit's own: it signs a token with the kit's local secret
// and reads back a row put straight into the kit's database. A backend
// started any other way (with a production .env) fails both.

const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const config = require('./config');
const { PASSWORD, PEOPLE, SCHOOL } = require('./seed');

class Api {
  constructor(cfg) {
    this.cfg = cfg;
    this.base = `${cfg.apiUrl}/api`;
    this.tokens = {};
    this.users = {};
  }

  /**
   * One request. Answers { status, body, text, type }.
   * `ip` pretends the request comes from another network (the backend trusts
   * one proxy hop), so the public per-network limits don't stop a long run.
   */
  async call(method, path, { body, token, form, ip, as } = {}) {
    const headers = {};
    const bearer = as ? await this.token(as) : token;
    if (bearer) headers.Authorization = `Bearer ${bearer}`;
    if (ip) headers['X-Forwarded-For'] = ip;
    let payload;
    if (form) payload = form;
    else if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(this.base + path, { method, headers, body: payload });
    const type = res.headers.get('content-type') || '';
    const text = await res.text();
    let json = null;
    if (/json/.test(type)) {
      try { json = JSON.parse(text); } catch { json = null; }
    }
    return { status: res.status, body: json, data: json && json.data, code: json && json.code, message: json && json.message, text, type, headers: res.headers };
  }

  /** Like call, but throws unless the answer is 2xx; answers `data`. */
  async ok(method, path, opts) {
    const r = await this.call(method, path, opts);
    if (r.status >= 300) throw new Error(`${method} ${path} answered ${r.status} ${r.code || ''} ${r.message || r.text.slice(0, 160)}`.trim());
    return r.data;
  }

  /** A real sign-in (POST /api/auth/login) for one of the kit's people. */
  async login(key, password = PASSWORD) {
    const p = PEOPLE.find((x) => x.key === key);
    const r = await this.call('POST', '/auth/login', { body: { email: p.email, password } });
    if (r.status !== 200 || !r.data || !r.data.token) throw new Error(`Sign-in as ${p.email} answered ${r.status} ${r.message || ''}`);
    this.tokens[key] = r.data.token;
    this.users[key] = r.data;
    return r.data.token;
  }

  async token(key) {
    return this.tokens[key] || this.login(key);
  }
}

/** A pretend network address for one family. */
const someNetwork = () => `10.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}.${crypto.randomInt(1, 254)}`;

/**
 * Stops the run unless the server on the kit's port is the kit's backend
 * using the kit's database. Writes nothing through the API.
 */
async function assertKitBackend(cfg, db) {
  try {
    const res = await fetch(`${cfg.apiUrl}/api/health`);
    if (!res.ok) throw new Error(`answered ${res.status}`);
  } catch (error) {
    throw new config.SafetyError(`The kit's backend isn't answering at ${cfg.apiUrl} (${error.message}). Start it in another window: node qa/shop/start-backend.js`);
  }
  const admin = PEOPLE.find((p) => p.key === 'admin');
  const token = jwt.sign({
    userId: admin.userId, username: admin.email, email: admin.email, school: SCHOOL.code,
    role: 'ADMIN', baseRole: 'ADMIN', roles: ['ADMIN'], isVerified: true, isVerifiedSchool: true,
  }, config.JWT_SECRET, { expiresIn: '5m' });
  const probe = `qa-probe-${crypto.randomBytes(4).toString('hex')}`;
  await db.query('INSERT INTO shop_categories (school, name, sort_order) VALUES ($1, $2, 9999)', [SCHOOL.code, probe]);
  try {
    const res = await fetch(`${cfg.apiUrl}/api/shop/categories`, { headers: { Authorization: `Bearer ${token}` } });
    if (res.status === 401 || res.status === 403) {
      throw new config.SafetyError(`The server at ${cfg.apiUrl} doesn't accept the kit's sign-in. It is not the kit's backend: stop it and start the kit's (node qa/shop/start-backend.js).`);
    }
    const body = await res.json().catch(() => ({}));
    const seen = Array.isArray(body.data) && body.data.some((c) => c.name === probe);
    if (!seen) throw new config.SafetyError(`The server at ${cfg.apiUrl} is not using the kit's database. Stop it and start the kit's (node qa/shop/start-backend.js).`);
  } finally {
    await db.query('DELETE FROM shop_categories WHERE school = $1 AND name = $2', [SCHOOL.code, probe]);
  }
}

module.exports = { Api, someNetwork, assertKitBackend };
