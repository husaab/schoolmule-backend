// services/email/sendingGate.js: which schools' queued emails wait. It must
// never be the reason an email doesn't go, or goes twice, so nothing in it throws.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('../../../../services/email/capNotice', () => ({ noticeEmailCap: jest.fn().mockResolvedValue(undefined) }));

const { heldSchools, noteSent } = require('../../../../services/email/sendingGate');
const { noticeEmailCap } = require('../../../../services/email/capNotice');

const clientWith = (rows) => ({ query: jest.fn().mockResolvedValue({ rows }) });
const row = (school, fields = {}) => ({ school, capped: false, told: false, ...fields });

describe('heldSchools', () => {
  const cap = process.env.SELF_SERVE_DAILY_EMAIL_CAP;
  afterEach(() => { if (cap === undefined) delete process.env.SELF_SERVE_DAILY_EMAIL_CAP; else process.env.SELF_SERVE_DAILY_EMAIL_CAP = cap; });

  it('names the schools that wait, against the cap as it is set now', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '7';
    const client = clientWith([row('BIRCHHILL'), row('MAPLEGROVE', { capped: true, told: true })]);
    expect(await heldSchools(client)).toEqual(['BIRCHHILL', 'MAPLEGROVE']);
    expect(client.query.mock.calls[0][1]).toEqual([7]);
  });

  it('tells the owner about a school at its cap, once: never again after it was told, and never for a suspension', async () => {
    await heldSchools(clientWith([row('BIRCHHILL'), row('MAPLEGROVE', { capped: true }), row('OAKRIDGE', { capped: true, told: true })]));
    expect(noticeEmailCap.mock.calls).toEqual([['MAPLEGROVE']]);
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
