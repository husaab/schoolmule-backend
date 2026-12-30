// The one line a server says at the start when billing is on and nobody looks
// after it: BILLING without BILLING_WORKER.
jest.mock('../../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));
const logger = require('../../../../logger');
const worker = require('../../../../services/billing/worker');

describe('starting the billing worker', () => {
  const KEYS = ['BILLING', 'BILLING_WORKER', 'BILLING_STRIPE_SECRET_KEY', 'BILLING_STRIPE_PUBLISHABLE_KEY', 'BILLING_ALLOW_TEST_KEY', 'NODE_ENV'];
  const was = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));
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

  it.each([
    ['sk_test_unit', undefined, true], ['sk_test_unit', 'pk_live_unit', true], ['sk_test_unit', 'sk_test_unit', true], ['sk_live_unit', 'pk_test_unit', true], ['rk_live_unit', '', true],
    ['sk_test_unit', 'pk_test_unit', false], ['rk_live_unit', 'pk_live_unit', false], [undefined, undefined, false],
  ])('secret key %s, publishable key %s: says that nobody can pay: %s, and neither key', (secret, publishable, says) => {
    set('BILLING', 'on'); set('BILLING_WORKER', 'off'); set('BILLING_ALLOW_TEST_KEY', 'on'); set('BILLING_STRIPE_SECRET_KEY', secret); set('BILLING_STRIPE_PUBLISHABLE_KEY', publishable);
    worker.startWorker();
    const lines = logger.error.mock.calls.map(([line]) => line);
    expect(lines.filter((line) => line.includes('BILLING_STRIPE_PUBLISHABLE_KEY'))).toHaveLength(says ? 1 : 0);
    expect(lines.join()).not.toMatch(/_(live|test)_unit/);
  });

  it.each([
    ['sk_test_unit', 'production', undefined, true], ['rk_test_unit', 'production', 'yes', true], ['sk_test_unit', 'test', undefined, true], ['sk_test_unit', undefined, 'off', true],
    ['sk_test_unit', 'production', 'on', false], ['sk_live_unit', 'production', undefined, false], [undefined, 'production', undefined, false],
  ])('key %s, NODE_ENV %s, BILLING_ALLOW_TEST_KEY %s: says the test key is refused: %s', (key, env, allowed, says) => {
    set('BILLING', 'on'); set('BILLING_WORKER', 'off'); set('BILLING_STRIPE_SECRET_KEY', key); set('NODE_ENV', env); set('BILLING_ALLOW_TEST_KEY', allowed);
    worker.startWorker();
    const lines = logger.error.mock.calls.map(([line]) => line).filter((line) => line.includes('BILLING_ALLOW_TEST_KEY'));
    expect(lines).toHaveLength(says ? 1 : 0);
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('_test_unit');
    logger.error.mockClear();
    set('BILLING', undefined);
    worker.startWorker();
    expect(logger.error).not.toHaveBeenCalled();
  });
});
