// A school choosing a plan: what it is shown, Stripe's form to pay with, and
// everything that must not be possible. What it does with a plan it has is
// billingManage.routes.test.js. Stripe is a
// stand-in that takes the place of fetch.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));
const { billingSetup, eventOf, endTrial, charge, end, PEOPLE, FOUNDER, SCHOOL, OTHER, inDays } = require('../../helpers/billingSetup');

const { trialEnd } = require('../../../services/schoolSignup/rules');

const URL = '/api/billing';

describe('Integration: a school and its plan', () => {
  const t = billingSetup();
  const choose = (who, plan, interval) => t.as(who, 'post', `${URL}/checkout`).send({ plan, interval });
  const session = async (who) => {
    const { sessionExtras } = require('../../../services/account/sessionExtras');
    return (await sessionExtras({ user_id: PEOPLE[who].userId, school: PEOPLE[who].school })).schoolBilling;
  };
  const refusal = (res) => [res.status, res.body.status, res.body.code];
  const addStudents = async (school, n) => {
    const { rows: [{ id }] } = await t.pool().query('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [school]);
    await t.pool().query("INSERT INTO students (name, grade, school, school_year_id) SELECT 'Test Student ' || n, '5', $1, $2 FROM generate_series(1, $3) n", [school, id, n]);
  };

  describe('GET /api/billing', () => {
    it('shows a school on its trial everything the page needs', async () => {
      const ends = new Date('2100-01-29T04:59:59.999Z');
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      await addStudents(SCHOOL, 51);
      const res = await t.as('admin', 'get', URL);
      expect(res.status).toBe(200);
      expect(res.body).toEqual({
        publishableKey: 'pk_test_billing', taxOn: false, paymentMethod: null, openInvoice: null, details: null, creditCents: 0, stripeAnswered: true,
        cancelEnds: null, cancelWouldEndOn: null, chargePending: false, ownerSet: false, terms: null, nextCharge: null, enforced: null, dueAtSetupCents: null, dueAtSetup: null, taxLabel: null,
        can: { setUpPayment: false, choosePlan: true, changePlan: false, cancel: false, resume: false, updateCard: false, payNow: false, editDetails: false },
        enabled: true, state: 'trial', plan: null, interval: null, charged: null, ending: false, firstChargeOn: null, cancelledBeforeStart: false, chooseAgainFrom: null,
        until: '2100-01-29T04:59:59.999Z', lastDay: '2100-01-28', daysLeft: expect.any(Number),
        trialEndsAt: '2100-01-29T04:59:59.999Z', graceEndsAt: '2100-02-05T04:59:59.999Z', readOnlyFrom: '2100-02-05T05:00:00.000Z',
        currentPeriodEnd: null, cancelAtPeriodEnd: false, pastDueSince: null,
        students: 51, recommendedPlan: 'medium', overPlan: false, customMonthlyCents: null,
        plans: [
          { key: 'small', name: 'Small', minStudents: 0, maxStudents: 49, monthlyCents: 7900, annualCents: 79000 },
          { key: 'medium', name: 'Medium', minStudents: 50, maxStudents: 150, monthlyCents: 17900, annualCents: 179000 },
          { key: 'large', name: 'Large', minStudents: 151, maxStudents: 300, monthlyCents: 27500, annualCents: 275000 },
          { key: 'custom', name: 'Custom', minStudents: 301, maxStudents: null, monthlyCents: null, annualCents: null },
        ],
        taxNote: 'Prices are in Canadian dollars, plus applicable taxes.',
      });
    });

    it("counts this year's students, without the archived ones, and says when the plan is too small", async () => {
      await addStudents(SCHOOL, 52);
      await addStudents(OTHER, 5);
      await t.pool().query("UPDATE students_all SET is_archived = true WHERE school = $1 AND name IN ('Test Student 1', 'Test Student 2')", [SCHOOL]);
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      expect((await t.as('admin', 'get', URL)).body).toMatchObject({ state: 'active', plan: 'small', interval: 'month', students: 50, overPlan: true, recommendedPlan: 'medium' });
      expect((await t.as('otherAdmin', 'get', URL)).body).toMatchObject({ students: 5, overPlan: false });
    });

    it("carries a school's own price, a year being ten months", async () => {
      await t.setSchool(SCHOOL, { custom_monthly_cents: 45150 });
      const { body } = await t.as('admin', 'get', URL);
      expect(body.customMonthlyCents).toBe(45150);
      expect(body.plans.at(-1)).toMatchObject({ key: 'custom', monthlyCents: 45150, annualCents: 451500 });
    });

    it('says what Stripe really charges, apart from what the owner has set since', async () => {
      await t.setSchool(SCHOOL, { custom_monthly_cents: 45150 });
      const sub = await t.subscribe('admin', { plan: 'custom', interval: 'year' });
      sub.discounts = [{ id: 'di_1', end: null, source: { type: 'coupon', coupon: { duration: 'forever', percent_off: 20 } } }];
      await t.deliver(eventOf('customer.subscription.created', sub));
      const get = async () => (await t.as('admin', 'get', URL)).body;
      expect(await get()).toMatchObject({ plan: 'custom', interval: 'year', customMonthlyCents: 45150, charged: { amountCents: 451500, interval: 'year', discountNote: '20% off' } });

      expect((await t.as('owner', 'post', `/api/observe/schools/${SCHOOL}/custom-price`).send({ monthlyCents: 60000 })).status).toBe(200);
      expect(await get()).toMatchObject({ customMonthlyCents: 60000, charged: { amountCents: 451500, interval: 'year', discountNote: '20% off' } });

      // Changed in Stripe: the next look takes it over.
      sub.discounts = [];
      sub.items.data[0].price = { ...sub.items.data[0].price, unit_amount: 600000 };
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect((await get()).charged).toEqual({ amountCents: 600000, interval: 'year', discountNote: null });
      sub.status = 'canceled';
      await t.deliver(eventOf('customer.subscription.deleted', sub));
      expect(await get()).toMatchObject({ plan: null, charged: null });
    });

    it('says when a cancelled plan ends, there and in every session at the school', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      const NONE = { ownerSet: false, lastDay: null, ending: false, firstChargeOn: null, readOnlyFrom: null, cancelledBeforeStart: false, chooseAgainFrom: null };
      expect((await t.as('admin', 'get', URL)).body).toMatchObject({ state: 'active', cancelAtPeriodEnd: false, ending: false, readOnlyFrom: null });
      expect(await session('teacher')).toEqual({ ...NONE, state: 'active', daysLeft: null, until: null });

      const end = sub.items.data[0].current_period_end;
      sub.cancel_at = end;
      await t.deliver(eventOf('customer.subscription.updated', sub));
      // The day it ends is said, and is a day the school works all of.
      const { torontoDay } = require('../../../services/schools/defaults');
      const lastDay = torontoDay(new Date(end * 1000));
      const view = (await t.as('admin', 'get', URL)).body;
      expect(view).toMatchObject({ state: 'active', cancelAtPeriodEnd: true, ending: true, currentPeriodEnd: new Date(end * 1000).toISOString(), lastDay });
      expect(torontoDay(new Date(view.until))).toBe(lastDay);
      expect(Date.parse(view.readOnlyFrom) - Date.parse(view.until)).toBe(1);
      expect(await session('teacher')).toEqual({ ...NONE, state: 'active', daysLeft: 30, until: view.until, lastDay, ending: true, readOnlyFrom: view.readOnlyFrom });

      sub.cancel_at = null; // changed their mind
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect(await session('teacher')).toEqual({ ...NONE, state: 'active', daysLeft: null, until: null });
    });

    it('a school that was here before is exempt', async () => {
      expect((await t.as('founderAdmin', 'get', URL)).body).toMatchObject({ enabled: true, state: 'exempt', trialEndsAt: null, readOnlyFrom: null });
    });
  });

  it('is for full administrators only, in their own view', async () => {
    for (const [who, claims] of [['teacher', {}], ['parent', {}], ['admin', { role: 'PARENT', baseRole: 'ADMIN' }]]) {
      for (const [method, path] of [['get', URL], ['post', `${URL}/checkout`], ['post', `${URL}/cancel`], ['post', `${URL}/refresh`]]) {
        const res = await t.as(who, method, path, claims).send(method === 'post' ? { plan: 'small', interval: 'month' } : undefined);
        expect([who, path, res.status]).toEqual([who, path, 403]);
      }
    }
    const { rows: [role] } = await t.pool().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Test Role', '{users}') RETURNING role_id", [SCHOOL]);
    await t.pool().query("UPDATE users SET staff_role_id = $1 WHERE email = 'admin@example.test'", [role.role_id]);
    require('../../../services/access/accessStore').invalidateAll();
    expect((await choose('admin', 'small', 'month')).status).toBe(403);
    expect(t.stripe.calls).toEqual([]);
  });

  describe('POST /api/billing/checkout', () => {
    it("gives the page what it shows Stripe's form with, for that plan and this school, once it has a customer there", async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      const res = await choose('admin', 'medium', 'year');
      expect([res.status, res.body]).toEqual([200, { clientSecret: expect.stringMatching(/^cs_\w+_secret_/) }]);
      const [customer] = [...t.stripe.customers.values()];
      expect(customer).toMatchObject({ name: 'Playground School', email: 'admin@example.test', metadata: { school: SCHOOL } });
      expect(await t.school(SCHOOL)).toMatchObject({ stripe_customer_id: customer.id, stripe_subscription_id: null, subscription_status: null, plan: null });

      const [{ params, key }] = t.stripe.called('POST', '/v1/checkout/sessions');
      expect(key).toEqual(expect.any(String));
      const price = [...t.stripe.prices.values()].find((p) => p.lookup_key === 'schoolmule_medium_year');
      expect(params).toEqual({
        mode: 'subscription', ui_mode: 'embedded_page', customer: customer.id, client_reference_id: SCHOOL,
        metadata: { school: SCHOOL, plan: 'medium', interval: 'year', cents: '179000', first_charge: 'now', tax: 'off' },
        line_items: { 0: { quantity: '1', price: price.id } }, allowed_payment_method_types: { 0: 'card' }, allow_promotion_codes: 'true',
        subscription_data: { metadata: { school: SCHOOL }, description: 'Medium plan' },
        redirect_on_completion: 'if_required', return_url: 'https://schoolmule.test/billing?done=1', wallet_options: { link: { display: 'never' } },
        expires_at: expect.any(String),
      });
    });

    it('has Stripe work out the tax when BILLING_TAX is on', async () => {
      t.env('BILLING_TAX', 'on');
      await choose('admin', 'small', 'month');
      expect(t.stripe.called('POST', '/v1/checkout/sessions')[0].params).toMatchObject({
        automatic_tax: { enabled: 'true' }, customer_update: { address: 'auto' }, billing_address_collection: 'required',
      });
    });

    it("isn't ready, and says so, while the account isn't set up for it: nothing the school can do", async () => {
      t.env('BILLING_TAX', 'on');
      t.stripe.taxReady(false);
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      t.env('BILLING_TAX', undefined);
      await t.setSchool(SCHOOL, { custom_monthly_cents: 45150 });
      t.stripe.intercept((method, path) => { if (method === 'POST' && path === '/v1/checkout/sessions') throw t.stripe.refusal(400, { code: 'resource_missing', param: 'line_items[0][price_data][product]' }); });
      expect(refusal(await choose('admin', 'custom', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      t.stripe.intercept((_method, path) => { if (path === '/v1/customers') throw t.stripe.refusal(403, {}); }); // a key without the right to
      expect(refusal(await choose('otherAdmin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
    });

    it("doesn't call a mistake of ours an account that isn't set up, nor a Stripe that doesn't answer", async () => {
      t.stripe.intercept((method, path) => { if (method === 'POST' && path === '/v1/checkout/sessions') throw t.stripe.refusal(400, { param: 'subscription_data[trial_end]' }); });
      const res = await choose('admin', 'small', 'month');
      expect([refusal(res), res.body.message]).toEqual([[500, 'failed', 'SERVER_ERROR'], 'Something went wrong on our side, and nothing was changed. Try again, or contact SchoolMule.']);
    });

    it.each([['missing', undefined], ['a secret key by mistake', 'sk_test_billing'], ["the live mode's", 'pk_live_billing'], ['nonsense', 'pk_test_']])('makes no form the page could not show, the publishable key being %s, and gives it to nobody', async (_name, key) => {
      t.env('BILLING_STRIPE_PUBLISHABLE_KEY', key);
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      const { body } = await t.as('admin', 'get', URL);
      expect(body.publishableKey).toBeNull();
      expect(JSON.stringify(body)).not.toContain('sk_test');
    });

    it("a custom plan needs a price of the owner's, and is charged exactly that", async () => {
      expect(refusal(await choose('admin', 'custom', 'month'))).toEqual([400, 'failed', 'CUSTOM_PRICE_NEEDED']);
      expect(t.stripe.calls).toEqual([]);
      await t.setSchool(SCHOOL, { custom_monthly_cents: 45150 });
      expect((await choose('admin', 'custom', 'year')).status).toBe(200);
      expect(t.stripe.called('POST', '/v1/checkout/sessions')[0].params.line_items).toEqual({
        0: { quantity: '1', price_data: { currency: 'cad', unit_amount: '451500', recurring: { interval: 'year' }, product: 'schoolmule_custom', tax_behavior: 'exclusive' } },
      });
    });

    it.each([
      [{}], [{ plan: 'small' }], [{ interval: 'month' }], [{ plan: 'free', interval: 'month' }], [{ plan: 'small', interval: 'week' }],
      [{ plan: ['small'], interval: 'month' }], [{ plan: 'constructor', interval: 'month' }], [{ plan: 'small', interval: { a: 1 } }],
    ])('refuses %j', async (body) => {
      expect(refusal(await t.as('admin', 'post', `${URL}/checkout`).send(body))).toEqual([400, 'failed', 'BAD_INPUT']);
      expect(t.stripe.calls).toEqual([]);
    });

    it('nothing in the request can choose the school, the customer or the price', async () => {
      await t.as('admin', 'post', `${URL}/checkout?school=${OTHER}`).send({
        plan: 'large', interval: 'month', school: OTHER, customer: 'cus_other', cents: 1, monthlyCents: 1, price: 'price_x', metadata: { school: OTHER },
      });
      const [{ params }] = t.stripe.called('POST', '/v1/checkout/sessions');
      expect(params).toMatchObject({ client_reference_id: SCHOOL, metadata: { school: SCHOOL, cents: '27500' }, subscription_data: { metadata: { school: SCHOOL } } });
      expect((await t.school(OTHER)).stripe_customer_id).toBeNull();
    });

    it('founder and exempt schools have nothing to pay for', async () => {
      await t.setSchool(OTHER, { billing_exempt: true });
      expect(refusal(await choose('founderAdmin', 'small', 'month'))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      expect(refusal(await choose('otherAdmin', 'small', 'month'))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      expect(t.stripe.calls).toEqual([]);
      expect((await t.school(FOUNDER)).stripe_customer_id).toBeNull();
    });

    it.each(['active', 'trialing', 'past_due', 'unpaid', 'paused'])('refuses a second subscription next to one that is %s', async (status) => {
      await t.setSchool(SCHOOL, { stripe_customer_id: 'cus_1', stripe_subscription_id: 'sub_1', subscription_status: status, plan: 'small', past_due_since: inDays(-30) });
      expect(refusal(await choose('admin', 'large', 'month'))).toEqual([409, 'failed', 'ALREADY_SUBSCRIBED']);
      expect(t.stripe.calls).toEqual([]);
    });

    it('lets a school whose subscription ended start again, as the same customer', async () => {
      const customer = t.stripe.addCustomer(SCHOOL);
      await t.setSchool(SCHOOL, { stripe_customer_id: customer, stripe_subscription_id: 'sub_old', subscription_status: 'canceled', current_period_end: inDays(-90), trial_ends_at: inDays(-200) });
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
      expect(t.stripe.customers.size).toBe(1);
    });

    it("refuses a school that has just paid, though Stripe's event hasn't arrived, and learns of it", async () => {
      const sub = await t.subscribe('admin', { plan: 'medium', interval: 'month' });
      expect((await t.school(SCHOOL)).subscription_status).toBeNull();
      expect(refusal(await choose('admin', 'medium', 'month'))).toEqual([409, 'failed', 'ALREADY_SUBSCRIBED']);
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'trialing', stripe_subscription_id: sub.id, plan: 'medium' });
      expect(t.stripe.subscriptions.size).toBe(1);
    });

    it('a school has one payment page: a second press gets the same one, another choice closes it', async () => {
      const first = await choose('admin', 'small', 'month');
      expect((await choose('admin', 'small', 'month')).body.clientSecret).toBe(first.body.clientSecret);
      const other = await choose('admin', 'small', 'year');
      expect(other.body.clientSecret).not.toBe(first.body.clientSecret);
      expect(() => t.stripe.pay(first.body.clientSecret)).toThrow('closed');
      expect([...t.stripe.sessions.values()].map((s) => s.status)).toEqual(['expired', 'open']);
    });

    it('a page opened at an old price is not used again', async () => {
      await t.setSchool(SCHOOL, { custom_monthly_cents: 50000 });
      const first = await choose('admin', 'custom', 'month');
      await t.setSchool(SCHOOL, { custom_monthly_cents: 40000 });
      const second = await choose('admin', 'custom', 'month');
      expect(second.body.clientSecret).not.toBe(first.body.clientSecret);
      expect([...t.stripe.sessions.values()].map((s) => s.status)).toEqual(['expired', 'open']);
    });

    it('refuses while a first payment is still going through, and lets the school go on once it is given up', async () => {
      const customer = t.stripe.addCustomer(SCHOOL);
      await t.setSchool(SCHOOL, { stripe_customer_id: customer });
      const sub = t.stripe.addSubscription(customer, { school: SCHOOL, status: 'incomplete', invoice: 'open' });
      const res = await choose('admin', 'small', 'month');
      expect(refusal(res)).toEqual([409, 'failed', 'CHECKOUT_BUSY']);
      expect(res.body.message).toBe('A payment for your school is still going through. Try again later today, or contact SchoolMule.');
      expect(t.stripe.sessions.size).toBe(0);
      sub.created -= 23 * 3600 + 60;
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
    });

    // A card that is refused leaves an unfinished subscription behind, and the page open to try another card.
    it('gives back the page that is still open after a card was refused; refuses only when there is none for that plan', async () => {
      const first = await choose('admin', 'small', 'month');
      const { stripe_customer_id: customer } = await t.school(SCHOOL);
      t.stripe.addSubscription(customer, { school: SCHOOL, status: 'incomplete', invoice: 'open' });
      const again = await choose('admin', 'small', 'month');
      expect([again.status, again.body.clientSecret]).toEqual([200, first.body.clientSecret]);
      expect(refusal(await choose('admin', 'large', 'year'))).toEqual([409, 'failed', 'CHECKOUT_BUSY']);
      expect([...t.stripe.sessions.values()].map((s) => s.status)).toEqual(['open']);
    });

    describe('one at a time, by a row of its own', () => {
      const locks = async () => (await t.pool().query('SELECT school, expires_at > NOW() AS held FROM billing_locks')).rows;

      it('holds no connection and no session lock while Stripe is asked, and leaves nothing behind', async () => {
        const db = require('../../../config/database');
        const connect = jest.spyOn(db, 'connect'); // query borrows a connection for itself, with a callback
        const during = [];
        t.stripe.intercept(async () => {
          const inUse = db.totalCount - db.idleCount;
          const { rows: [r] } = await t.pool().query(`SELECT (SELECT count(*)::int FROM pg_locks WHERE locktype = 'advisory') AS advisory,
            (SELECT count(*)::int FROM pg_stat_activity WHERE datname = current_database() AND state LIKE 'idle in transaction%') AS idle`);
          during.push({ ...r, inUse, locks: await locks() });
        });
        expect((await choose('admin', 'small', 'month')).status).toBe(200);
        expect(during.length).toBeGreaterThan(3);
        for (const d of during) expect(d).toEqual({ advisory: 0, idle: 0, inUse: 0, locks: [{ school: SCHOOL, held: true }] });
        expect(connect.mock.calls.filter((args) => !args.length)).toEqual([]);
        expect(await locks()).toEqual([]);
        t.stripe.intercept(() => { throw new Error('socket hang up'); });
        expect((await choose('admin', 'small', 'month')).status).toBe(502);
        expect(await locks()).toEqual([]);
      });

      it('one that a server left behind counts for nothing once it has run out', async () => {
        const left = (seconds) => t.pool().query(`INSERT INTO billing_locks (school, holder, expires_at) VALUES ($1, gen_random_uuid(), NOW() + make_interval(secs => $2))
          ON CONFLICT (school) DO UPDATE SET expires_at = EXCLUDED.expires_at`, [SCHOOL, seconds]);
        await left(30);
        expect(refusal(await choose('admin', 'small', 'month'))).toEqual([409, 'failed', 'CHECKOUT_BUSY']);
        expect(t.stripe.calls).toEqual([]);
        expect((await choose('otherAdmin', 'small', 'month')).status).toBe(200);
        await left(-1);
        expect((await choose('admin', 'small', 'month')).status).toBe(200);
      });

      it('one that took too long, and was taken by somebody else, sells nothing and lets the other be', async () => {
        t.stripe.intercept(async (method, path) => {
          if (path === '/v1/subscriptions') await t.pool().query('UPDATE billing_locks SET holder = gen_random_uuid()');
        });
        expect(refusal(await choose('admin', 'small', 'month'))).toEqual([409, 'failed', 'CHECKOUT_BUSY']);
        expect(t.stripe.sessions.size).toBe(0);
        expect(await locks()).toEqual([{ school: SCHOOL, held: true }]);
      });
    });

    // Whatever NODE_ENV says: a server where it was forgotten must not take pretend cards.
    it.each(['production', 'development', undefined])('takes no test key unless it is said on purpose, NODE_ENV being %s', async (env) => {
      t.env('NODE_ENV', env);
      t.env('BILLING_ALLOW_TEST_KEY', undefined);
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect(t.stripe.calls).toEqual([]);
      expect((await t.as('admin', 'get', URL)).body).toMatchObject({ enabled: true, state: 'trial' });
      t.env('BILLING_ALLOW_TEST_KEY', 'yes');
      expect((await choose('admin', 'small', 'month')).status).toBe(503);
      t.env('BILLING_ALLOW_TEST_KEY', 'on');
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
    });

    it('opens no second page when the first was paid on this very moment', async () => {
      await choose('admin', 'small', 'month');
      t.stripe.intercept((method, path) => { if (path.endsWith('/expire')) t.stripe.sessions.forEach((s) => { s.status = 'complete'; }); });
      expect(refusal(await choose('admin', 'large', 'month'))).toEqual([409, 'failed', 'CHECKOUT_BUSY']);
      expect(t.stripe.sessions.size).toBe(1);
    });

    it('two administrators at the same moment get one page between them', async () => {
      await t.pool().query(`INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
        VALUES ('550e8400-e29b-41d4-a716-446655441099', 'second@example.test', 'Test Person', '!', 'Test', 'Person', $1, 'ADMIN', true, true)`, [SCHOOL]);
      t.stripe.intercept(() => new Promise((resolve) => setTimeout(resolve, 30)));
      const second = { userId: '550e8400-e29b-41d4-a716-446655441099', email: 'second@example.test' };
      const all = await Promise.all([
        choose('admin', 'small', 'month'), t.as('admin', 'post', `${URL}/checkout`, second).send({ plan: 'large', interval: 'year' }),
        choose('admin', 'medium', 'month'),
      ]);
      expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(all.filter((r) => r.status === 409).map((r) => r.body.code)).toEqual(['CHECKOUT_BUSY', 'CHECKOUT_BUSY']);
      expect([t.stripe.sessions.size, t.stripe.customers.size]).toEqual([1, 1]);
      // And the school is free again afterwards.
      t.stripe.intercept(null);
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
    });

    it("another school's press is not held up", async () => {
      t.stripe.intercept(() => new Promise((resolve) => setTimeout(resolve, 30)));
      const both = await Promise.all([choose('admin', 'small', 'month'), choose('otherAdmin', 'small', 'month')]);
      expect(both.map((r) => r.status)).toEqual([200, 200]);
    });

    it("never charges a price that isn't the one shown", async () => {
      const price = [...t.stripe.prices.values()].find((p) => p.lookup_key === 'schoolmule_small_month');
      for (const wrong of [{ unit_amount: 9900 }, { currency: 'usd' }, { recurring: { interval: 'year', interval_count: 1 } }, { recurring: { interval: 'month', interval_count: 3 } }, { active: false }]) {
        const right = { ...price };
        Object.assign(price, wrong);
        expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
        Object.assign(price, right);
      }
      expect(t.stripe.sessions.size).toBe(0);
    });

    it('makes the customer anew when somebody deleted it in Stripe', async () => {
      await choose('admin', 'small', 'month');
      const { stripe_customer_id: gone } = await t.school(SCHOOL);
      t.stripe.deleteCustomer(gone);
      t.stripe.sessions.clear();
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
      const { stripe_customer_id: made } = await t.school(SCHOOL);
      expect(made).not.toBe(gone);
      expect(t.stripe.customers.get(made).metadata).toEqual({ school: SCHOOL });
    });

    it("a key of another account makes no second customer: the school's own stays on record, and the owner is told", async () => {
      await t.subscribe();
      const before = await t.school(SCHOOL);
      expect(before.stripe_customer_id).toEqual(expect.any(String));
      t.stripe.wrongAccount();
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect(await t.school(SCHOOL)).toEqual(before);
      expect(t.stripe.called('POST', '/v1/customers')).toHaveLength(1);
      expect(t.stripe.customers.size).toBe(0);
      await require('../../../services/billing/events').settled();
      expect(await t.notices()).toEqual([`${SCHOOL} stripe_customer_unknown`]);
    });

    it('one person can press so many times, and another school can go on', async () => {
      for (let i = 0; i < 30; i += 1) await choose('admin', 'nothing', 'month');
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([429, 'failed', 'TOO_MANY_TRIES']);
      expect((await choose('otherAdmin', 'small', 'month')).status).toBe(200);
    });

    it('says so when Stripe or its key is missing, and gives nothing away', async () => {
      t.stripe.intercept(() => { throw new Error('getaddrinfo ENOTFOUND api.stripe.com'); });
      const down = await choose('admin', 'small', 'month');
      expect(refusal(down)).toEqual([502, 'failed', 'STRIPE_UNAVAILABLE']);
      expect(JSON.stringify(down.body)).not.toMatch(/stripe\.com|sk_test|ENOTFOUND/);
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect((await t.as('admin', 'get', URL)).status).toBe(200);
    });
  });

  describe('choosing a plan in the free trial', () => {
    const standing = () => require('../../../services/schools/standing').standingOf(SCHOOL);
    const view = async () => (await t.as('admin', 'get', URL)).body;
    const seconds = (at) => Math.floor(at / 1000);
    const startOf = (at) => new Date(seconds(at) * 1000).toISOString();
    const sessionParams = () => t.stripe.called('POST', '/v1/checkout/sessions').at(-1).params;

    it('charges nothing until the trial ends, and keeps the trial limits until the first payment', async () => {
      const ends = trialEnd(new Date(), 20);
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      const sub = await t.subscribe('admin', { plan: 'medium', interval: 'month' });
      expect(sessionParams().subscription_data.trial_end).toBe(String(seconds(ends)));
      await t.deliver(eventOf('customer.subscription.created', sub));
      expect(await view()).toMatchObject({ state: 'active', plan: 'medium', ending: false, firstChargeOn: startOf(ends), readOnlyFrom: null, charged: { amountCents: 17900 } });
      expect(await session('teacher')).toMatchObject({ state: 'active', firstChargeOn: startOf(ends) });
      expect(await standing()).toMatchObject({ billing: 'active', onTrial: true });

      // The trial ends: Stripe says active at once, and tries the card an hour later.
      await t.setSchool(SCHOOL, { trial_ends_at: trialEnd(new Date(), -1) });
      endTrial(sub);
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect(await view()).toMatchObject({ state: 'active', firstChargeOn: null });
      expect(await standing()).toMatchObject({ onTrial: true });
      charge(sub);
      await t.deliver(eventOf('invoice.paid', { id: 'in_1', subscription: sub.id }));
      expect(await standing()).toMatchObject({ billing: 'active', onTrial: false });
      const { subscription_first_paid_at: first } = await t.school(SCHOOL);
      expect(first).toEqual(expect.any(Date));
      // Later payments, and one that fails, leave the date alone.
      charge(sub, false);
      await t.deliver(eventOf('invoice.payment_failed', { id: 'in_1', subscription: sub.id }));
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'past_due', subscription_first_paid_at: first });
    });

    it('changing the plan in the hour before the card is tried lifts nothing', async () => {
      const sub = await t.subscribe();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-0.02) });
      endTrial(sub);
      const change = async (status, paid) => {
        sub.latest_invoice = { id: 'in_change', status, billing_reason: 'subscription_update', amount_paid: paid };
        await t.deliver(eventOf('customer.subscription.updated', sub));
        return (await standing()).onTrial;
      };
      expect(await change('open', 0)).toBe(true);
      expect(await change('paid', 0)).toBe(true); // nothing to pay for the change itself
      expect(await change('paid', 4200)).toBe(false);
      expect(await change('open', 0)).toBe(false); // once paid, it stays
    });

    it('a first charge that fails is a payment that failed: a week to fix the card', async () => {
      const sub = await t.subscribe();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-0.1) });
      endTrial(sub);
      charge(sub, false);
      await t.deliver(eventOf('invoice.payment_failed', { id: 'in_1', subscription: sub.id }));
      expect(await view()).toMatchObject({ state: 'past_due' });
      expect(await standing()).toMatchObject({ onTrial: true });
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_first_paid_at: null });
    });

    // The last two days, to the minute: __tests__/unit/services/billing/firstCharge.test.js.
    it.each([[3, true], [1, false], [0, false], [-1, false]])('with a trial that ends in %i days the first charge waits for the end: %p', async (days, waits) => {
      const ends = trialEnd(new Date(), days);
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
      expect(sessionParams().subscription_data.trial_end).toBe(waits ? String(seconds(ends)) : undefined);
      expect(sessionParams().metadata.first_charge).toBe(waits ? String(seconds(ends)) : 'now');
    });

    it('a page that would charge on another day is not used again', async () => {
      const first = await choose('admin', 'small', 'month');
      expect((await choose('admin', 'small', 'month')).body.clientSecret).toBe(first.body.clientSecret);
      expect((await t.as('owner', 'post', `/api/observe/schools/${SCHOOL}/trial`).send({ days: 10 })).status).toBe(200);
      expect((await choose('admin', 'small', 'month')).body.clientSecret).not.toBe(first.body.clientSecret);
      expect([...t.stripe.sessions.values()].map((s) => s.status)).toEqual(['expired', 'open']);
    });

    it('cancelled before the first charge, the school is back on its trial, and can choose again', async () => {
      const sub = await t.subscribe();
      await t.deliver(eventOf('customer.subscription.created', sub));
      sub.cancel_at = sub.trial_end; // the portal: at the end of the trial
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect(await view()).toMatchObject({ state: 'trial', ending: false, firstChargeOn: null, readOnlyFrom: expect.any(String) });
      expect(refusal(await choose('admin', 'large', 'month'))).toEqual([409, 'failed', 'ALREADY_SUBSCRIBED']); // the portal takes it back
      end(sub);
      await t.deliver(eventOf('customer.subscription.deleted', sub));
      expect(await view()).toMatchObject({ state: 'trial', plan: null, firstChargeOn: null });
      expect((await choose('admin', 'large', 'month')).status).toBe(200);
    });
  });

  describe('POST /api/billing/start-over', () => {
    const startOver = (who = 'admin') => t.as(who, 'post', `${URL}/start-over`).send({ school: OTHER, subscription: 'sub_other' });
    const cancelled = async () => {
      const sub = await t.subscribe('admin', { plan: 'medium', interval: 'month' });
      sub.cancel_at = sub.trial_end; // as the portal does
      await t.deliver(eventOf('customer.subscription.updated', sub));
      return sub;
    };

    it('ends now a plan that was cancelled before its first charge, so that one can be chosen again', async () => {
      const sub = await cancelled();
      const before = (await t.as('admin', 'get', URL)).body;
      const { addDays } = require('../../../services/staffCheckIn/clock');
      expect(before).toMatchObject({ state: 'trial', plan: 'medium', cancelledBeforeStart: true, chooseAgainFrom: addDays(before.lastDay, 1) });
      expect(await session('admin')).toMatchObject({ state: 'trial', cancelledBeforeStart: true, chooseAgainFrom: before.chooseAgainFrom });
      expect(refusal(await choose('admin', 'small', 'month'))).toEqual([409, 'failed', 'ALREADY_SUBSCRIBED']);

      const res = await startOver();
      expect([res.status, res.body]).toEqual([200, expect.objectContaining({ enabled: true, state: 'trial', plan: null, cancelledBeforeStart: false, chooseAgainFrom: null, lastDay: before.lastDay })]);
      expect(t.stripe.called('DELETE', `/v1/subscriptions/${sub.id}`)).toHaveLength(1);
      expect(sub.status).toBe('canceled');
      expect(await session('admin')).toMatchObject({ state: 'trial', cancelledBeforeStart: false });
      expect((await choose('admin', 'small', 'month')).status).toBe(200);
    });

    it.each([
      ['no plan at all', async () => {}],
      ['a plan nobody cancelled', async () => { const sub = await t.subscribe(); await t.deliver(eventOf('customer.subscription.created', sub)); }],
      ['a plan that was paid for and is ending', async () => {
        await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
        const sub = await t.subscribe();
        sub.cancel_at = sub.items.data[0].current_period_end;
        await t.deliver(eventOf('customer.subscription.updated', sub));
      }],
      // We think it is cancelled. Stripe is asked first, and knows better.
      ['a cancellation taken back a moment ago', async () => { const sub = await cancelled(); sub.cancel_at = null; }],
      ['a trial that has just ended', async () => { const sub = await cancelled(); endTrial(sub); }],
      ['one that is gone from Stripe', async () => { const sub = await cancelled(); t.stripe.subscriptions.delete(sub.id); }],
    ])('ends nothing with %s', async (_name, arrange) => {
      await arrange();
      expect(refusal(await startOver())).toEqual([409, 'failed', 'NOT_CANCELLED']);
      expect(t.stripe.calls.filter((c) => c.method === 'DELETE')).toEqual([]);
    });

    it("is for full administrators, for their own school, and says so when Stripe can't be asked", async () => {
      const sub = await cancelled();
      for (const who of ['teacher', 'parent']) expect((await startOver(who)).status).toBe(403);
      expect(refusal(await startOver('otherAdmin'))).toEqual([409, 'failed', 'NOT_CANCELLED']);
      expect(refusal(await startOver('founderAdmin'))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect(refusal(await startOver())).toEqual([502, 'failed', 'STRIPE_UNAVAILABLE']);
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      expect(refusal(await startOver())).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect(sub.status).toBe('trialing');
    });

    it("writes nothing, and says it isn't ready, with a key of another account", async () => {
      await cancelled();
      const before = await t.school(SCHOOL);
      t.stripe.wrongAccount();
      expect(refusal(await startOver())).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect(await t.school(SCHOOL)).toEqual(before);
    });
  });

  describe('POST /api/billing/refresh', () => {
    const refresh = (who = 'admin') => t.as(who, 'post', `${URL}/refresh`).send({ school: OTHER });

    it('learns of a payment whose event has not come', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60) });
      const sub = await t.subscribe();
      expect((await t.as('admin', 'get', URL)).body.state).toBe('read_only');
      const res = await refresh();
      expect([res.status, res.body]).toEqual([200, expect.objectContaining({ enabled: true, state: 'active', plan: 'small' })]);
      expect((await t.school(SCHOOL)).stripe_subscription_id).toBe(sub.id);
      expect((await t.school(OTHER)).stripe_customer_id).toBeNull();
    });

    it('asks also when all looks well here', async () => {
      const sub = await t.subscribe();
      await t.deliver(eventOf('customer.subscription.created', sub));
      sub.cancel_at = sub.trial_end;
      expect((await refresh()).body).toMatchObject({ state: 'trial', cancelAtPeriodEnd: true });
    });

    it('is asked once in ten seconds a school, whoever presses', async () => {
      expect((await refresh()).status).toBe(200);
      const tooSoon = await refresh();
      expect(refusal(tooSoon)).toEqual([429, 'failed', 'TOO_MANY_TRIES']);
      expect(Number.isInteger(tooSoon.body.retryAfterSeconds)).toBe(true);
      expect(tooSoon.body.retryAfterSeconds).toBeGreaterThanOrEqual(1);
      expect(tooSoon.body.retryAfterSeconds).toBeLessThanOrEqual(10);
      expect((await refresh('otherAdmin')).status).toBe(200);
    });

    it("a key of another account changes nothing", async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60) });
      const sub = await t.subscribe();
      await t.deliver(eventOf('customer.subscription.created', sub));
      const before = await t.school(SCHOOL);
      t.stripe.wrongAccount();
      expect((await refresh()).body).toMatchObject({ enabled: true, state: 'active', plan: 'small' });
      expect(await t.school(SCHOOL)).toEqual(before);
    });

    it('answers with what is known when Stripe or its key is missing', async () => {
      await t.setSchool(SCHOOL, { stripe_customer_id: t.stripe.addCustomer(SCHOOL) });
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect((await refresh()).body).toMatchObject({ enabled: true, state: 'trial' });
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      require('../../../routes/billing.routes').limiters.forEach((limiter) => limiter.resetKey(SCHOOL));
      expect((await refresh()).body).toMatchObject({ enabled: true, state: 'trial' });
    });
  });

  describe('with BILLING off', () => {
    it('there is nothing here', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60) });
      for (const value of [undefined, 'true', 'ON']) {
        t.env('BILLING', value);
        for (const who of ['admin', 'teacher', 'founderAdmin']) {
          const res = await t.as(who, 'get', URL);
          expect([res.status, res.body]).toEqual([200, { enabled: false }]);
        }
        expect((await choose('admin', 'small', 'month')).status).toBe(404);
        expect((await t.as('admin', 'post', `${URL}/cancel`)).status).toBe(404);
        expect((await t.as('admin', 'post', `${URL}/refresh`)).status).toBe(404);
        expect((await t.as('admin', 'post', `${URL}/start-over`)).status).toBe(404);
      }
      expect(t.stripe.calls).toEqual([]);
    });
  });
});
