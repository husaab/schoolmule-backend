// The one line a server says at the start when billing is on and nobody looks
// after it: BILLING without BILLING_WORKER.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
const logger = require('../../../../logger');
const worker = require('../../../../services/billing/worker');

describe('starting the billing worker', () => {
  const was = { BILLING: process.env.BILLING, BILLING_WORKER: process.env.BILLING_WORKER };
  const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  beforeEach(() => jest.clearAllMocks());
  afterEach(() => { worker.stopWorker(); Object.entries(was).forEach(([key, value]) => set(key, value)); });

  it.each([
    ['on', undefined, 1], ['on', 'off', 1], ['on', 'true', 1],
    [undefined, undefined, 0], ['off', 'on', 0],
  ])('BILLING=%s, BILLING_WORKER=%s: %i error lines, and it does not run', (billing, own, lines) => {
    set('BILLING', billing); set('BILLING_WORKER', own);
    worker.startWorker();
    expect(logger.error).toHaveBeenCalledTimes(lines);
    if (lines) expect(logger.error.mock.calls[0][0]).toContain('BILLING_WORKER');
    expect(logger.info).not.toHaveBeenCalled();
  });
});
