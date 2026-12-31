// What SchoolMule's owner sees of each school's bill in Observe → Schools, and
// the three things they can change about it.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));
const { torontoDay } = require('../../../services/schools/defaults');
const { addDays } = require('../../../services/staffCheckIn/clock');
const { billingSetup, eventOf, endTrial, charge, FOUNDER, SCHOOL, OTHER, inDays } = require('../../helpers/billingSetup');

describe('Integration: Observe and the bill', () => {
  const t = billingSetup();
  const act = (code, action, body, who = 'owner') => t.as(who, 'post', `/api/observe/schools/${code}/${action}`).send(body);
  const list = async () => {
    const res = await t.as('owner', 'get', '/api/observe/schools');
    expect(res.status).toBe(200);
    return Object.fromEntries(res.body.data.map((s) => [s.code, s]));
  };
  const audits = async () => (await t.pool().query('SELECT school::text AS school, action, changes FROM audit_log ORDER BY ts')).rows;
  const ACTIONS = [['forget-stripe-customer', {}], ['trial', { days: 5 }], ['billing-exempt', { exempt: true }], ['custom-price', { monthlyCents: 45150 }]];

  it('shows each school its state, plan and price', async () => {
    const { rows: [{ id }] } = await t.pool().query('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    await t.pool().query("INSERT INTO students (name, grade, school, school_year_id) SELECT 'Test Student ' || n, '5', $1, $2 FROM generate_series(1, 3) n", [SCHOOL, id]);
    const end = inDays(12);
    await t.setSchool(SCHOOL, { stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', subscription_status: 'active', plan: 'medium', billing_interval: 'year', current_period_end: end, subscription_amount_cents: 179000, subscription_interval: 'year', subscription_discount_note: '20% off', custom_monthly_cents: 9900 });
    const schools = await list();
    expect(schools[SCHOOL].billing).toEqual({
      state: 'active', plan: 'medium', interval: 'year', charged: { amountCents: 179000, interval: 'year', discountNote: '20% off' },
      currentPeriodEnd: end.toISOString(), trialEndsAt: schools[SCHOOL].trialEndsAt, firstChargeOn: null, lastDay: null, readOnlyFrom: null, everPaid: false, paidTo: null, pastDueSince: null, customMonthlyCents: 9900, exempt: false, students: 3,
      taxLabel: null, ownerSet: false, startedAt: null, terms: null, nextCharge: null, enforced: null,
    });
    expect(schools[OTHER].billing).toMatchObject({ state: 'trial', plan: null, interval: null, charged: null, students: 0 });
    expect(schools[FOUNDER].billing).toMatchObject({ state: 'exempt', exempt: false, trialEndsAt: null });
  });

  it('says since when a payment has failed', async () => {
    const since = inDays(-3);
    await t.setSchool(SCHOOL, { stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', subscription_status: 'past_due', plan: 'small', trial_ends_at: inDays(-60), past_due_since: since });
    const schools = await list();
    expect(schools[SCHOOL].billing).toMatchObject({ state: 'past_due', pastDueSince: since.toISOString() });
    expect(schools[OTHER].billing.pastDueSince).toBeNull();
  });

  it('says when a school that chose a plan in its trial is charged first, as the school itself is told', async () => {
    const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
    await t.deliver(eventOf('customer.subscription.created', sub));
    const { firstChargeOn } = (await t.as('admin', 'get', '/api/billing')).body;
    expect(firstChargeOn).toBe(new Date(sub.trial_end * 1000).toISOString());
    const schools = await list();
    expect(schools[SCHOOL].billing).toMatchObject({ state: 'active', plan: 'small', firstChargeOn });
    expect(schools[OTHER].billing).toMatchObject({ state: 'trial', firstChargeOn: null });
  });

  it('says whether a school ever paid, and to when, whatever period Stripe has moved on to', async () => {
    const billing = async () => (await list())[SCHOOL].billing;
    const about = (sub, type) => t.deliver(eventOf(type, type.startsWith('invoice') ? { subscription: sub.id } : sub));
    const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
    await about(sub, 'customer.subscription.created');
    expect(await billing()).toMatchObject({ everPaid: false, paidTo: null });
    // Its trial ends, and the first charge fails: Stripe's period is a month on, and nothing was paid.
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-0.1) });
    endTrial(sub);
    charge(sub, false);
    await about(sub, 'invoice.payment_failed');
    expect(await billing()).toMatchObject({ state: 'past_due', everPaid: false, paidTo: null, currentPeriodEnd: expect.any(String) });

    charge(sub);
    await about(sub, 'invoice.paid');
    const paidTo = new Date(sub.items.data[0].current_period_end * 1000).toISOString();
    expect(await billing()).toMatchObject({ state: 'active', everPaid: true, paidTo });
    // A month later the renewal fails.
    endTrial(sub);
    charge(sub, false);
    await about(sub, 'invoice.payment_failed');
    const late = await billing();
    expect(late).toMatchObject({ state: 'past_due', everPaid: true, paidTo });
    expect(late.currentPeriodEnd > paidTo).toBe(true);
  });

  describe('forgetting its customer in Stripe', () => {
    const forget = (code = SCHOOL, who = 'owner') => act(code, 'forget-stripe-customer', {}, who);
    const ROW = "SELECT stripe_customer_id, stripe_subscription_id, subscription_status, subscription_first_paid_at, billing_first_paid_at, billing_paid_to, current_period_end, cancel_at_period_end, past_due_since, plan, billing_interval, subscription_amount_cents, subscription_interval, subscription_discount_note FROM schools WHERE school_code = $1";
    const row = async () => (await t.pool().query(ROW, [SCHOOL])).rows[0];
    const CLEAN = Object.fromEntries(['stripe_customer_id', 'stripe_subscription_id', 'subscription_status', 'subscription_first_paid_at', 'billing_first_paid_at', 'billing_paid_to', 'current_period_end', 'past_due_since', 'plan', 'billing_interval', 'subscription_amount_cents', 'subscription_interval', 'subscription_discount_note'].map((c) => [c, null]).concat([['cancel_at_period_end', false]]));
    const paying = async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60), custom_monthly_cents: 45150 });
      const sub = await t.subscribe('admin', { plan: 'custom', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      return sub;
    };

    it('clears a school made with a test key, under the live one, and it can choose a plan', async () => {
      const sub = await paying();
      t.stripe.wrongAccount();
      const res = await forget();
      expect(res.status).toBe(200);
      expect(res.body.data.billing).toMatchObject({ state: 'read_only', plan: null, everPaid: false, paidTo: null, customMonthlyCents: 45150 });
      expect(await row()).toEqual(CLEAN);
      expect(await audits()).toEqual([{ school: SCHOOL, action: 'school.stripe_customer_forget', changes: [{ key: 'stripeCustomer', label: 'Stripe customer', before: sub.customer, after: null }] }]);
      expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
      expect((await forget(OTHER)).status).toBe(200); // nothing to forget, and nothing written down
      expect(await audits()).toHaveLength(1);
      // A subscription without a customer is something, too.
      await t.setSchool(OTHER, { stripe_subscription_id: 'sub_alone', subscription_status: 'canceled' });
      expect((await forget(OTHER)).status).toBe(200);
      expect((await audits())[1]).toMatchObject({ school: OTHER, changes: [{ before: 'sub_alone', after: null }] });
    });

    // Stripe answers a repeated request with its first answer for a day, whatever became of what it made.
    it('of one deleted in Stripe, however often: the school gets one that is there, and no deleted one is ever on its row', async () => {
      const checkout = () => t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' });
      const seen = [];
      for (const forgets of [false, true, true, false, false, true]) {
        const res = await checkout();
        const customer = (await row()).stripe_customer_id;
        expect([res.status, t.stripe.customers.get(customer).deleted ?? false]).toEqual([200, false]);
        seen.push(customer);
        t.stripe.deleteCustomer(customer);
        if (forgets) expect((await forget()).status).toBe(200);
      }
      expect(new Set(seen).size).toBe(6);
      // And the answer to making one that was lost is still asked for again, and makes no second one.
      let lost = true;
      t.stripe.intercept((method, path) => (lost && method === 'POST' && path === '/v1/customers' ? () => { lost = false; throw new Error('socket hang up'); } : undefined));
      expect((await checkout()).status).toBe(502);
      const { size } = t.stripe.customers;
      expect((await checkout()).status).toBe(200);
      expect(t.stripe.customers.size).toBe(size);
    });

    it('is refused while Stripe, asked first, still has a subscription that can be charged', async () => {
      const sub = await paying();
      const before = await row();
      for (const status of ['active', 'trialing', 'past_due', 'unpaid', 'paused', 'incomplete']) {
        sub.status = status;
        const res = await forget();
        expect([status, res.status, res.body.code]).toEqual([status, 409, 'HAS_SUBSCRIPTION']);
      }
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect((await forget()).status).toBe(502);
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      expect([(await forget()).status, (await forget()).body.code]).toEqual([503, 'BILLING_NOT_READY']);
      expect(await row()).toEqual(before);
      expect(await audits()).toEqual([]);
    });

    it("is allowed once that has ended, also when the customer was deleted; it is the owner's alone", async () => {
      const sub = await paying();
      for (const who of ['admin', 'founderAdmin', 'teacher']) expect((await forget(SCHOOL, who)).status).toBe(403);
      t.stripe.deleteCustomer(sub.customer);
      expect((await forget()).status).toBe(200);
      expect(await row()).toEqual(CLEAN);
      // In the same account Stripe repeats its first answer, the deleted customer: a new one is made all the same.
      expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
      expect((await row()).stripe_customer_id).not.toBe(sub.customer);
      expect((await forget('NOSUCHSCHOOL')).status).toBe(404);
    });
  });

  it("is the owner's alone", async () => {
    for (const [action, body] of ACTIONS) for (const who of ['admin', 'founderAdmin', 'teacher']) expect((await act(SCHOOL, action, body, who)).status).toBe(403);
    expect(await audits()).toEqual([]);
  });

  it('with BILLING off there is no bill to see and nothing to change', async () => {
    t.env('BILLING', undefined);
    expect((await list())[SCHOOL].billing).toBeNull();
    for (const [action, body] of ACTIONS) expect((await act(SCHOOL, action, body)).status).toBe(404);
    expect(await audits()).toEqual([]);
  });

  it('404s an unknown school', async () => {
    for (const [action, body] of ACTIONS) expect((await act('NOSUCHSCHOOL', action, body)).status).toBe(404);
  });

  describe('more trial days', () => {
    const endDay = async () => { const { rows: [r] } = await t.pool().query('SELECT trial_ends_at AS at FROM schools WHERE school_code = $1', [SCHOOL]); return r.at; };

    it('count from the end of a trial that is running, and end with that Toronto day', async () => {
      const ends = new Date('2100-01-29T04:59:59.999Z'); // the end of the 28th
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      const res = await act(SCHOOL, 'trial', { days: 3 });
      expect([res.status, res.body.status, res.body.data.billing.trialEndsAt]).toEqual([200, 'success', '2100-02-01T04:59:59.999Z']);
      expect(await endDay()).toEqual(new Date('2100-02-01T04:59:59.999Z'));
      expect(await audits()).toEqual([{
        school: SCHOOL, action: 'school.trial_extend',
        changes: [{ key: 'trialEndsAt', label: 'Trial ends', before: '2100-01-29T04:59:59.999Z', after: '2100-02-01T04:59:59.999Z' }],
      }]);
    });

    it('count from today when it is over, and a read-only school can work again at once', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-100) });
      expect((await t.as('admin', 'post', '/api/students').send({})).status).toBe(402);
      const res = await act(SCHOOL, 'trial', { days: 10 });
      expect(res.body.data.billing.state).toBe('trial');
      expect(torontoDay(await endDay())).toBe(addDays(torontoDay(new Date()), 10));
      expect((await t.as('admin', 'post', '/api/students').send({})).status).not.toBe(402);
    });

    it('help a school whose subscription ended', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-100), stripe_subscription_id: 'sub_1', subscription_status: 'canceled', current_period_end: inDays(-5) });
      expect((await act(SCHOOL, 'trial', { days: 90 })).body.data.billing.state).toBe('trial');
    });

    it.each([[0], [91], [-1], [1.5], ['5'], [null], [undefined], [NaN]])('refuses %p days', async (days) => {
      const before = await endDay();
      const res = await act(SCHOOL, 'trial', { days });
      expect([res.status, res.body.code]).toEqual([400, 'BAD_INPUT']);
      expect(await endDay()).toEqual(before);
    });

    it('are not for a school of the owner, nor for one that pays', async () => {
      expect((await act(FOUNDER, 'trial', { days: 5 })).body.code).toBe('BILLING_NOT_NEEDED');
      for (const status of ['trialing', 'active', 'past_due', 'unpaid', 'paused']) {
        await t.setSchool(SCHOOL, { stripe_subscription_id: 'sub_1', subscription_status: status });
        const res = await act(SCHOOL, 'trial', { days: 5 });
        expect([status, res.status, res.body.code, res.body.message]).toEqual([status, 409, 'HAS_SUBSCRIPTION', expect.stringContaining('no trial to extend')]);
      }
      const { rows: [founder] } = await t.pool().query('SELECT trial_ends_at FROM schools WHERE school_code = $1', [FOUNDER]);
      expect(founder.trial_ends_at).toBeNull();
    });

    it('pressed twice at once are both given', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: new Date('2100-01-29T04:59:59.999Z') });
      await Promise.all([act(SCHOOL, 'trial', { days: 1 }), act(SCHOOL, 'trial', { days: 2 })]);
      expect(await endDay()).toEqual(new Date('2100-02-01T04:59:59.999Z'));
    });
  });

  describe('letting a school off', () => {
    it('opens a read-only school, lifts the trial limits, and can be taken back', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-100) });
      expect((await act(SCHOOL, 'billing-exempt', { exempt: true })).body.data.billing).toMatchObject({ state: 'exempt', exempt: true });
      expect((await t.as('admin', 'post', '/api/students').send({})).status).not.toBe(402);
      expect(await require('../../../services/schools/standing').standingOf(SCHOOL)).toMatchObject({ billing: 'exempt', onTrial: false });
      expect((await act(SCHOOL, 'billing-exempt', { exempt: true })).status).toBe(200); // again: nothing to record
      expect((await act(SCHOOL, 'billing-exempt', { exempt: false })).body.data.billing).toMatchObject({ state: 'read_only', exempt: false });
      expect((await audits()).map((a) => [a.action, a.changes[0].after])).toEqual([['school.billing_exempt', true], ['school.billing_exempt', false]]);
    });

    it('is refused while Stripe goes on charging it', async () => {
      await t.setSchool(SCHOOL, { stripe_subscription_id: 'sub_1', subscription_status: 'active' });
      const res = await act(SCHOOL, 'billing-exempt', { exempt: true });
      expect([res.status, res.body.code, res.body.message]).toEqual([409, 'ALREADY_SUBSCRIBED', expect.stringContaining('Stripe')]);
    });

    it.each([['true'], [1], [null], [undefined]])('refuses %p', async (exempt) => expect((await act(SCHOOL, 'billing-exempt', { exempt })).status).toBe(400));
  });

  describe('a price of its own', () => {
    it('is kept in cents, and can be taken away', async () => {
      expect((await act(SCHOOL, 'custom-price', { monthlyCents: 45150 })).body.data.billing.customMonthlyCents).toBe(45150);
      expect((await act(SCHOOL, 'custom-price', { monthlyCents: null })).body.data.billing.customMonthlyCents).toBeNull();
      expect((await audits()).map((a) => a.changes[0])).toEqual([
        { key: 'customMonthlyCents', label: 'Monthly price (cents)', before: null, after: 45150 }, { key: 'customMonthlyCents', label: 'Monthly price (cents)', before: 45150, after: null },
      ]);
    });

    it.each([[99], [8_000_001], [451.5], ['45150'], [undefined], [-45150], [0]])('refuses %p', async (monthlyCents) => {
      const res = await act(SCHOOL, 'custom-price', { monthlyCents });
      expect([res.status, res.body.code]).toEqual([400, 'BAD_INPUT']);
    });

    it.each([[100], [8_000_000]])('takes %p', async (monthlyCents) => expect((await act(SCHOOL, 'custom-price', { monthlyCents })).status).toBe(200));
  });

  it('a school Stripe goes on charging cannot be deleted', async () => {
    await t.pool().query('DELETE FROM users WHERE school = $1', [OTHER]);
    await t.setSchool(OTHER, { stripe_subscription_id: 'sub_1', subscription_status: 'past_due' });
    const res = await t.as('owner', 'delete', `/api/observe/schools/${OTHER}`);
    expect([res.status, res.body.message]).toEqual([409, expect.stringContaining('subscription')]);
    await t.setSchool(OTHER, { subscription_status: 'canceled' });
    expect((await t.as('owner', 'delete', `/api/observe/schools/${OTHER}`)).status).toBe(200);
  });
});
