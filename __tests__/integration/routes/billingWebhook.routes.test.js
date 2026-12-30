// Stripe's events about schools paying SchoolMule: only Stripe is believed,
// each event counts once, whatever order they come in, and no event can give a
// school somebody else's subscription or a second one. Stripe is a stand-in
// that takes the place of fetch.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
const mockLog = { error: jest.fn(), warn: jest.fn(), info: jest.fn() };
jest.mock('../../../logger', () => {
  const actual = jest.requireActual('../../../logger');
  return new Proxy(actual, { get: (target, key) => (mockLog[key] ? (...args) => { mockLog[key](...args); } : target[key]) });
});

const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const standing = require('../../../services/schools/standing');
const { billingSetup, eventOf, end, FOUNDER, SCHOOL, OTHER, OWNER, inDays } = require('../../helpers/billingSetup');

describe("Integration: Stripe's billing webhook", () => {
  const t = billingSetup();
  beforeEach(() => {
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    Object.values(mockLog).forEach((fn) => fn.mockClear());
  });
  const mailTo = (address) => mockSend.mock.calls.map(([m]) => m).filter((m) => [].concat(m.to).includes(address)).map((m) => m.subject);
  const OK = [200, { received: true }];
  const answer = (res) => [res.status, res.body];
  const about = (type, sub) => eventOf(type, type.startsWith('invoice.')
    ? { id: 'in_1', object: 'invoice', parent: { type: 'subscription_details', subscription_details: { subscription: sub.id } } }
    : type === 'checkout.session.completed' ? { id: 'cs_1', object: 'checkout.session', mode: 'subscription', subscription: sub.id, customer: sub.customer } : sub);
  /** A school that is a customer, with a subscription at Stripe that we haven't heard of. */
  const paying = async (school = SCHOOL, fields = {}) => {
    const customer = t.stripe.addCustomer(school);
    await t.setSchool(school, { stripe_customer_id: customer });
    return t.stripe.addSubscription(customer, { school, ...fields });
  };
  const EMPTY = {
    plan: null, billing_interval: null, stripe_subscription_id: null, subscription_status: null, current_period_end: null, cancel_at_period_end: false, past_due_since: null, subscription_first_paid_at: null,
  };

  describe('what gets in', () => {
    it('a signed event, without a session', async () => {
      const sub = await paying(SCHOOL, { plan: 'medium', interval: 'year', days: 365 });
      const event = about('customer.subscription.created', sub);
      expect(answer(await t.deliver(event))).toEqual(OK);
      expect(await t.school(SCHOOL)).toEqual({
        plan: 'medium', billing_interval: 'year', stripe_customer_id: sub.customer, stripe_subscription_id: sub.id, subscription_status: 'active',
        current_period_end: new Date(sub.items.data[0].current_period_end * 1000), cancel_at_period_end: false, past_due_since: null, subscription_first_paid_at: expect.any(Date),
      });
      expect(await t.billingEvents()).toEqual([{ event_id: event.id, type: event.type, school: SCHOOL, handled: true, error: null }]);
    });

    it.each([
      ['signed with another secret', { secret: 'whsec_other' }],
      ['signed with the secret of the endpoint families pay through', { secret: 'whsec_connect' }],
      ['without a signature', { header: null }],
      ['with a made-up signature', { header: `t=${Math.floor(Date.now() / 1000)},v1=${'0'.repeat(64)}` }],
      ['with a v0 signature only', { header: `t=${Math.floor(Date.now() / 1000)},v0=${'0'.repeat(64)}` }],
      ['signed six minutes ago', { timestamp: Math.floor(Date.now() / 1000) - 360 }],
      ['signed six minutes from now', { timestamp: Math.floor(Date.now() / 1000) + 360 }],
    ])('refuses an event %s, and keeps nothing of it', async (_name, how) => {
      const was = process.env.STRIPE_WEBHOOK_SECRET;
      process.env.STRIPE_WEBHOOK_SECRET = 'whsec_connect';
      const sub = await paying();
      const res = await t.deliver(about('customer.subscription.created', sub), how);
      if (was === undefined) delete process.env.STRIPE_WEBHOOK_SECRET; else process.env.STRIPE_WEBHOOK_SECRET = was;
      expect(res.status).toBe(400);
      expect(await t.billingEvents()).toEqual([]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
      expect(t.stripe.calls).toEqual([]);
    });

    it('takes one signed four minutes ago, and either secret while one is being replaced', async () => {
      const sub = await paying();
      expect((await t.deliver(about('customer.subscription.updated', sub), { timestamp: Math.floor(Date.now() / 1000) - 240 })).status).toBe(200);
      t.env('BILLING_STRIPE_WEBHOOK_SECRET', 'whsec_new, whsec_old');
      for (const secret of ['whsec_new', 'whsec_old']) expect((await t.deliver(about('customer.subscription.updated', sub), { secret })).status).toBe(200);
      expect(await t.billingEvents()).toHaveLength(3);
    });

    it('refuses a body changed after it was signed, by a single space', async () => {
      const sub = await paying();
      const { signed } = require('../../helpers/fakeBillingStripe');
      const { rawBody, header } = signed(about('customer.subscription.created', sub), 'whsec_billing_test');
      const res = await request(getApp()).post('/api/billing/stripe/webhook').set('Content-Type', 'application/json').set('Stripe-Signature', header).send(`${rawBody} `);
      expect(res.status).toBe(400);
      expect(await t.billingEvents()).toEqual([]);
    });

    it('a signed body that is no event is refused', async () => {
      for (const body of ['{', '[]', 'null', '{"id":"x","type":"invoice.paid","livemode":false}', '{"id":"evt_1","livemode":false}', '{"id":"evt_1","type":"invoice.paid"}']) {
        expect([body, (await t.deliver(body)).status]).toEqual([body, 400]);
      }
      expect(await t.billingEvents()).toEqual([]);
    });

    it('leaves alone what is none of its business, and does not keep it', async () => {
      const sub = await paying();
      for (const event of [
        eventOf('customer.created', { id: sub.customer }), eventOf('toString', sub),
        eventOf('customer.subscription.created', sub, { livemode: true }),
        eventOf('customer.subscription.created', sub, { account: 'acct_1School' }), // on a school's own Stripe account
      ]) expect(answer(await t.deliver(event))).toEqual(OK);
      expect(await t.billingEvents()).toEqual([]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
    });

    it('an event about no subscription is kept as handled, and changes nothing', async () => {
      await paying();
      for (const event of [
        eventOf('checkout.session.completed', { id: 'cs_1', mode: 'payment', subscription: null }),
        eventOf('invoice.paid', { id: 'in_1', parent: null }),
      ]) expect(answer(await t.deliver(event))).toEqual(OK);
      expect((await t.billingEvents()).map((e) => [e.handled, e.error])).toEqual([[true, null], [true, null]]);
      expect(t.stripe.calls).toEqual([]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
    });

    it('asks Stripe to come back when this server has no key or secret', async () => {
      const sub = await paying();
      for (const key of ['BILLING_STRIPE_SECRET_KEY', 'BILLING_STRIPE_WEBHOOK_SECRET']) {
        const was = process.env[key];
        t.env(key, undefined);
        expect((await t.deliver(about('customer.subscription.created', sub))).status).toBe(503);
        t.env(key, was);
      }
      expect(await t.billingEvents()).toEqual([]);
    });

    it('with BILLING off it answers 200 and does nothing, signed or not', async () => {
      const sub = await paying();
      t.env('BILLING', undefined);
      expect(answer(await t.deliver(about('customer.subscription.created', sub)))).toEqual(OK);
      expect(answer(await t.deliver('nonsense', { header: null }))).toEqual(OK);
      expect(await t.billingEvents()).toEqual([]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
      expect(t.stripe.calls).toEqual([]);
    });
  });

  it.each([
    'checkout.session.completed', 'customer.subscription.created', 'customer.subscription.updated', 'customer.subscription.deleted',
    'customer.subscription.paused', 'customer.subscription.resumed', 'invoice.paid', 'invoice.payment_failed',
  ])('%s: writes what Stripe says now, not what the event says', async (type) => {
    const sub = await paying(SCHOOL, { plan: 'large' });
    const event = about(type, { ...sub, status: 'canceled', metadata: { school: OTHER }, items: { data: [] } });
    if (!type.startsWith('invoice.') && type !== 'checkout.session.completed') expect(event.data.object.status).toBe('canceled');
    await t.deliver(event);
    expect(await t.school(SCHOOL)).toMatchObject({ plan: 'large', subscription_status: 'active', stripe_subscription_id: sub.id });
    expect(await t.school(OTHER)).toMatchObject(EMPTY);
  });

  it('an invoice names its subscription the old way too', async () => {
    const sub = await paying();
    await t.deliver(eventOf('invoice.paid', { id: 'in_1', subscription: sub.id }));
    expect((await t.school(SCHOOL)).subscription_status).toBe('active');
  });

  it('counts at once on this server, for the read-only check and the trial limits', async () => {
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60) });
    expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'read_only', onTrial: true });
    await t.deliver(about('invoice.paid', await paying()));
    expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'active', onTrial: false });
  });

  describe('each event once', () => {
    it('a repeat is answered 200 and not handled again', async () => {
      const sub = await paying();
      const event = about('customer.subscription.updated', sub);
      await t.deliver(event);
      const calls = t.stripe.calls.length;
      sub.status = 'canceled';
      for (let i = 0; i < 3; i += 1) expect(answer(await t.deliver(event))).toEqual(OK);
      expect(t.stripe.calls).toHaveLength(calls);
      expect((await t.school(SCHOOL)).subscription_status).toBe('active');
      expect(await t.billingEvents()).toHaveLength(1);
    });

    it('five deliveries at the same moment are handled once', async () => {
      const sub = await paying();
      t.stripe.intercept(() => new Promise((resolve) => setTimeout(resolve, 40)));
      const event = about('checkout.session.completed', sub);
      const all = await Promise.all(Array.from({ length: 5 }, () => t.deliver(event)));
      expect(all.map((r) => r.status)).toEqual([200, 200, 200, 200, 200]);
      expect(await t.billingEvents()).toHaveLength(1);
      expect(mailTo('admin@example.test')).toEqual(['Your plan is active']);
      expect(mailTo(OWNER)).toEqual(['Playground School paid']);
    });

    it('one that failed is asked for again, and handled then', async () => {
      const sub = await paying();
      const event = about('customer.subscription.created', sub);
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect((await t.deliver(event)).status).toBe(500);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ event_id: event.id, handled: false, error: expect.any(String) })]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);

      t.stripe.intercept(null);
      expect(answer(await t.deliver(event))).toEqual(OK);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ handled: true, error: null, school: SCHOOL })]);
      expect((await t.school(SCHOOL)).subscription_status).toBe('active');
    });

    it('asks Stripe with no database connection held', async () => {
      const sub = await paying();
      const held = [];
      t.stripe.intercept(async () => {
        const { rows: [{ n }] } = await t.pool().query("SELECT COUNT(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%'");
        held.push(n);
      });
      expect((await t.deliver(about('customer.subscription.created', sub))).status).toBe(200);
      expect(held).toEqual([0]);
      expect((await t.school(SCHOOL)).subscription_status).toBe('active');
    });

    /** Stripe answers every question with this. */
    const always = (status, error) => globalThis.fetch.mockImplementation(async () => ({ ok: false, status, text: async () => JSON.stringify({ error }) }));

    it.each([
      ['an id that is no id', { id: 'sub_1/../customers' }, null],
      ['a request Stripe finds wrong', null, [400, { type: 'invalid_request_error', code: 'parameter_invalid', message: 'x' }]],
    ])('one that fails the same way every time is put aside, and the owner told once: %s', async (_name, object, refusal) => {
      const sub = await paying();
      if (refusal) always(...refusal);
      const event = eventOf('customer.subscription.updated', object ?? sub);
      for (let i = 0; i < 2; i += 1) expect(answer(await t.deliver(event))).toEqual(OK);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ handled: true, school: null, error: expect.any(String) })]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
      expect(mailTo(OWNER)).toEqual(['A Stripe event could not be handled']);
    });

    it.each([401, 403, 409, 424, 429, 500, 503])('one Stripe answers with %s is asked for again', async (status) => {
      const sub = await paying();
      always(status, { type: 'api_error', message: 'x' });
      expect((await t.deliver(about('customer.subscription.updated', sub))).status).toBe(500);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ handled: false })]);
      expect(mailTo(OWNER)).toEqual([]);
    });

    it.each([
      ['a dropped connection, which fetch calls a TypeError', () => new TypeError('fetch failed')],
      ['no answer in time', () => new DOMException('The operation was aborted due to timeout', 'TimeoutError')],
    ])('nor is one lost to %s', async (_name, makeError) => {
      const sub = await paying();
      globalThis.fetch.mockImplementation(async () => { throw makeError(); });
      const event = about('customer.subscription.updated', sub);
      expect((await t.deliver(event)).status).toBe(500);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ handled: false })]);
      globalThis.fetch.mockImplementation(t.stripe.fetch);
      expect(answer(await t.deliver(event))).toEqual(OK);
      expect((await t.school(SCHOOL)).subscription_status).toBe('active');
    });

    it('never puts what an event says in the log or the table', async () => {
      const sub = await paying();
      const event = eventOf('customer.subscription.created', { ...sub, note: 'SECRET-WORDS' });
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      await t.deliver(event);
      t.stripe.intercept(null);
      await t.deliver(event);
      await t.deliver(event, { secret: 'whsec_other' });
      const logged = JSON.stringify(Object.values(mockLog).flatMap((fn) => fn.mock.calls.map((args) => args.map((a) => (a instanceof Error ? a.stack : a?.err ? { ...a, err: String(a.err.stack) } : a)))));
      expect(logged).toContain(event.id);
      for (const secret of ['SECRET-WORDS', 'sk_test_billing', 'whsec_']) expect(logged).not.toContain(secret);
      const { rows } = await t.pool().query('SELECT * FROM billing_events');
      expect(JSON.stringify(rows)).not.toContain('SECRET-WORDS');
    });
  });

  describe('events out of order', () => {
    it('a late "updated" after "deleted" does not bring the subscription back', async () => {
      const sub = await paying();
      const updated = about('customer.subscription.updated', sub); // it says active
      sub.status = 'canceled';
      sub.items.data[0].current_period_end = Math.floor(Date.now() / 1000) - 60;
      await t.deliver(about('customer.subscription.deleted', sub));
      await t.deliver(updated);
      expect((await t.school(SCHOOL)).subscription_status).toBe('canceled');
    });

    it('"paid" before "created", and "deleted" before anything', async () => {
      const sub = await paying();
      await t.deliver(about('invoice.paid', sub));
      expect((await t.school(SCHOOL)).subscription_status).toBe('active');
      await t.deliver(about('customer.subscription.created', sub));
      expect((await t.school(SCHOOL)).stripe_subscription_id).toBe(sub.id);

      const other = await paying(OTHER, { status: 'canceled', days: -1 });
      await t.deliver(about('customer.subscription.deleted', other));
      expect(await t.school(OTHER)).toMatchObject({ subscription_status: 'canceled', stripe_subscription_id: other.id });
    });

    it('an answer from Stripe that was slow to arrive is never written over a newer one', async () => {
      const sub = await paying();
      let asked = 0;
      let newer;
      t.stripe.intercept(() => {
        asked += 1;
        if (asked !== 1) return undefined;
        // Stripe has answered "active". Before it arrives the subscription ends, and that event is delivered.
        return async () => {
          sub.status = 'canceled';
          newer = t.deliver(about('customer.subscription.deleted', sub), { wait: false });
          newer.catch(() => {});
          await new Promise((resolve) => setTimeout(resolve, 200));
        };
      });
      expect((await t.deliver(about('customer.subscription.updated', sub))).status).toBe(200);
      expect((await newer).status).toBe(200);
      expect((await t.school(SCHOOL)).subscription_status).toBe('canceled');
    });
  });

  describe('a payment that fails', () => {
    const fail = async (sub) => { Object.assign(sub, { status: 'past_due' }); sub.latest_invoice = { id: 'in_2', status: 'open', billing_reason: 'subscription_cycle' }; await t.deliver(about('invoice.payment_failed', sub)); };

    it('is dated once, however many times it fails, and undated when it is paid', async () => {
      const sub = await paying();
      await t.deliver(about('customer.subscription.created', sub));
      await fail(sub);
      const { past_due_since: since } = await t.school(SCHOOL);
      expect(Math.abs(Date.now() - since)).toBeLessThan(60_000);
      await t.setSchool(SCHOOL, { past_due_since: inDays(-3) });
      const { past_due_since: earlier } = await t.school(SCHOOL);
      await fail(sub);
      expect((await t.school(SCHOOL)).past_due_since).toEqual(earlier);

      Object.assign(sub, { status: 'active' });
      sub.latest_invoice.status = 'paid';
      await t.deliver(about('invoice.paid', sub));
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'active', past_due_since: null });
      await fail(sub);
      expect(Math.abs(Date.now() - (await t.school(SCHOOL)).past_due_since)).toBeLessThan(60_000);
    });

    it.each(['canceled', 'unpaid'])('a year that was never paid for is not given away when Stripe gives up (%s)', async (status) => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying(SCHOOL, { interval: 'year', days: 365 });
      sub.items.data[0].current_period_start = Math.floor(Date.now() / 1000) - 20 * 86_400;
      await t.deliver(about('customer.subscription.created', sub));
      await fail(sub);
      await t.setSchool(SCHOOL, { past_due_since: inDays(-9) });
      expect((await standing.standingOf(SCHOOL)).billing).toBe('read_only');
      sub.status = status;
      await t.deliver(about('customer.subscription.updated', sub));
      expect((await standing.standingOf(SCHOOL)).billing).toBe('read_only');
    });

    it('a school that cancels keeps what it paid for', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying(SCHOOL, { days: 12 });
      sub.cancel_at = sub.items.data[0].current_period_end;
      await t.deliver(about('customer.subscription.updated', sub));
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'active', cancel_at_period_end: true });
      expect((await t.as('admin', 'get', '/api/billing')).body).toMatchObject({ state: 'active', plan: 'small', cancelAtPeriodEnd: true, readOnlyFrom: expect.any(String) });
    });

    it('one cancelled at once in Stripe ends at once: the money may have gone back', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying(SCHOOL, { days: 12 });
      await t.deliver(about('customer.subscription.created', sub));
      end(sub);
      await t.deliver(about('customer.subscription.deleted', sub));
      expect((await t.as('admin', 'get', '/api/billing')).body).toMatchObject({ state: 'read_only', plan: null });
      expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
    });

    it('collection paused by hand gives nothing past what was paid for', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying(SCHOOL, { days: 30 });
      sub.pause_collection = { behavior: 'void', resumes_at: null };
      await t.deliver(about('customer.subscription.updated', sub));
      expect((await standing.standingOf(SCHOOL)).billing).toBe('active');
      // The next period begins, its invoice void: Stripe still says active.
      Object.assign(sub, { latest_invoice: { id: 'in_2', status: 'void', billing_reason: 'subscription_cycle' } });
      Object.assign(sub.items.data[0], { current_period_start: Math.floor(inDays(-2) / 1000), current_period_end: Math.floor(inDays(28) / 1000) });
      await t.deliver(about('customer.subscription.updated', sub));
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'paused' });
      expect((await standing.standingOf(SCHOOL)).billing).toBe('read_only');
      sub.pause_collection = null;
      sub.latest_invoice.status = 'paid';
      await t.deliver(about('customer.subscription.resumed', sub));
      expect((await standing.standingOf(SCHOOL)).billing).toBe('active');
    });

    it("Stripe giving up on the card doesn't take back the day the school was told, nor bring the trial limits back", async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying(SCHOOL, { interval: 'year', days: 365 });
      await t.deliver(about('customer.subscription.created', sub));
      sub.items.data[0].current_period_start = Math.floor(inDays(-3) / 1000);
      await fail(sub);
      await t.setSchool(SCHOOL, { past_due_since: inDays(-3) });
      const told = (await t.as('admin', 'get', '/api/billing')).body;
      expect(told).toMatchObject({ state: 'past_due', daysLeft: 4 });
      expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'past_due', onTrial: false });

      end(sub);
      sub.cancellation_details = { reason: 'payment_failed' };
      await t.deliver(about('customer.subscription.deleted', sub));
      expect((await t.as('admin', 'get', '/api/billing')).body).toMatchObject({ state: 'active', ending: true, plan: null, lastDay: told.lastDay, readOnlyFrom: told.readOnlyFrom });
      expect((await t.as('admin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
      await t.setSchool(SCHOOL, { past_due_since: inDays(-8) });
      expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'read_only', onTrial: false });
    });

    it('a first payment that never went through starts nothing', async () => {
      for (const status of ['incomplete', 'incomplete_expired']) {
        const sub = await paying(SCHOOL, { status, invoice: 'open' });
        await t.deliver(about('customer.subscription.created', sub));
        await t.deliver(about('invoice.payment_failed', sub));
      }
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
      expect(mockSend).not.toHaveBeenCalled();
    });
  });

  describe("whose it is", () => {
    const untouched = async () => { for (const school of [SCHOOL, OTHER, FOUNDER]) expect(await t.school(school)).toMatchObject(EMPTY); };
    const problem = async (code) => {
      const [event] = await t.billingEvents();
      expect(event).toMatchObject({ handled: true, error: code });
      return event.school;
    };

    it("a subscription that names one school on another school's customer changes neither", async () => {
      const customer = t.stripe.addCustomer(OTHER);
      await t.setSchool(OTHER, { stripe_customer_id: customer });
      const sub = t.stripe.addSubscription(customer, { school: SCHOOL });
      expect(answer(await t.deliver(about('customer.subscription.created', sub)))).toEqual(OK);
      await untouched();
      expect(await problem('customer_mismatch')).toBeNull();
      expect(mailTo(OWNER)).toEqual(["A subscription doesn't match its school"]);
      expect(mailTo('admin@example.test')).toEqual([]);
    });

    it("labels that agree on a school that has another customer change nothing", async () => {
      await paying(SCHOOL); // the school's real customer
      const sub = t.stripe.addSubscription(t.stripe.addCustomer(SCHOOL), { school: SCHOOL });
      await t.deliver(about('customer.subscription.created', sub));
      await untouched();
      await problem('customer_mismatch');
    });

    it("a customer that another school already has can't be given to a second one", async () => {
      const customer = t.stripe.addCustomer(SCHOOL);
      await t.setSchool(OTHER, { stripe_customer_id: customer });
      await t.deliver(about('customer.subscription.created', t.stripe.addSubscription(customer, { school: SCHOOL })));
      await untouched();
      await problem('customer_mismatch');
      await expect(t.pool().query('UPDATE schools SET stripe_customer_id = $1 WHERE school_code = $2', [customer, SCHOOL])).rejects.toThrow('schools_stripe_customer_idx');
    });

    it.each([['no label', undefined], ['an unknown school', 'NOSUCHSCHOOL'], ['nonsense', "X'; DROP TABLE schools; --"]])('a subscription with %s changes nobody, and the owner hears of it', async (_name, school) => {
      const sub = t.stripe.addSubscription(t.stripe.addCustomer(school), { school });
      expect(answer(await t.deliver(about('customer.subscription.created', sub)))).toEqual(OK);
      await untouched();
      expect(await problem('unknown_school')).toBeNull();
      expect(mailTo(OWNER)).toEqual(['A subscription for no school']);
    });

    it('a subscription Stripe has never heard of is answered 200, and not asked for again', async () => {
      expect(answer(await t.deliver(eventOf('customer.subscription.created', { id: 'sub_nosuch' })))).toEqual(OK);
      await problem('subscription_missing');
      await untouched();
    });

    it("a school's own subscription that Stripe no longer has is over, and the owner hears of it once", async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying();
      await t.deliver(about('customer.subscription.created', sub));
      mockSend.mockClear();
      t.stripe.subscriptions.delete(sub.id);
      for (let i = 0; i < 2; i += 1) expect(answer(await t.deliver(about('customer.subscription.updated', sub)))).toEqual(OK);
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'canceled', stripe_subscription_id: sub.id, past_due_since: null });
      expect((await standing.standingOf(SCHOOL)).billing).toBe('read_only');
      expect((await t.billingEvents()).map((e) => e.error)).toEqual([null, 'subscription_gone', 'subscription_missing']);
      expect(mailTo(OWNER)).toEqual(["A school's subscription is gone from Stripe", 'Playground School is now read-only', 'Playground School cancelled its plan']);
      expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
    });

    it("a school whose customer was deleted in Stripe still learns that its subscription ended", async () => {
      const sub = await paying(SCHOOL, { days: -1 });
      await t.deliver(about('customer.subscription.created', sub));
      t.stripe.deleteCustomer(sub.customer);
      await t.deliver(about('customer.subscription.deleted', sub));
      expect((await t.school(SCHOOL)).subscription_status).toBe('canceled');
    });

    it('a founder school with a subscription stays exempt, and the owner hears of it', async () => {
      const sub = await paying(FOUNDER, { status: 'past_due' });
      await t.deliver(about('customer.subscription.created', sub));
      expect(await problem('not_needed')).toBe(FOUNDER);
      expect((await standing.standingOf(FOUNDER)).billing).toBe('exempt');
      expect(mailTo(OWNER)).toEqual(['A school that pays nothing has a subscription']);
      expect(mailTo('founderadmin@example.test')).toEqual([]);
    });
  });

  // A key of another account answers "no such thing" to everything we ask, as it
  // does for something that is really gone. The school's own customer tells which.
  describe("a key that is another account's", () => {
    const PAID = async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
      const sub = await paying();
      await t.deliver(about('customer.subscription.created', sub));
      mockSend.mockClear();
      return sub;
    };
    const UNKNOWN = "Stripe doesn't know a school's customer";

    it('cuts nobody off: nothing is written, the event is asked for again, and the owner is told once', async () => {
      const sub = await PAID();
      const row = await t.school(SCHOOL);
      const events = [about('customer.subscription.updated', sub), about('invoice.paid', sub), about('customer.subscription.deleted', sub)];
      const [customers, subscriptions] = [new Map(t.stripe.customers), new Map(t.stripe.subscriptions)];
      t.stripe.wrongAccount();
      for (const event of events) for (let i = 0; i < 2; i += 1) expect((await t.deliver(event)).status).toBe(500);
      expect(await t.school(SCHOOL)).toEqual(row);
      expect((await standing.standingOf(SCHOOL)).billing).toBe('active');
      expect((await t.billingEvents()).slice(1).map((e) => [e.handled, e.error])).toEqual(events.map(() => [false, 'wrong_account']));
      expect(mailTo(OWNER)).toEqual([UNKNOWN]);
      expect(mailTo('admin@example.test')).toEqual([]);

      // The right key is back: Stripe sends them again, and they are handled.
      customers.forEach((c, id) => t.stripe.customers.set(id, c));
      subscriptions.forEach((s, id) => t.stripe.subscriptions.set(id, s));
      for (const event of events) expect(answer(await t.deliver(event))).toEqual(OK);
      expect((await t.billingEvents()).every((e) => e.handled && e.error === null)).toBe(true);
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'active' });
    });

    it('loses no first payment either: a subscription we had not heard of is asked for again', async () => {
      const event = about('checkout.session.completed', await paying());
      t.stripe.wrongAccount();
      expect((await t.deliver(event)).status).toBe(500);
      expect(await t.billingEvents()).toEqual([expect.objectContaining({ handled: false, error: 'wrong_account' })]);
      expect(await t.school(SCHOOL)).toMatchObject(EMPTY);
      expect(mailTo(OWNER)).toEqual([UNKNOWN]);
    });

    it('a subscription gone from a customer that was deleted is over: the account is the right one', async () => {
      const sub = await PAID();
      t.stripe.deleteCustomer(sub.customer);
      t.stripe.subscriptions.delete(sub.id);
      expect(answer(await t.deliver(about('customer.subscription.updated', sub)))).toEqual(OK);
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'canceled' });
      expect((await t.billingEvents()).at(-1)).toMatchObject({ handled: true, error: 'subscription_gone' });
    });

    it('one notice names every school it is about, and there is a new one only when more schools are', async () => {
      const [mine, theirs] = [await paying(SCHOOL), await paying(OTHER)];
      for (const sub of [mine, theirs]) await t.deliver(about('customer.subscription.created', sub));
      mockSend.mockClear();
      const kept = t.stripe.customers.get(theirs.customer);
      t.stripe.wrongAccount();
      t.stripe.customers.set(theirs.customer, kept); // only one is unknown so far
      await t.deliver(about('customer.subscription.updated', mine));
      expect(mailTo(OWNER)).toEqual([UNKNOWN]);
      t.stripe.customers.clear();
      for (let i = 0; i < 3; i += 1) for (const sub of [mine, theirs]) await t.deliver(about('customer.subscription.updated', sub));
      expect(mailTo(OWNER)).toEqual([UNKNOWN, "Stripe doesn't know the customers of 2 schools"]);
      const [mail] = mockSend.mock.calls.map(([m]) => m).filter((m) => m.subject.includes('2 schools'));
      for (const said of ['2 of the 2 schools', 'playground', 'maplegrove', 'Nothing was changed']) expect(mail.html).toContain(said);
    });
  });

  // Told once, when it happens: so what it says has to be true then.
  describe('what the owner is told of a plan that is cancelled', () => {
    const CANCELLED = 'Playground School cancelled its plan';
    const textOf = () => mockSend.mock.calls.map(([m]) => m).find((m) => m.subject === CANCELLED)?.html ?? '';
    const KEEPS = 'It keeps working until the end of what it paid for';

    it.each([
      ['set to end with the period', {}, (sub) => { sub.cancel_at = sub.items.data[0].current_period_end; }, KEEPS, null],
      ['ended at once', {}, (sub) => end(sub), 'Its plan is over and it is read-only now', KEEPS],
      ['gone from Stripe', {}, (sub) => { t.stripe.subscriptions.delete(sub.id); }, 'Its plan is over and it is read-only now', KEEPS],
      ['ended at once, with trial days left', { trial_ends_at: inDays(10) }, (sub) => end(sub), 'It is back on its free trial, which ends on', KEEPS],
      ['given up on by Stripe, never paid, in the week after the trial', { trial_ends_at: inDays(-2) }, async (sub) => {
        await t.setSchool(SCHOOL, { subscription_first_paid_at: null });
        sub.latest_invoice = { id: 'in_2', status: 'open', billing_reason: 'subscription_cycle' };
        end(sub);
      }, 'It had not been charged yet. Its free trial is over, and it becomes read-only on', KEEPS],
    ])('%s', async (_name, fields, cancel, said, notSaid) => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400), ...fields });
      const sub = await paying(SCHOOL, { days: 12 });
      await t.deliver(about('customer.subscription.created', sub));
      mockSend.mockClear();
      await cancel(sub);
      await t.deliver(about('customer.subscription.updated', sub));
      expect(textOf()).toContain(said);
      if (notSaid) expect(textOf()).not.toContain(notSaid);
    });
  });

  it('a day set in Stripe to end the plan, before what was paid for is used up, is the day it ends', async () => {
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-400) });
    const sub = await paying(SCHOOL, { days: 25 });
    sub.cancel_at = Math.floor(inDays(6) / 1000);
    await t.deliver(about('customer.subscription.updated', sub));
    const day = new Date(sub.cancel_at * 1000).toISOString();
    const view = async () => (await t.as('admin', 'get', '/api/billing')).body;
    const { torontoDay } = require('../../../services/schools/defaults');
    expect(await view()).toMatchObject({ state: 'active', ending: true, currentPeriodEnd: day, lastDay: torontoDay(new Date(day)) });
    end(sub, sub.cancel_at); // and so it does
    sub.cancel_at = Math.floor(inDays(-1) / 1000); sub.ended_at = sub.cancel_at;
    await t.deliver(about('customer.subscription.deleted', sub));
    expect((await view()).state).toBe('read_only');
  });

  describe('a second subscription', () => {
    it('two payment pages paid at once: the first is kept, and the owner is told the school pays twice', async () => {
      const first = await paying(SCHOOL, { plan: 'small' });
      const second = t.stripe.addSubscription(first.customer, { school: SCHOOL, plan: 'large' });
      await Promise.all([t.deliver(about('checkout.session.completed', first)), t.deliver(about('checkout.session.completed', second))]);
      const kept = (await t.school(SCHOOL)).stripe_subscription_id;
      expect([first.id, second.id]).toContain(kept);
      const dropped = kept === first.id ? second : first;
      expect((await t.billingEvents()).map((e) => e.error).sort()).toEqual(['second_subscription', null].sort());

      // Whatever else happens to the second, the first stays, and it is told once a day.
      await t.deliver(about('invoice.paid', dropped));
      await t.deliver(about('customer.subscription.updated', dropped));
      expect((await t.school(SCHOOL)).stripe_subscription_id).toBe(kept);
      expect(mailTo(OWNER).filter((s) => s === 'A school is paying twice')).toHaveLength(1);
      expect(mockSend.mock.calls.find(([m]) => m.subject === 'A school is paying twice')[0].html).toContain(dropped.id);

      // Once the owner has cancelled it, all is quiet.
      dropped.status = 'canceled';
      await t.deliver(about('customer.subscription.deleted', dropped));
      expect(await t.school(SCHOOL)).toMatchObject({ stripe_subscription_id: kept, subscription_status: 'active' });
    });

    it('is told even when the hour already had its ten notices', async () => {
      await t.pool().query("INSERT INTO owner_notices (kind, day) SELECT 'school:TEST' || n, CURRENT_DATE FROM generate_series(1, 10) n");
      const first = await paying();
      await t.deliver(about('customer.subscription.created', first));
      await t.deliver(about('customer.subscription.created', t.stripe.addSubscription(first.customer, { school: SCHOOL })));
      expect(mailTo(OWNER)).toEqual(['A school is paying twice']);
    });

    it('a new one takes over when the first is over, also when we had not heard', async () => {
      const first = await paying();
      await t.deliver(about('customer.subscription.created', first));
      first.status = 'canceled'; // its event is on its way
      const next = t.stripe.addSubscription(first.customer, { school: SCHOOL, plan: 'large' });
      await t.deliver(about('customer.subscription.created', next));
      expect(await t.school(SCHOOL)).toMatchObject({ stripe_subscription_id: next.id, plan: 'large' });
      expect((await t.billingEvents()).map((e) => e.error)).toEqual([null, null]);
      await t.deliver(about('customer.subscription.deleted', first));
      expect(await t.school(SCHOOL)).toMatchObject({ stripe_subscription_id: next.id, subscription_status: 'active' });
    });
  });

  it('the whole way: choose, pay, renew, miss a payment, pay again, cancel', async () => {
    const sub = await t.subscribe('admin', { plan: 'medium', interval: 'month' });
    await t.deliver(about('checkout.session.completed', sub));
    const state = async () => (await t.as('admin', 'get', '/api/billing')).body.state;
    expect(await state()).toBe('active');
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-90) });
    Object.assign(sub, { status: 'past_due', latest_invoice: { id: 'in_2', status: 'open', billing_reason: 'subscription_cycle' } });
    await t.deliver(about('invoice.payment_failed', sub));
    expect(await state()).toBe('past_due');
    expect((await t.as('admin', 'post', '/api/students').send({})).status).not.toBe(402);
    await t.setSchool(SCHOOL, { past_due_since: inDays(-8) });
    expect(await state()).toBe('read_only');
    expect((await t.as('admin', 'post', '/api/students').send({})).status).toBe(402);
    expect((await t.as('admin', 'post', '/api/billing/payment-method/session')).status).toBe(200);
    Object.assign(sub, { status: 'active', latest_invoice: { id: 'in_2', status: 'paid', billing_reason: 'subscription_cycle' } });
    await t.deliver(about('invoice.paid', sub));
    expect(await state()).toBe('active');
    expect((await t.as('admin', 'post', '/api/students').send({})).status).not.toBe(402);
    sub.status = 'canceled';
    sub.items.data[0].current_period_end = Math.floor(Date.now() / 1000) - 1;
    await t.deliver(about('customer.subscription.deleted', sub));
    expect(await state()).toBe('read_only');
    expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
  });
});
