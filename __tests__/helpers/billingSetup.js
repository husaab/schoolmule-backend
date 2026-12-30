// What the tests of schools paying SchoolMule share: the switches, a stand-in
// for Stripe, two schools that made themselves beside one that was here before,
// and their people. Made-up people and schools only.
const request = require('supertest');
const { getApp, authenticatedRequest } = require('../integration/setup/integrationApp');
const { getTestPool } = require('../integration/setup/setupTestDB');
const { ensureSchoolEnumValue } = require('../../services/schools/schools');
const standing = require('../../services/schools/standing');
const events = require('../../services/billing/events');
const { perPersonLimiters, refreshLimiter } = require('../../routes/billing.routes');
const shown = require('../../services/billing/shown');
const { fakeBillingStripe, eventOf, signed, endTrial, charge, end } = require('./fakeBillingStripe');

const FOUNDER = 'ALHAADIACADEMY';
const SCHOOL = 'PLAYGROUND';
const OTHER = 'MAPLEGROVE';
const SECRET = 'whsec_billing_test';
const OWNER = 'owner@example.test';
const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY);

const ENV = {
  BILLING: 'on', BILLING_STRIPE_SECRET_KEY: 'sk_test_billing', BILLING_STRIPE_PUBLISHABLE_KEY: 'pk_test_billing', BILLING_STRIPE_WEBHOOK_SECRET: SECRET, BILLING_TAX: undefined, BILLING_WORKER: undefined,
  BILLING_STRIPE_API_BASE: undefined, BILLING_ALLOW_TEST_KEY: undefined, NODE_ENV: process.env.NODE_ENV, PLATFORM_OWNER_EMAILS: OWNER, FRONTEND_URL: 'https://schoolmule.test', ALERT_EMAILS: undefined,
};
const ids = { admin: 1, teacher: 2, parent: 3, otherAdmin: 4, founderAdmin: 5, owner: 6 };
const userId = (who) => `550e8400-e29b-41d4-a716-44665544100${ids[who]}`;
const PEOPLE = {
  admin: { school: SCHOOL, role: 'ADMIN' }, teacher: { school: SCHOOL, role: 'TEACHER' }, parent: { school: SCHOOL, role: 'PARENT' },
  otherAdmin: { school: OTHER, role: 'ADMIN' }, founderAdmin: { school: FOUNDER, role: 'ADMIN' }, owner: { school: FOUNDER, role: 'ADMIN', email: OWNER },
};
for (const [who, person] of Object.entries(PEOPLE)) Object.assign(person, { userId: userId(who), email: person.email ?? `${who.toLowerCase()}@example.test` });

/** Call inside a describe. */
function billingSetup() {
  const t = { stripe: null };
  const was = {};
  const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  const pool = () => getTestPool();

  beforeAll(async () => {
    for (const key of Object.keys(ENV)) was[key] = process.env[key];
    getApp();
    await ensureSchoolEnumValue(OTHER);
  });
  afterAll(() => { for (const key of Object.keys(ENV)) set(key, was[key]); });

  beforeEach(async () => {
    for (const [key, value] of Object.entries(ENV)) set(key, value);
    for (const p of Object.values(PEOPLE)) { perPersonLimiters.forEach((limiter) => limiter.resetKey(p.userId)); refreshLimiter.resetKey(p.school); }
    shown.forget();
    t.stripe = fakeBillingStripe();
    t.stripe.addPrices();
    jest.spyOn(globalThis, 'fetch').mockImplementation(t.stripe.fetch);
    await pool().query(
      `INSERT INTO schools (school_code, name, origin, trial_ends_at) VALUES ($1, 'Playground School', 'self_serve', $3), ($2, 'Maple Grove Academy', 'self_serve', $3)`,
      [SCHOOL, OTHER, inDays(20)]);
    for (const p of Object.values(PEOPLE)) {
      await pool().query(
        `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ($1, $2, 'Test Person', '!', 'Test', 'Person', $3, $4, true, true)`, [p.userId, p.email, p.school, p.role]);
    }
  });
  afterEach(async () => {
    await events.settled();
    jest.restoreAllMocks();
  });

  Object.assign(t, {
    env: set,
    pool,
    as: (who, method, url, claims = {}) => authenticatedRequest(method, url, { ...PEOPLE[who], ...claims }),
    /** Change a school's row behind the server's back, and let it see. */
    async setSchool(code, fields) {
      const keys = Object.keys(fields);
      await pool().query(`UPDATE schools SET ${keys.map((k, i) => `${k} = $${i + 2}`).join(', ')} WHERE school_code = $1`, [code, ...Object.values(fields)]);
      standing.refresh();
    },
    school: async (code) => (await pool().query(
      `SELECT plan, billing_interval, stripe_customer_id, stripe_subscription_id, subscription_status, current_period_end, cancel_at_period_end, past_due_since,
              subscription_first_paid_at
       FROM schools WHERE school_code = $1`, [code])).rows[0],
    billingEvents: async () => (await pool().query('SELECT event_id, type, school, handled_at IS NOT NULL AS handled, error FROM billing_events ORDER BY received_at')).rows,
    notices: async () => (await pool().query('SELECT school, kind FROM billing_notices ORDER BY school, kind')).rows.map((r) => `${r.school} ${r.kind}`),
    /** Post an event the way Stripe does. */
    async deliver(event, { secret = SECRET, header, timestamp, wait = true } = {}) {
      const s = signed(event, secret, timestamp);
      const req = request(getApp()).post('/api/billing/stripe/webhook').set('Content-Type', 'application/json; charset=utf-8');
      if (header !== null) req.set('Stripe-Signature', header ?? s.header);
      const res = await req.send(s.rawBody);
      if (wait) await events.settled();
      return res;
    },
    /** A school's admin chooses a plan and pays in the form (gives a card, in the free trial). No event is delivered. */
    async subscribe(who = 'admin', choice = { plan: 'small', interval: 'month' }) {
      const res = await t.as(who, 'post', '/api/billing/checkout').send(choice);
      expect(res.status).toBe(200);
      return t.stripe.pay(res.body.clientSecret);
    },
  });
  return t;
}

module.exports = { billingSetup, eventOf, signed, endTrial, charge, end, PEOPLE, FOUNDER, SCHOOL, OTHER, SECRET, OWNER, DAY, inDays };
