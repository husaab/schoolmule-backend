// This backend on a database without billing_migration.sql. Sign-in, the
// suspension check, the email hold, Observe's list and new schools must work as
// they did before, with billing off, also with BILLING=on. The columns are
// really dropped here, and put back by the migration itself.
const mockError = jest.fn();
jest.mock('../../../logger', () => {
  const actual = jest.requireActual('../../../logger');
  return new Proxy(actual, { get: (target, key) => (key === 'error' ? (...args) => mockError(...args) : target[key]) });
});
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));

const fs = require('fs');
const path = require('path');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { forgetMissing, columnsMissing } = require('../../../services/billing/columns');
const { listSchools, createSchool } = require('../../../services/schools/schools');
const { heldSchools, forgetNotices } = require('../../../services/email/sendingGate');
const { sessionExtras } = require('../../../services/account/sessionExtras');
const { trialEnd } = require('../../../services/schoolSignup/rules');
const standing = require('../../../services/schools/standing');
const { billingSetup, eventOf, PEOPLE, SCHOOL, OTHER, FOUNDER, inDays } = require('../../helpers/billingSetup');

const MIGRATION = path.join(__dirname, '../../../database/migrations/billing_migration.sql');
const COLUMNS = [
  'billing_exempt', 'plan', 'billing_interval', 'stripe_customer_id', 'stripe_subscription_id', 'subscription_status', 'subscription_first_paid_at',
  'current_period_end', 'cancel_at_period_end', 'past_due_since', 'custom_monthly_cents', 'subscription_amount_cents', 'subscription_interval', 'subscription_discount_note',
];

describe('Integration: a database without the billing migration', () => {
  const t = billingSetup();
  const columnsThere = async () => (await getTestPool().query(
    "SELECT column_name FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'schools' AND column_name = ANY($1::text[])", [COLUMNS])).rows.map((r) => r.column_name).sort();

  beforeAll(async () => {
    await getTestPool().query(`ALTER TABLE schools ${COLUMNS.map((c) => `DROP COLUMN ${c}`).join(', ')}`);
  });
  afterAll(async () => {
    await getTestPool().query(fs.readFileSync(MIGRATION, 'utf8'));
    forgetMissing();
    standing.refresh();
    expect(await columnsThere()).toEqual([...COLUMNS].sort());
  });
  // Every test is a server that has just started.
  beforeEach(async () => { forgetMissing(); standing.refresh(); mockError.mockClear(); expect(await columnsThere()).toEqual([]); });
  const missingSaid = () => mockError.mock.calls.filter(([, message]) => /billing_migration\.sql/.test(message)).length;

  it('a suspended school is still suspended, and the others still work', async () => {
    await getTestPool().query("UPDATE schools SET status = 'suspended' WHERE school_code = $1", [OTHER]);
    standing.refresh();
    expect(await standing.standingOf(OTHER)).toMatchObject({ status: 'suspended', onTrial: true, billing: null });
    expect(await standing.standingOf(SCHOOL)).toMatchObject({ status: 'active', onTrial: true, billing: null });
    expect(await standing.standingOf(FOUNDER)).toMatchObject({ status: 'active', onTrial: false, billing: null });
    expect((await t.as('otherAdmin', 'get', '/api/students')).status).toBe(403);
    for (const who of ['admin', 'founderAdmin']) {
      const res = await t.as(who, 'post', '/api/students').send({ name: 'Test Student', grade: '5' });
      expect([who, res.status]).toEqual([who, 201]);
    }
    expect(missingSaid()).toBe(1);
  });

  it('a school whose trial is long over is not read-only', async () => {
    await getTestPool().query('UPDATE schools SET trial_ends_at = $2 WHERE school_code = $1', [SCHOOL, inDays(-90)]);
    standing.refresh();
    expect((await t.as('admin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
  });

  it('email waits for the schools it waited for, and for no other', async () => {
    forgetNotices();
    await getTestPool().query("UPDATE schools SET status = 'suspended' WHERE school_code = $1", [OTHER]);
    await getTestPool().query('INSERT INTO school_email_daily (school, day, sent) VALUES ($1, (NOW() AT TIME ZONE \'America/Toronto\')::date, 1000000), ($2, (NOW() AT TIME ZONE \'America/Toronto\')::date, 1000000)', [SCHOOL, FOUNDER]);
    expect((await heldSchools(getTestPool())).sort()).toEqual([OTHER, SCHOOL].sort());
  });

  it('sign-in still says the school, its logo and its trial', async () => {
    const extras = await sessionExtras({ user_id: PEOPLE.admin.userId, school: SCHOOL });
    expect(extras).toMatchObject({ schoolName: 'Playground School', schoolBilling: null, schoolTrialEndsAt: expect.any(String) });
    expect(Object.keys(extras)).toEqual(expect.arrayContaining(['schoolLogoUrl']));
  });

  it("Observe still lists the schools, and a school can still be made, by the owner and by itself", async () => {
    expect((await listSchools()).map((s) => s.code)).toEqual(expect.arrayContaining([SCHOOL, OTHER, FOUNDER]));
    forgetMissing(); // the first thing this server is asked is a new school
    const made = await createSchool({ name: 'Cedar Hill Test School', origin: 'self_serve', showOnSignup: false, extras: { trialEndsAt: trialEnd(new Date(), 30) } });
    expect(made).toMatchObject({ code: 'CEDARHILLTESTSCHOOL' });
    expect(missingSaid()).toBe(2); // this file made two servers of one
    const { rows: [row] } = await getTestPool().query("SELECT origin, status, trial_ends_at IS NOT NULL AS trial FROM schools WHERE school_code = 'CEDARHILLTESTSCHOOL'");
    expect(row).toEqual({ origin: 'self_serve', status: 'active', trial: true });
  });

  it('billing is off, and Stripe is asked to send its events again later', async () => {
    await standing.standingOf(SCHOOL);
    expect(columnsMissing()).toBe(true);
    expect((await t.as('admin', 'get', '/api/billing')).body).toEqual({ enabled: false });
    expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(404);
    const event = eventOf('invoice.paid', { id: 'in_1', subscription: 'sub_1' });
    expect((await t.deliver(event)).status).toBe(503);
    forgetMissing(); // the webhook is what this server hears first
    expect((await t.deliver(event)).status).toBe(500);
    expect((await t.billingEvents()).every((e) => !e.handled)).toBe(true);
    expect(t.stripe.calls).toEqual([]);
  });
});
