// services/email/sendingGate.js: which schools' queued emails wait. It must
// never be the reason an email doesn't go, or goes twice, so nothing in it throws.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('../../../../services/email/capNotice', () => ({ noticeEmailCap: jest.fn().mockResolvedValue(undefined) }));

let mockToday = '2026-12-29';
jest.mock('../../../../services/schools/defaults', () => ({
  ...jest.requireActual('../../../../services/schools/defaults'), torontoDay: () => mockToday,
}));

const db = require('../../../../config/database'); // mapped to the mock
const standing = require('../../../../services/schools/standing');
const { heldSchools, noteSent, forgetNotices } = require('../../../../services/email/sendingGate');
const { noticeEmailCap } = require('../../../../services/email/capNotice');

const clientWith = (rows) => ({ query: jest.fn().mockResolvedValue({ rows }) });
const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY);
// What the gate reads: every suspended school and every self-made one.
const SELF_MADE = { origin: 'self_serve', status: 'active', billing_exempt: false, trial_ends_at: inDays(20), subscription_status: null };
const row = (school, full = false, fields = {}) => ({ school, full, ...SELF_MADE, ...(full ? {} : { status: 'suspended' }), ...fields });
const idle = (school, fields = {}) => row(school, false, { status: 'active', ...fields });

describe('heldSchools', () => {
  const cap = process.env.SELF_SERVE_DAILY_EMAIL_CAP;
  beforeEach(() => forgetNotices());
  afterEach(() => { mockToday = '2026-12-29'; if (cap === undefined) delete process.env.SELF_SERVE_DAILY_EMAIL_CAP; else process.env.SELF_SERVE_DAILY_EMAIL_CAP = cap; });

  it('names the schools that wait, against the cap as it is set now', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '7';
    const client = clientWith([row('BIRCHHILL'), row('MAPLEGROVE', true)]);
    expect(await heldSchools(client)).toEqual(['BIRCHHILL', 'MAPLEGROVE']);
    expect(client.query.mock.calls[0][1]).toEqual([7]);
  });

  it('tells the owner about each school at its cap, tried once a Toronto day, and never about a suspension', async () => {
    const client = clientWith([row('BIRCHHILL'), row('MAPLEGROVE', true)]);
    await heldSchools(client);
    await heldSchools(client);
    expect(noticeEmailCap.mock.calls).toEqual([['MAPLEGROVE']]);
    await heldSchools(clientWith([row('MAPLEGROVE', true), row('OAKRIDGE', true)]));
    expect(noticeEmailCap.mock.calls).toEqual([['MAPLEGROVE'], ['OAKRIDGE']]);
    mockToday = '2026-12-30';
    await heldSchools(client);
    expect(noticeEmailCap).toHaveBeenCalledTimes(3);
  });

  it("never waits for the notice: other schools' emails are behind it", async () => {
    noticeEmailCap.mockReturnValueOnce(new Promise(() => {}));
    expect(await heldSchools(clientWith([row('MAPLEGROVE', true)]))).toEqual(['MAPLEGROVE']);
  });

  it('a self-made school under its cap waits for nothing', async () => {
    expect(await heldSchools(clientWith([idle('MAPLEGROVE'), idle('OAKRIDGE', { trial_ends_at: inDays(-300) })]))).toEqual([]);
  });

  it('the cap is for the trial limits only: a school that pays, or was let off, is past it freely', async () => {
    const over = [
      row('PAYS', true, { stripe_subscription_id: 'sub_1', subscription_status: 'active', subscription_first_paid_at: new Date() }),
      row('LETOFF', true, { billing_exempt: true }),
      row('CLEARED', true, { trial_ends_at: null }),
      row('SUSPENDEDTOO', true, { status: 'suspended' }),
    ];
    expect(await heldSchools(clientWith(over))).toEqual(['SUSPENDEDTOO']);
    expect(noticeEmailCap).not.toHaveBeenCalled();
  });

  describe('a school that stopped paying', () => {
    afterEach(() => { delete process.env.BILLING; });
    const rows = [idle('OVER', { trial_ends_at: inDays(-30) }), idle('GRACE', { trial_ends_at: inDays(-3) }), idle('LETOFF', { trial_ends_at: inDays(-30), billing_exempt: true }),
      idle('LATE', { stripe_subscription_id: 'sub_1', subscription_status: 'past_due', past_due_since: inDays(-9) })];

    it('waits like a suspended one, and the owner is told nothing by the queues', async () => {
      process.env.BILLING = 'on';
      expect(await heldSchools(clientWith(rows))).toEqual(['OVER', 'LATE']);
      expect(noticeEmailCap).not.toHaveBeenCalled();
    });

    it('waits for nothing while BILLING is off', async () => {
      expect(await heldSchools(clientWith(rows))).toEqual([]);
    });
  });

  it('holds nobody when it cannot tell', async () => {
    expect(await heldSchools({ query: jest.fn().mockRejectedValue(new Error('connection refused')) })).toEqual([]);
    expect(await heldSchools({ query: jest.fn().mockResolvedValue(undefined) })).toEqual([]);
  });
});

describe('noteSent', () => {
  // The trial limits come from the school's standing (services/schools/standing.js).
  const isA = (fields) => db.query.mockImplementation(async () => ({ rows: [{ ...SELF_MADE, ...fields }] }));
  beforeEach(() => { standing.refresh(); isA({}); });
  afterEach(() => standing.refresh());

  it('counts for a school on the trial limits, and for no other', async () => {
    const client = clientWith([]);
    isA({ origin: 'founder', trial_ends_at: null });
    await noteSent(client, 'BIRCHHILL');
    isA({ stripe_subscription_id: 'sub_1', subscription_status: 'active', subscription_first_paid_at: new Date() });
    await noteSent(client, 'PAYS');
    expect(client.query).not.toHaveBeenCalled();
    isA({});
    await noteSent(client, 'MAPLEGROVE');
    expect(client.query).toHaveBeenCalledTimes(1);
  });

  it('counts one email unless told more', async () => {
    const client = clientWith([]);
    await noteSent(client, 'MAPLEGROVE');
    await noteSent(client, 'MAPLEGROVE', 3);
    expect(client.query.mock.calls.map(([, params]) => params)).toEqual([['MAPLEGROVE', 1], ['MAPLEGROVE', 3]]);
  });

  // The email is out: an error here would put its job back in the queue.
  it('never throws', async () => {
    await expect(noteSent({ query: jest.fn().mockRejectedValue(new Error('connection refused')) }, 'MAPLEGROVE')).resolves.toBeUndefined();
  });
});
