// services/email/sendingGate.js: which schools' queued emails wait. It must
// never be the reason an email doesn't go, or goes twice, so nothing in it throws.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('../../../../services/email/capNotice', () => ({ noticeEmailCap: jest.fn().mockResolvedValue(undefined) }));

let mockToday = '2026-12-29';
jest.mock('../../../../services/schools/defaults', () => ({
  ...jest.requireActual('../../../../services/schools/defaults'), torontoDay: () => mockToday,
}));

const { heldSchools, noteSent, forgetNotices } = require('../../../../services/email/sendingGate');
const { noticeEmailCap } = require('../../../../services/email/capNotice');

const clientWith = (rows) => ({ query: jest.fn().mockResolvedValue({ rows }) });
const row = (school, capped = false) => ({ school, capped });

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

  it('holds nobody when it cannot tell', async () => {
    expect(await heldSchools({ query: jest.fn().mockRejectedValue(new Error('connection refused')) })).toEqual([]);
    expect(await heldSchools({ query: jest.fn().mockResolvedValue(undefined) })).toEqual([]);
  });
});

describe('noteSent', () => {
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
