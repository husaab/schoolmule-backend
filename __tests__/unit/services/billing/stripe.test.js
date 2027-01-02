// services/billing/stripe.js: what is sent to Stripe, and what comes of its
// answers. fetch is always a stand-in: nothing here reaches Stripe.
const { createClient, clientFromEnv, isNotSetUp, StripeError, StripeIdError, API_VERSION } = require('../../../../services/billing/stripe');

const KEY = 'sk_test_unit';
const ok = (body) => ({ ok: true, status: 200, text: async () => JSON.stringify(body) });
const refusal = (status, error) => ({ ok: false, status, text: async () => JSON.stringify({ error }) });

describe('the billing Stripe client', () => {
  let fetchImpl, client;
  beforeEach(() => {
    fetchImpl = jest.fn().mockResolvedValue(ok({ id: 'x', data: [] }));
    client = createClient({ secretKey: KEY, fetchImpl });
  });
  /** The last request, read back the way Stripe would. */
  const last = () => {
    const [url, init] = fetchImpl.mock.calls.at(-1);
    const { origin, pathname, searchParams } = new URL(url);
    return { at: origin + pathname, query: Object.fromEntries(searchParams), form: Object.fromEntries(new URLSearchParams(init.body ?? '')), ...init };
  };

  it('signs in with its own key and a pinned version, and gives up after 15 seconds', async () => {
    const timeout = jest.spyOn(AbortSignal, 'timeout');
    await client.listSubscriptions('cus_1');
    expect(last().headers).toMatchObject({ Authorization: `Bearer ${KEY}`, 'Stripe-Version': API_VERSION });
    expect(API_VERSION).toBe('2026-12-16.endive');
    expect(timeout).toHaveBeenLastCalledWith(15_000);
    await createClient({ secretKey: KEY, fetchImpl, timeoutMs: 6_000 }).listSubscriptions('cus_1');
    expect(timeout).toHaveBeenLastCalledWith(6_000);
    timeout.mockRestore();
  });

  it('every POST carries an idempotency key, and no GET does', async () => {
    await client.createCustomer({ name: 'Maple Grove Academy', email: 'admin@example.test', school: 'MAPLEGROVE' }, 'key-1');
    expect(last()).toMatchObject({
      at: 'https://api.stripe.com/v1/customers', method: 'POST',
      form: { name: 'Maple Grove Academy', email: 'admin@example.test', 'metadata[school]': 'MAPLEGROVE' },
    });
    expect(last().headers).toMatchObject({ 'Idempotency-Key': 'test-key-1', 'Content-Type': 'application/x-www-form-urlencoded' });

    await client.createCheckoutSession({ mode: 'subscription' });
    const first = last().headers['Idempotency-Key'];
    await client.payInvoice('in_1');
    const second = last().headers['Idempotency-Key'];
    await client.expireCheckoutSession('cs_test_1');
    const third = last().headers['Idempotency-Key'];
    for (const key of [first, second, third]) expect(key).toMatch(/^test-[0-9a-f-]{36}$/);
    expect(new Set([first, second, third]).size).toBe(3);

    await client.findPrice('schoolmule_small_month');
    expect(last().method).toBe('GET');
    expect(last().headers['Idempotency-Key']).toBeUndefined();
    expect(last().body).toBeUndefined();
  });

  it('says the mode in an idempotency key, and nothing else of the Stripe key', async () => {
    for (const [secretKey, mode] of [['sk_live_SECRETPART', 'live'], ['rk_test_SECRETPART', 'test']]) {
      await createClient({ secretKey, fetchImpl }).createCustomer({ name: 'x', email: 'x@example.test', school: 'X' }, 'same');
      expect(last().headers['Idempotency-Key']).toBe(`${mode}-same`);
    }
  });

  it('writes nested bodies the way Stripe reads them, and leaves out what is not there', async () => {
    await client.createCheckoutSession({
      mode: 'subscription', customer: 'cus_1', line_items: [{ price: 'price_1', quantity: 1 }], allowed_payment_method_types: ['card'],
      subscription_data: { metadata: { school: 'MAPLEGROVE' } }, success_url: 'https://example.test/a?done=1&b=2', automatic_tax: undefined, x: null,
    });
    expect(last().form).toEqual({
      mode: 'subscription', customer: 'cus_1', 'line_items[0][price]': 'price_1', 'line_items[0][quantity]': '1', 'allowed_payment_method_types[0]': 'card',
      'subscription_data[metadata][school]': 'MAPLEGROVE', success_url: 'https://example.test/a?done=1&b=2',
    });
  });

  it('asks for a subscription with its customer, last invoice and coupons', async () => {
    await client.retrieveSubscription('sub_1');
    expect(last()).toMatchObject({ at: 'https://api.stripe.com/v1/subscriptions/sub_1', query: {
      'expand[0]': 'customer.invoice_settings.default_payment_method', 'expand[1]': 'default_payment_method', 'expand[2]': 'latest_invoice', 'expand[3]': 'discounts.source.coupon',
    } });
  });

  it('finds a price by its lookup key', async () => {
    fetchImpl.mockResolvedValueOnce(ok({ data: [{ id: 'price_1' }] })).mockResolvedValueOnce(ok({ data: [] }));
    expect(await client.findPrice('schoolmule_small_month')).toEqual({ id: 'price_1' });
    expect(last()).toMatchObject({ at: 'https://api.stripe.com/v1/prices', query: { 'lookup_keys[0]': 'schoolmule_small_month', active: 'true', limit: '1' } });
    expect(await client.findPrice('schoolmule_small_month')).toBeNull();
  });

  it("lists a customer's subscriptions and open pages", async () => {
    fetchImpl.mockResolvedValue(ok({ data: [{ id: 'a' }] }));
    expect(await client.listSubscriptions('cus_1')).toEqual([{ id: 'a' }]);
    expect(last()).toMatchObject({ at: 'https://api.stripe.com/v1/subscriptions', query: { customer: 'cus_1', limit: '100' } });
    expect(await client.listOpenCheckoutSessions('cus_1')).toEqual([{ id: 'a' }]);
    expect(last()).toMatchObject({ at: 'https://api.stripe.com/v1/checkout/sessions', query: { customer: 'cus_1', status: 'open', limit: '100' } });
  });

  it('never puts anything but an id in an address', async () => {
    for (const bad of ['../customers/cus_1', 'cus_1', 'sub_1?x=1', '', null, undefined, { id: 'sub_1' }]) {
      await expect(async () => client.retrieveSubscription(bad)).rejects.toThrow(StripeIdError);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps Stripe's code and what it was about, never its words", async () => {
    fetchImpl.mockResolvedValueOnce(refusal(400, { type: 'invalid_request_error', code: 'resource_missing', param: 'customer', message: "No such customer: 'cus_secret'" }));
    const err = await client.listSubscriptions('cus_1').catch((e) => e);
    expect(err).toBeInstanceOf(StripeError);
    expect(err).toMatchObject({ status: 400, code: 'resource_missing', type: 'invalid_request_error', param: 'customer' });
    expect(JSON.stringify([err.message, err.stack, { ...err }])).not.toMatch(/cus_secret|No such/);
    expect(err.message).toContain('resource_missing');
    expect(JSON.stringify([err.message, { ...err }])).not.toContain(KEY);
  });

  it('an answer that is no JSON, and no answer at all, are errors of the same kind', async () => {
    fetchImpl.mockResolvedValueOnce({ ok: true, status: 200, text: async () => '<html>' });
    await expect(client.findPrice('schoolmule_small_month')).rejects.toMatchObject({ name: 'StripeError', status: 200, code: null });
    fetchImpl.mockResolvedValueOnce({ ok: false, status: 502, text: async () => 'Bad gateway' });
    await expect(client.findPrice('schoolmule_small_month')).rejects.toMatchObject({ name: 'StripeError', status: 502, code: null });
    fetchImpl.mockRejectedValueOnce(Object.assign(new Error('The operation was aborted due to timeout'), { name: 'TimeoutError' }));
    await expect(client.findPrice('schoolmule_small_month')).rejects.toMatchObject({ name: 'StripeError', status: null, code: 'TimeoutError' });
  });

  it.each([['sk_test_1', false], ['rk_test_1', false], ['sk_live_1', true], ['rk_live_1', true]])('knows the mode of %s', (secretKey, livemode) => {
    expect(createClient({ secretKey, fetchImpl }).livemode).toBe(livemode);
  });

  // What is said to a person after a fault depends on it: money may have moved.
  describe('knows when something may have been changed all the same', () => {
    const answers = (...list) => createClient({ secretKey: KEY, fetchImpl: async () => { const next = list.shift(); if (next instanceof Error) throw next; return { ok: next.status < 400, status: next.status, text: async () => next.text ?? '{}' }; } });
    const DOWN = new TypeError('fetch failed');
    const unsure = async (call) => { try { await call; return 'no error'; } catch (err) { return err.unsure; } };
    const CHANGES = [
      ['paying', (c) => c.payInvoice('in_1')], ['changing a plan', (c) => c.updateSubscription('sub_1', {})], ['ending one', (c) => c.cancelSubscription('sub_1')], ['changing a customer', (c) => c.updateCustomer('cus_1', {})],
    ];

    it.each(CHANGES)('%s: no answer, a fault of its own, or one that makes no sense', async (_name, call) => {
      for (const answer of [DOWN, { status: 500 }, { status: 503 }, { status: 200, text: '<html>' }]) expect(await unsure(call(answers(answer)))).toBe(true);
      for (const status of [400, 402, 404, 409, 429]) expect([status, await unsure(call(answers({ status })))]).toEqual([status, false]);
    });

    it('not when it only asked, looked at an amount or made a form', async () => {
      for (const call of [(c) => c.retrieveSubscription('sub_1'), (c) => c.previewInvoice({}), (c) => c.createCheckoutSession({}), (c) => c.listInvoices({})]) {
        expect([await unsure(call(answers(DOWN))), await unsure(call(answers({ status: 500 })))]).toEqual([false, false]);
      }
    });

    it('whatever fails after a change went through', async () => {
      const client = answers({ status: 200 }, { status: 400 }, DOWN);
      await client.updateCustomer('cus_1', {});
      expect(await unsure(client.updateSubscription('sub_1', {}))).toBe(true);
      expect(await unsure(client.findPrice('schoolmule_small_month'))).toBe(true);
    });
  });

  it('tells an account that is not set up for tax by its own code, and keeps none of the words', async () => {
    const text = JSON.stringify({ error: { type: 'invalid_request_error', message: 'You must have a valid head office address to enable automatic tax calculation in test mode.' } });
    const client = createClient({ secretKey: KEY, fetchImpl: async () => ({ ok: false, status: 400, text: async () => text }) });
    const err = await client.createCheckoutSession({}).catch((e) => e);
    expect([err.code, isNotSetUp(err)]).toEqual(['account_tax_not_set_up', true]);
    expect(JSON.stringify({ ...err, message: err.message, stack: err.stack })).not.toContain('head office');
    expect(isNotSetUp(new StripeError('GET', '/', { status: 400, code: 'resource_missing', param: 'customer' }))).toBe(false);
  });

  describe('from the environment', () => {
    const KEYS = ['BILLING_STRIPE_SECRET_KEY', 'BILLING_STRIPE_API_BASE', 'STRIPE_SECRET_KEY', 'BILLING_ALLOW_TEST_KEY', 'NODE_ENV'];
    const env = { ...process.env };
    beforeEach(() => { process.env.BILLING_ALLOW_TEST_KEY = 'on'; });
    afterEach(() => KEYS.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }));

    it('is null without a key of its own: the one schools are paid through is never used', () => {
      delete process.env.BILLING_STRIPE_SECRET_KEY;
      process.env.STRIPE_SECRET_KEY = 'sk_test_connect';
      expect(clientFromEnv()).toBeNull();
      process.env.BILLING_STRIPE_SECRET_KEY = 'pk_test_not_secret';
      expect(clientFromEnv()).toBeNull();
      process.env.BILLING_STRIPE_SECRET_KEY = KEY;
      expect(clientFromEnv()).toMatchObject({ livemode: false });
    });

    it.each(['production', 'development', ''])('is null with a test key, unless that is said on purpose, NODE_ENV being "%s"; a live key always works', (nodeEnv) => {
      process.env.NODE_ENV = nodeEnv;
      for (const key of ['sk_test_1', 'rk_test_1']) {
        process.env.BILLING_STRIPE_SECRET_KEY = key;
        for (const allowed of [undefined, '', 'true', 'ON']) {
          if (allowed === undefined) delete process.env.BILLING_ALLOW_TEST_KEY; else process.env.BILLING_ALLOW_TEST_KEY = allowed;
          expect([key, allowed, clientFromEnv()]).toEqual([key, allowed, null]);
        }
        process.env.BILLING_ALLOW_TEST_KEY = 'on';
        expect(clientFromEnv()).toMatchObject({ livemode: false });
      }
      delete process.env.BILLING_ALLOW_TEST_KEY;
      process.env.BILLING_STRIPE_SECRET_KEY = 'sk_live_1';
      expect(clientFromEnv()).toMatchObject({ livemode: true });
    });

    it('may talk to a stand-in with a test key, never with a live one', async () => {
      const spy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(ok({ data: [] }));
      process.env.BILLING_STRIPE_API_BASE = 'http://127.0.0.1:4999/';
      process.env.BILLING_STRIPE_SECRET_KEY = KEY;
      await clientFromEnv().findPrice('schoolmule_small_month');
      expect(spy.mock.calls.at(-1)[0]).toMatch(/^http:\/\/127\.0\.0\.1:4999\/v1\/prices\?/);
      process.env.BILLING_STRIPE_SECRET_KEY = 'sk_live_unit';
      await clientFromEnv().findPrice('schoolmule_small_month');
      expect(spy.mock.calls.at(-1)[0]).toMatch(/^https:\/\/api\.stripe\.com\/v1\/prices\?/);
      spy.mockRestore();
    });
  });
});
