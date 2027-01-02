// When the billing worker has done its day: not when Stripe answered nothing, or
// a school that paid would stay wrong until tomorrow.
const mockCheck = jest.fn();
const mockSend = jest.fn();
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
jest.mock('../../../../config/database', () => ({ query: jest.fn() }));
jest.mock('../../../../services/billing/events', () => ({ checkSchool: (...args) => mockCheck(...args), settled: async () => {} }));
jest.mock('../../../../services/billing/notices', () => ({ sendDueNotices: (...args) => mockSend(...args) }));
jest.mock('../../../../services/billing/unknownCustomers', () => ({ recheck: async () => {} }));
const db = require('../../../../config/database');
const worker = require('../../../../services/billing/worker');

describe("the billing worker's day", () => {
  const ENV = { BILLING: 'on', BILLING_WORKER: 'on', BILLING_ALLOW_TEST_KEY: 'on', BILLING_STRIPE_SECRET_KEY: 'sk_test_unit' };
  const was = {};
  const at = (time) => new Date(`2027-02-01T${time}:00Z`); // 13:00Z is 8 in the morning in Toronto
  beforeEach(() => {
    for (const [key, value] of Object.entries(ENV)) { was[key] = process.env[key]; process.env[key] = value; }
    jest.clearAllMocks();
    db.query.mockResolvedValue({ rows: [{ code: 'MAPLEGROVE' }, { code: 'PLAYGROUND' }, { code: 'NOCUSTOMER' }] });
  });
  afterEach(() => { worker.stopWorker(); for (const [key, value] of Object.entries(was)) { if (value === undefined) delete process.env[key]; else process.env[key] = value; } });
  const answers = (...list) => { mockCheck.mockReset(); list.forEach((a) => mockCheck.mockResolvedValueOnce(a)); };

  it('is not done when every question to Stripe failed: the next look, half an hour on, asks again', async () => {
    answers('failed', 'failed', 'nothing');
    await worker.tick(at('13:05'));
    expect([mockCheck.mock.calls.length, mockSend.mock.calls.length]).toEqual([3, 3]); // the emails go all the same
    answers('asked', 'failed', 'nothing');
    await worker.tick(at('13:35'));
    expect(mockCheck).toHaveBeenCalledTimes(3);
    // One answered: the other is that school's own trouble, and waits for tomorrow.
    await worker.tick(at('14:05'));
    expect(mockCheck).toHaveBeenCalledTimes(3);
  });

  it('is done when there was nobody to ask about', async () => {
    answers('nothing', 'nothing', 'nothing');
    await worker.tick(at('13:05'));
    await worker.tick(at('13:35'));
    expect(mockCheck).toHaveBeenCalledTimes(3);
  });
});
