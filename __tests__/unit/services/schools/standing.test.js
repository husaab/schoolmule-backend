// services/schools/standing.js: what a school may do, read once and kept 30
// seconds. When it can't be read, every school is an ordinary one.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const db = require('../../../../config/database'); // mapped to the mock
const standing = require('../../../../services/schools/standing');

const ORDINARY = { status: 'active', origin: 'founder', onTrial: false };
const asked = () => db.query.mock.calls.filter(([sql]) => sql.includes('school:standing'));
const answer = (row, { holds = true } = {}) => db.query.mockImplementation(async (sql) => (
  sql.includes('/* access:owner */') ? { rows: [{ holds }] } : { rows: row ? [row] : [] }));

describe('standing', () => {
  const owners = process.env.PLATFORM_OWNER_EMAILS;
  beforeEach(() => standing.refresh());
  afterEach(() => {
    jest.restoreAllMocks();
    if (owners === undefined) delete process.env.PLATFORM_OWNER_EMAILS; else process.env.PLATFORM_OWNER_EMAILS = owners;
  });

  it('reads the status, the origin and whether the trial limits apply', async () => {
    answer({ status: 'suspended', origin: 'self_serve', on_trial: true });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual({ status: 'suspended', origin: 'self_serve', onTrial: true });
    expect(asked()[0][1]).toEqual(['MAPLEGROVE']);
  });

  it('keeps each school for 30 seconds, and one can be dropped sooner', async () => {
    const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
    answer({ status: 'active', origin: 'founder', on_trial: false });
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
    const TRIAL = { status: 'active', origin: 'self_serve', onTrial: true };
    answer({ status: 'active', origin: 'self_serve', on_trial: true });
    await standing.standingOf('MAPLEGROVE');
    now.mockReturnValue(1_000_000 + 10 * 60_000);
    db.query.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(TRIAL);
    expect(await standing.standingOf('BIRCHHILL')).toEqual(ORDINARY); // never read
    answer({ status: 'suspended', origin: 'self_serve', on_trial: true });
    expect((await standing.standingOf('MAPLEGROVE')).status).toBe('suspended');
  });

  it('is an ordinary school when the read fails, and asks again next time', async () => {
    db.query.mockImplementation(async () => { throw new Error('connection refused'); });
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(ORDINARY);
    answer({ status: 'suspended', origin: 'self_serve', on_trial: true });
    expect((await standing.standingOf('MAPLEGROVE')).status).toBe('suspended');
  });

  it('is an ordinary school while there is no such school, and is asked again: it may be made any moment', async () => {
    answer(null);
    expect(await standing.standingOf('MAPLEGROVE')).toEqual(ORDINARY);
    answer({ status: 'active', origin: 'self_serve', on_trial: true });
    expect((await standing.standingOf('MAPLEGROVE')).onTrial).toBe(true);
  });

  it("shuts out a second account holding the owner's address in other capitals", async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    answer({ status: 'suspended', origin: 'founder', on_trial: false }, { holds: false });
    expect(await standing.isShutOut({ userId: 'u9', school: 'BIRCHHILL', email: 'OWNER@example.test' })).toBe(true);
    expect(await standing.isExempt({ userId: 'u9', email: 'OWNER@example.test' })).toBe(false);
  });

  it('shuts out everyone at a suspended school but the platform owner', async () => {
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    answer({ status: 'suspended', origin: 'founder', on_trial: false });
    expect(await standing.isShutOut({ school: 'BIRCHHILL', email: 'staff@example.test' })).toBe(true);
    // A session's token names the account userId; a users row, user_id.
    expect(await standing.isShutOut({ userId: 'u1', school: 'BIRCHHILL', email: 'Owner@Example.test' })).toBe(false);
    expect(await standing.isShutOut({ user_id: 'u1', school: 'BIRCHHILL', email: 'Owner@Example.test' })).toBe(false);
    expect(await standing.isShutOut({ userId: 'u1', school: 'BIRCHHILL', email: 'owner@example.test', impersonator: { userId: 'u2' } })).toBe(true);
    standing.refresh();
    answer({ status: 'active', origin: 'founder', on_trial: false });
    expect(await standing.isShutOut({ school: 'BIRCHHILL', email: 'staff@example.test' })).toBe(false);
  });
});
