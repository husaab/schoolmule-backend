// How long the webhook lets Stripe take to answer it. Stripe is waiting for us
// meanwhile, so it is shorter than everywhere else (15 seconds): asked too long,
// Stripe would give up on an event that was then handled after all.
const mockHandle = jest.fn();
jest.mock('../../../services/billing/events', () => ({ handles: () => true, handleEvent: (...args) => mockHandle(...args) }));
jest.mock('../../../logger', () => ({ error: jest.fn(), info: jest.fn(), warn: jest.fn() }));

const { receive } = require('../../../controllers/billingWebhook.controller');
const { signed, eventOf } = require('../../helpers/fakeBillingStripe');

describe("the billing webhook's own questions to Stripe", () => {
  const ENV = { BILLING: 'on', BILLING_STRIPE_SECRET_KEY: 'sk_test_unit', BILLING_ALLOW_TEST_KEY: 'on', BILLING_STRIPE_WEBHOOK_SECRET: 'whsec_unit', BILLING_STRIPE_API_BASE: undefined };
  const was = {};
  const set = (key, value) => { if (value === undefined) delete process.env[key]; else process.env[key] = value; };
  beforeEach(() => Object.entries(ENV).forEach(([key, value]) => { was[key] = process.env[key]; set(key, value); }));
  afterEach(() => { Object.entries(was).forEach(([key, value]) => set(key, value)); jest.restoreAllMocks(); });

  it('wait six seconds, not longer', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    jest.spyOn(globalThis, 'fetch').mockResolvedValue({ ok: true, status: 200, text: async () => '{"id":"sub_1"}' });
    mockHandle.mockImplementation(async (_event, stripe) => { await stripe.retrieveSubscription('sub_1'); return 'handled'; });
    const { rawBody, header } = signed(eventOf('invoice.paid', { id: 'in_1' }), 'whsec_unit');
    const res = { status: jest.fn().mockReturnThis(), json: jest.fn().mockReturnThis() };
    await receive({ body: Buffer.from(rawBody), get: () => header }, res);
    expect(res.status).toHaveBeenCalledWith(200);
    expect(timeout.mock.calls).toEqual([[6_000]]);
  });
});
