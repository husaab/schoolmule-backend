// services/schools/standing.js: what a school may do, read once and kept 30
// seconds. When it can't be read, every school is an ordinary one, and none is
// read-only.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const db = require('../../../../config/database'); // mapped to the mock
const standing = require('../../../../services/schools/standing');

const DAY = 86_400_000;
const inDays = (n) => new Date(Date.now() + n * DAY);
const ORDINARY = { status: 'active', origin: 'founder', onTrial: false, billing: null };
const FOUNDER = { status: 'active', origin: 'founder', billing_exempt: false, trial_ends_at: null, subscription_status: null };
const SELF_MADE = { ...FOUNDER, origin: 'self_serve', trial_ends_at: new Date('2100-01-01T04:59:59.999Z') };
const asked = () => db.query.mock.calls.filter(([sql]) => sql.includes('school:standing'));
const answer = (row, { holds = true } = {}) => db.query.mockImplementation(async (sql) => (
  sql.includes('/* access:owner */') ? { rows: [{ holds }] } : { rows: row ? [row] : [] }));

describe('standing', () => {
  const owners = process.env.PLATFORM_OWNER_EMAILS;
  beforeEach(() => { delete process.env.BILLING; standing.refresh(); });
  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.BILLING;
    if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners;
  });

  it('reads the status, the origin and whether the trial limits apply', async () => {
    answer({ ...SELF_MADE, status: 'suspended' });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual({ status: 'suspended', origin: 'self_serve', onTrial: true, billing: null });
    expect(asked()[0][1]).toEqual(['MAPLEGROVE']);
  });

  it('keeps each school for 30 seconds, and one can be dropped sooner', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answer(FOUNDER);
    await standing.standingOf('BIRCHHILL');
    await standing.standingOf('BIRCHHILL');
    await standing.standingOf('MAPLEGROVE');
    expect(asked().map(([, p]) => p[0])).toEqual(['BIRCHHILL', 'MAPLEGROVE']);

    standing.refresh('MAPLEGROVE');
    await standing.standingOf('BIRCHHILL');
    await standing.standingOf('MAPLEGROVE');
    expect(asked()).toHaveLength(3);

    now.mockReturnValue(1_000_000 + 30_000);
    await standing.standingOf('BIRCHHILL');
    expect(asked()).toHaveLength(4);
  });

  it('goes on being what it was when a later read fails, and asks again each time', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const TRIAL = { status: 'active', origin: 'self_serve', onTrial: true, billing: null };
    answer(SELF_MADE);
    await standing.standingOf('MAPLEGROVE');
    now.mockReturnValue(1_000_000 + 10 * 60_000);
    db.query.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(TRIAL);
    expect(await standing.standingOf('BIRCHHILL')).toEqual(ORDINARY); // never read
    answer({ ...SELF_MADE, status: 'suspended' });
    expect((await standing.standingOf('MAPLEGROVE')).status).toBe('suspended');
  });

  it('is an ordinary school when the read fails, and asks again next time', async () => {
    db.query.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(ORDINARY);
    answer({ ...SELF_MADE, status: 'suspended' });
    expect((await standing.standingOf('MAPLEGROVE')).status).toBe('suspended');
  });

  it('is an ordinary school while there is no such school, and is asked again: it may be made any moment', async () => {
    answer(null);
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(ORDINARY);
    answer(SELF_MADE);
    expect((await standing.standingOf('MAPLEGROVE')).onTrial).toBe(true);
  });

  it("shuts out a second account holding the owner's address in other capitals", async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    answer({ ...FOUNDER, status: 'suspended' }, { holds: false });
    expect(await standing.isShutOut({ userId: 'u9', school: 'BIRCHHILL', email: 'OWNER@example.test' })).toBe(true);
    expect(await standing.isExempt({ userId: 'u9', email: 'OWNER@example.test' })).toBe(false);
  });

  it('shuts out everyone at a suspended school but the platform owner', async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    answer({ ...FOUNDER, status: 'suspended' });
    expect(await standing.isShutOut({ school: 'BIRCHHILL', email: 'staff@example.test' })).toBe(true);
    // A session's token names the account userId; a users row, user_id.
    expect(await standing.isShutOut({ userId: 'u1', school: 'BIRCHHILL', email: 'Owner@Example.test' })).toBe(false);
    expect(await standing.isShutOut({ user_id: 'u1', school: 'BIRCHHILL', email: 'Owner@Example.test' })).toBe(false);
    expect(await standing.isShutOut({ userId: 'u1', school: 'BIRCHHILL', email: 'owner@example.test', impersonator: { userId: 'u2' } })).toBe(true);
    standing.refresh();
    answer(FOUNDER);
    expect(await standing.isShutOut({ school: 'BIRCHHILL', email: 'staff@example.test' })).toBe(false);
  });

  describe('the trial limits', () => {
    const limited = async (row) => { standing.refresh(); answer(row); return (await standing.standingOf('MAPLEGROVE')).onTrial; };

    // The switch decides what is shown and enforced; the limits read the row either way.
    it.each([['off', undefined], ['on', 'on']])('with BILLING %s: a self-made school, until it pays or is let off', async (_name, value) => {
      if (value) process.env.BILLING = value;
      expect(await limited(FOUNDER)).toBe(false);
      expect(await limited({ ...FOUNDER, trial_ends_at: inDays(-400), subscription_status: 'canceled' })).toBe(false);
      expect(await limited(SELF_MADE)).toBe(true);
      expect(await limited({ ...SELF_MADE, trial_ends_at: inDays(-3) })).toBe(true); // waiting a trial out lifts nothing
      expect(await limited({ ...SELF_MADE, trial_ends_at: inDays(-300) })).toBe(true);
      expect(await limited({ ...SELF_MADE, trial_ends_at: null })).toBe(false); // cleared by hand
      expect(await limited({ ...SELF_MADE, billing_exempt: true })).toBe(false);
      expect(await limited({ ...SELF_MADE, stripe_subscription_id: 'sub_1', subscription_status: 'active', subscription_first_paid_at: new Date() })).toBe(false);
      expect(await limited({ ...SELF_MADE, stripe_subscription_id: 'sub_1', subscription_status: 'trialing' })).toBe(true); // chosen, not paid yet
      expect(await limited({ ...SELF_MADE, trial_ends_at: inDays(-90), stripe_subscription_id: 'sub_1', subscription_status: 'canceled', current_period_end: inDays(-1) })).toBe(true);
    });
  });

  describe('billing', () => {
    const OVER = { ...SELF_MADE, trial_ends_at: inDays(-30) };

    it('says nothing, and nobody is read-only, while BILLING is off', async () => {
      answer(OVER);
      expect((await standing.standingOf('MAPLEGROVE')).billing).toBeNull();
      expect(await standing.isReadOnly('MAPLEGROVE')).toBe(false);
    });

    it('carries the state when it is on, in the same read as the rest', async () => {
      process.env.BILLING = 'on';
      answer(OVER);
      expect((await standing.standingOf('MAPLEGROVE')).billing).toBe('read_only');
      expect(await standing.isReadOnly('MAPLEGROVE')).toBe(true);
      expect(await standing.isReadOnly('MAPLEGROVE')).toBe(true);
      expect(asked()).toHaveLength(1);
      answer(FOUNDER);
      expect((await standing.standingOf('BIRCHHILL')).billing).toBe('exempt');
      expect(await standing.isReadOnly('BIRCHHILL')).toBe(false);
    });

    it("moves on with the clock, without another read", async () => {
      process.env.BILLING = 'on';
      const ends = new Date('2027-02-05T04:59:59.999Z');
      const now = jest.spyOn(Date, 'now').mockReturnValue(ends.getTime() + 7 * DAY);
      answer({ ...SELF_MADE, trial_ends_at: ends });
      expect((await standing.standingOf('MAPLEGROVE')).billing).toBe('grace');
      now.mockReturnValue(ends.getTime() + 7 * DAY + 1); // the midnight after its last day
      expect((await standing.standingOf('MAPLEGROVE')).billing).toBe('read_only');
      expect(asked()).toHaveLength(1);
    });

    it("lets a school write when its standing can't be read, though it was read-only a minute ago", async () => {
      process.env.BILLING = 'on';
      const now = jest.spyOn(Date, 'now').mockReturnValue(Date.now());
      answer(OVER);
      expect(await standing.isReadOnly('MAPLEGROVE')).toBe(true);
      now.mockReturnValue(Date.now() + 60_000);
      db.query.mockImplementation(async () => { throw new Error('connection refused'); });
      expect(await standing.isReadOnly('MAPLEGROVE')).toBe(false);
      expect(await standing.isReadOnly('BIRCHHILL')).toBe(false); // never read
      expect((await standing.standingOf('MAPLEGROVE')).onTrial).toBe(true); // the limits stay
    });
  });
});
