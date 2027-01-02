// Founder schools paying through SchoolMule, at a price the owner agreed with
// each: from Observe, over the school's own page, to Stripe and back, month by
// month. The clock is set to a day in 2027 (only for our own code: the database
// has its own); Stripe is a stand-in that answers as its sandbox did.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const standing = require('../../../services/schools/standing');
const { checkSchool, settled } = require('../../../services/billing/events');
const { sendDueNotices } = require('../../../services/billing/notices');
const { sweep } = require('../../../services/billing/worker');
const { clientFromEnv } = require('../../../services/billing/stripe');
const { anchorOf, addMonths } = require('../../../services/billing/agreed');
const { sessionExtras } = require('../../../services/account/sessionExtras');
const { heldSchools } = require('../../../services/email/sendingGate');
const { billingSetup, eventOf, FOUNDER, SCHOOL, OTHER, OWNER, PEOPLE } = require('../../helpers/billingSetup');

const DAY = 86_400_000;
const TERMS = [{ from: '2027-01', monthlyCents: 7500 }, { from: '2027-07', monthlyCents: null }, { from: '2027-09', monthlyCents: 15000 }];
const NOT_CLOCKS = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'];

describe('Integration: a founder school at an agreed price', () => {
  const t = billingSetup();
  const setClock = (iso) => { jest.useFakeTimers({ now: new Date(iso), doNotFake: NOT_CLOCKS }); standing.refresh(); };
  // The other two schools are on their trial all the while.
  beforeEach(async () => { await t.setSchool(SCHOOL, { trial_ends_at: new Date('2030-01-01') }); await t.setSchool(OTHER, { trial_ends_at: new Date('2030-01-01') }); setClock('2026-12-20T15:00:00Z'); mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null }); });
  afterEach(() => jest.useRealTimers());

  const owner = (method, path, body, code = FOUNDER) => t.as('owner', method, `/api/observe/schools/${code}${path}`).send(body);
  const begin = async (terms = TERMS) => { const res = await owner('post', '/billing/start', { terms }); await settled(); return res; };
  const school = (method, path = '', body = undefined, who = 'founderAdmin') => t.as(who, method, `/api/billing${path}`).send(body);
  const page = async () => (await school('get')).body;
  const refusal = (res) => [res.status, res.body.code];
  const row = async () => (await t.pool().query('SELECT * FROM schools WHERE school_code = $1', [FOUNDER])).rows[0];
  const audits = async () => (await t.pool().query("SELECT school::text AS school, action, source, changes FROM audit_log WHERE action LIKE '%billing%' ORDER BY ts")).rows;
  const mails = () => mockSend.mock.calls.map(([m]) => [[].concat(m.to).join(), m.subject]);
  const about = (sub, type = 'customer.subscription.updated') => t.deliver(eventOf(type, type.startsWith('invoice') ? { subscription: sub.id } : sub));
  const theSub = () => [...t.stripe.subscriptions.values()].at(-1);
  /** What Stripe will charge on each 1st, as its schedule has it. */
  const ahead = (sub, months) => {
    const phases = t.stripe.schedules.get(sub.schedule)?.phases ?? [];
    return months.map((m) => { const at = anchorOf(m); const p = phases.find((x) => at >= x.start_date && at < x.end_date) ?? phases.at(-1); return p ? t.stripe.prices.get(p.items[0].price).unit_amount : sub.items.data[0].price.unit_amount; });
  };
  const YEAR = Array.from({ length: 12 }, (_, i) => addMonths('2027-01', i));
  const AGREED = [7500, 7500, 7500, 7500, 7500, 7500, 0, 0, 15000, 15000, 15000, 15000];

  /** The school's administrator adds a card. */
  const addCard = async (card) => {
    const res = await school('post', '/checkout');
    expect([res.status, Object.keys(res.body)]).toEqual([200, ['clientSecret']]);
    const form = t.stripe.saveCard(res.body.clientSecret, card);
    const done = await school('post', '/payment-method/confirm');
    await settled();
    return { form, done, sub: theSub() };
  };
  const paying = async (clock = '2027-01-10T15:00:00Z') => { await begin(); setClock(clock); const { sub } = await addCard(); t.stripe.take(sub); await about(sub, 'invoice.paid'); mockSend.mockClear(); return sub; };

  describe('until the owner starts it', () => {
    it('nothing is different, for the school or its people', async () => {
      const before = await row();
      expect(await page()).toMatchObject({ enabled: true, state: 'exempt', ownerSet: false, terms: null, nextCharge: null, dueAtSetupCents: null, can: { setUpPayment: false, choosePlan: false, updateCard: false, editDetails: false } });
      for (const [method, path, body] of [['post', '/checkout', { plan: 'small', interval: 'month' }], ['post', '/payment-method/session'], ['post', '/payment-method/confirm'], ['post', '/pay-now'], ['post', '/cancel'], ['get', '/invoices'], ['post', '/change-plan/preview', { plan: 'small', interval: 'month' }]]) {
        expect([path, ...refusal(await school(method, path, body))]).toEqual([path, 409, 'BILLING_NOT_NEEDED']);
      }
      expect((await sessionExtras({ user_id: PEOPLE.founderAdmin.userId, school: FOUNDER })).schoolBilling).toBeNull();
      expect(await standing.standingOf(FOUNDER)).toMatchObject({ onTrial: false, billing: 'exempt' });
      await sweep();
      await sendDueNotices(FOUNDER);
      expect([t.stripe.calls, mails(), await row()]).toEqual([[], [], before]);
    });

    it('also with prices left over, and the switch on by hand', async () => {
      await t.pool().query("INSERT INTO billing_price_schedule VALUES ($1, '2026-01-01', 7500)", [FOUNDER]);
      await t.setSchool(FOUNDER, { billing_enforced: true, billing_enforced_at: new Date('2026-01-01'), trial_ends_at: new Date('2026-01-01') });
      expect(await standing.standingOf(FOUNDER)).toMatchObject({ onTrial: false, billing: 'exempt' });
      expect(await standing.isReadOnly(FOUNDER)).toBe(false);
      expect((await heldSchools(t.pool())).length).toBe(0);
      await sweep();
      expect([t.stripe.calls, mails()]).toEqual([[], []]);
    });
  });

  describe('the owner', () => {
    it('starts it: the school is asked for a card, once, and nothing else changes for it', async () => {
      const res = await begin();
      expect(res.status).toBe(200);
      expect(res.body.data.billing).toMatchObject({ state: 'invited', ownerSet: true, terms: TERMS, startedAt: '2026-12-20T15:00:00.000Z', enforced: false, nextCharge: { on: '2027-01-01', monthlyCents: 7500 }, plan: null, lastDay: null, readOnlyFrom: null });
      expect(await audits()).toEqual([{ school: FOUNDER, action: 'school.billing_start', source: 'ui', changes: [{ key: 'terms', label: 'Monthly price from (cents)', before: null, after: '2027-01 7500, 2027-07 not billed, 2027-09 15000' }] }]);
      const [[to, subject]] = mails();
      expect([to.split(',').sort(), subject]).toEqual([[OWNER, 'founderadmin@example.test'].sort(), "Set up payment for your school's plan"]);
      const { html } = mockSend.mock.calls[0][0];
      expect(html).toContain('$75 a month from January 2027. Not billed in July and August 2027. $150 a month from September 2027. Applicable taxes are added.');
      expect(html).toContain('A month that is already under way is charged in full as soon as the card is added. Months before that are not charged.');
      expect(html).not.toMatch(/trial|read-only|\$79/i);
      await sendDueNotices(FOUNDER);
      await sweep();
      expect(mails()).toHaveLength(1);
      expect(t.stripe.calls).toEqual([]);
      expect(await standing.standingOf(FOUNDER)).toMatchObject({ onTrial: false, billing: 'invited' });
      expect((await school('post', '', undefined)).status).toBe(404);
      expect((await t.as('founderAdmin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
    });

    it.each([
      ['a school marked as never billed', async () => t.setSchool(FOUNDER, { billing_exempt: true }), FOUNDER, 'SCHOOL_IS_EXEMPT'],
      ['one that made itself', async () => {}, SCHOOL, 'NOT_A_FOUNDER_SCHOOL'],
      ['one it was started for', async () => begin(), FOUNDER, 'ALREADY_STARTED'],
    ])("can't start it for %s", async (_name, arrange, code, refused) => {
      await arrange();
      const res = await owner('post', '/billing/start', { terms: TERMS }, code);
      expect(refusal(res)).toEqual([409, refused]);
      if (refused === 'SCHOOL_IS_EXEMPT') expect(res.body.message).toBe('This school is marked as never billed. Turn that off first.');
    });

    it("can't start in a month that is over, nor with terms that are none, nor say it pays nothing while it is started", async () => {
      expect(refusal(await begin([{ from: '2026-11', monthlyCents: 7500 }]))).toEqual([400, 'BAD_INPUT']);
      expect(refusal(await begin([{ from: '2027-01', monthlyCents: 5 }]))).toEqual([400, 'BAD_INPUT']);
      expect(refusal(await owner('post', '/billing/start', {}))).toEqual([400, 'BAD_INPUT']);
      expect(await t.pool().query('SELECT 1 FROM billing_price_schedule').then((r) => r.rowCount)).toBe(0);
      await begin();
      expect(refusal(await owner('post', '/billing-exempt', { exempt: true }))).toEqual([409, 'BILLING_STARTED']);
    });

    it('is the only one: not the school itself, nor another, and not while BILLING is off', async () => {
      await begin();
      const all = [['post', 'start', { terms: TERMS }], ['put', 'terms', { terms: TERMS }], ['post', 'stop', {}], ['post', 'enforced', { enforced: true }]];
      for (const [method, path, body] of all) {
        for (const who of ['founderAdmin', 'admin', 'teacher']) expect([403, 404]).toContain((await t.as(who, method, `/api/observe/schools/${FOUNDER}/billing/${path}`).send(body)).status);
      }
      t.env('BILLING', undefined);
      for (const [method, path, body] of all) expect((await owner(method, `/billing/${path}`, body)).status).toBe(404);
      expect((await row()).billing_enforced).toBe(false);
    });

    it('stops it before there is a card: as if it had never been', async () => {
      await begin();
      expect((await owner('post', '/billing/stop')).body.data.billing).toMatchObject({ state: 'exempt', ownerSet: false, terms: null });
      expect((await audits()).at(-1)).toMatchObject({ action: 'school.billing_stop', changes: [{ before: '2027-01 7500, 2027-07 not billed, 2027-09 15000', after: null }] });
      expect(refusal(await owner('post', '/billing/stop'))).toEqual([409, 'NOT_STARTED']);
      mockSend.mockClear();
      setClock('2026-12-21T15:00:00Z');
      await begin(); // and again: the school is asked again
      expect(mails()).toHaveLength(1);
    });
  });

  describe('the school', () => {
    it('sees its own terms and no list price, and can only do what is its to do', async () => {
      await begin();
      const body = await page();
      expect(body).toMatchObject({
        state: 'invited', ownerSet: true, terms: TERMS, nextCharge: { on: '2027-01-01', monthlyCents: 7500 }, dueAtSetupCents: 0, plans: [], recommendedPlan: null, overPlan: false, customMonthlyCents: null, plan: null, trialEndsAt: null, lastDay: null,
        can: { setUpPayment: true, choosePlan: false, changePlan: false, cancel: false, resume: false, updateCard: false, payNow: false, editDetails: false }, cancelEnds: null,
      });
      expect(JSON.stringify(body)).not.toMatch(/7900|17900|27500/);
      const { sub } = await addCard();
      quiet();
      for (const [path, data] of [['/change-plan/preview', { plan: 'small', interval: 'month' }], ['/change-plan', { plan: 'small', interval: 'month', prorationDate: 1, dueTodayCents: 0, nextChargeCents: 0 }], ['/cancel'], ['/resume'], ['/start-over']]) {
        const res = await school('post', path, data);
        expect([path, ...refusal(res), res.body.message]).toEqual([path, 409, 'SET_BY_SCHOOLMULE', 'Your plan was agreed with SchoolMule. To change or stop it, talk to us.']);
      }
      expect([t.stripe.calls, sub.status]).toEqual([[], 'active']);
    });
    const quiet = () => { t.stripe.calls.length = 0; };

    it('adds its card before the first month: nothing is charged, and all the agreed prices are at Stripe', async () => {
      await begin();
      mockSend.mockClear();
      t.env('BILLING_TAX', 'on');
      const { done, sub } = await addCard();
      const [{ params }] = t.stripe.called('POST', '/v1/checkout/sessions');
      expect(params).toEqual({
        mode: 'setup', ui_mode: 'embedded_page', customer: sub.customer, metadata: { school: FOUNDER, purpose: 'card', first: 'yes' }, setup_intent_data: { metadata: { school: FOUNDER } }, billing_address_collection: 'required', customer_update: { address: 'auto' },
        allowed_payment_method_types: { 0: 'card' }, wallet_options: { link: { display: 'never' } }, redirect_on_completion: 'if_required', return_url: 'https://schoolmule.test/billing?done=1',
      });
      expect(done.body).toMatchObject({ state: 'active', plan: 'custom', interval: 'month', paymentMethod: { last4: '4242' }, firstChargeOn: '2027-01-01T14:00:00.000Z', nextCharge: { on: '2027-01-01', monthlyCents: 7500 }, chargePending: false, dueAtSetupCents: null, openInvoice: null, can: { setUpPayment: false, updateCard: true, cancel: false } });
      expect([t.stripe.subscriptions.size, sub.metadata, sub.latest_invoice, sub.automatic_tax]).toEqual([1, { school: FOUNDER }, null, { enabled: true }]);
      expect(ahead(sub, YEAR)).toEqual(AGREED);
      expect(ahead(sub, ['2029-04'])).toEqual([15000]);
      expect((await audits()).map((a) => a.action)).toEqual(['school.billing_start', 'billing.plan_start']);
      expect(mails().sort()).toEqual([[expect.stringContaining('founderadmin@'), 'Payment is set up'], [OWNER, expect.stringMatching(/ set up payment$/)]].sort());
      expect(mockSend.mock.calls.map(([m]) => m.html).join()).toContain('The first charge is $75, plus applicable taxes, on January 1, 2027.');
      expect((await row()).subscription_first_paid_at).toBeNull();
    });

    // The whole agreement, as Stripe goes through it.
    it('is charged what was agreed, month by month, and is in good standing in each, billed or not', async () => {
      await begin();
      const { sub } = await addCard();
      const seen = [];
      for (const month of [...YEAR, '2028-01']) {
        setClock(`${month}-01T15:30:00Z`);
        t.stripe.nextMonth(sub);
        await about(sub, 'invoice.paid');
        const { state, nextCharge, chargePending } = await page();
        seen.push([month, sub.latest_invoice.total, state, nextCharge.on, chargePending, await standing.isReadOnly(FOUNDER)]);
        await sweep(); // the daily look finds nothing to put right
      }
      expect(seen.map((s) => s[1])).toEqual([...AGREED, 15000]);
      expect(seen.every((s) => s[2] === 'active' && !s[4] && !s[5])).toBe(true);
      expect(seen.filter(([m]) => ['2027-06', '2027-07', '2027-08', '2027-09'].includes(m)).map((s) => s[3])).toEqual(['2027-09-01', '2027-09-01', '2027-09-01', '2027-10-01']);
      expect(t.stripe.calls.filter((c) => c.method === 'POST' && c.path.startsWith('/v1/subscription_schedules'))).toHaveLength(1);
      expect((await school('get', '/invoices')).body.invoices.map((i) => i.amountCents)).toEqual([15000, 15000, 15000, 15000, 15000, 7500, 7500, 7500, 7500, 7500, 7500]);
      expect(mails().map(([, s]) => s).filter((s) => /fail|read-only|ended|cancel/i.test(s))).toEqual([]);
    });

    it('adds it in the middle of a billed month: that month at once and whole, the ones before never, and the owner hears which', async () => {
      await begin();
      setClock('2027-03-20T15:00:00Z');
      expect(await page()).toMatchObject({ state: 'invited', dueAtSetupCents: 7500, nextCharge: { on: '2027-04-01' } });
      mockSend.mockClear();
      const { sub, done } = await addCard();
      expect(sub.latest_invoice).toMatchObject({ status: 'draft', total: 7500, lines: { data: [{ period: { start: anchorOf('2027-03'), end: anchorOf('2027-04') } }] } });
      expect(done.body).toMatchObject({ state: 'active', chargePending: true, firstChargeOn: null, nextCharge: { on: '2027-04-01' } }); // the first one is under way
      expect(mails()).toEqual([[OWNER, expect.stringMatching(/ set up payment$/)]]);
      expect(mockSend.mock.calls[0][0].html).toContain('January 2027, February 2027: there was no card yet');
      t.stripe.take(sub);
      await about(sub, 'invoice.paid');
      expect(mails().slice(1).map(([, s]) => s).sort()).toEqual([expect.stringMatching(/ paid$/), 'Your first payment went through']);
      expect(ahead(sub, YEAR.slice(3))).toEqual(AGREED.slice(3));
    });

    it('adds it in a month that is not billed: nothing until billing goes on', async () => {
      await begin();
      setClock('2027-07-15T15:00:00Z');
      expect(await page()).toMatchObject({ state: 'invited', dueAtSetupCents: 0, nextCharge: { on: '2027-09-01', monthlyCents: 15000 } });
      const { sub } = await addCard();
      expect([sub.latest_invoice, ahead(sub, ['2027-08', '2027-09'])]).toEqual([null, [0, 15000]]);
    });

    it('gets one plan, however often the form is said to be done, by whom, and in which order', async () => {
      await begin();
      const { body: { clientSecret } } = await school('post', '/checkout');
      expect((await school('post', '/checkout')).body.clientSecret).toBe(clientSecret); // the same form
      const form = t.stripe.saveCard(clientSecret);
      const event = () => eventOf('checkout.session.completed', form);
      t.stripe.intercept(() => new Promise((resolve) => { setTimeout(resolve, 60); }));
      const all = await Promise.all([t.deliver(event()), school('post', '/payment-method/confirm'), t.deliver(event())]);
      await settled();
      t.stripe.intercept(null);
      expect(all[0].status).toBe(200);
      expect(all[2].status).toBe(200);
      // Stripe's event is often there first: the page waits for it, and isn't told that somebody else is at it.
      expect([all[1].status, all[1].body.state]).toEqual([200, 'active']);
      expect((await school('post', '/payment-method/confirm')).status).toBe(200);
      await t.deliver(event());
      await checkSchool(FOUNDER, clientFromEnv());
      expect([t.stripe.subscriptions.size, t.stripe.schedules.size]).toEqual([1, 1]);
      expect((await audits()).filter((a) => a.action === 'billing.plan_start')).toHaveLength(1);
      expect(refusal(await school('post', '/checkout'))).toEqual([409, 'ALREADY_SUBSCRIBED']);
    });

    it('gets it though the page was closed at once, or everything but the card was lost', async () => {
      await begin();
      const { body: { clientSecret } } = await school('post', '/checkout');
      t.stripe.saveCard(clientSecret);
      await sweep(); // no event ever came
      expect((await page()).state).toBe('active');
      expect((await audits()).at(-1)).toMatchObject({ action: 'billing.plan_start', source: 'system' });
    });

    it('waits for an address the tax needs, and starts once there is one', async () => {
      await begin();
      const { body: { clientSecret } } = await school('post', '/checkout');
      t.stripe.saveCard(clientSecret);
      t.env('BILLING_TAX', 'on');
      expect(refusal(await school('post', '/payment-method/confirm'))).toEqual([409, 'ADDRESS_NEEDED']);
      expect((await page()).can).toMatchObject({ editDetails: true, setUpPayment: true });
      const res = await school('put', '/details', { name: 'Test Office', email: 'office@example.test', address: { line1: '5 Sample Road', city: 'Ottawa', province: 'ON', postalCode: 'K1A 0B1', country: 'CA' } });
      expect([res.status, res.body.state]).toEqual([200, 'active']);
      expect((await audits()).map((a) => a.action).slice(1)).toEqual(['billing.details', 'billing.plan_start']);
    });

    it('is told that nobody knows when the answer to starting it was lost, and gets no second one', async () => {
      await begin();
      const { body: { clientSecret } } = await school('post', '/checkout');
      t.stripe.saveCard(clientSecret);
      t.stripe.intercept((method, path) => (method === 'POST' && path === '/v1/subscription_schedules' ? () => { throw new Error('socket hang up'); } : undefined));
      expect(refusal(await school('post', '/payment-method/confirm'))).toEqual([502, 'OUTCOME_UNKNOWN']);
      t.stripe.intercept(null);
      expect((await school('post', '/payment-method/confirm')).body.state).toBe('active');
      expect(t.stripe.subscriptions.size).toBe(1);
    });

    it('has nothing started for it from another school\'s card, an old one, or with a key of another account', async () => {
      await begin();
      const { body: { clientSecret } } = await school('post', '/checkout');
      const form = t.stripe.saveCard(clientSecret);
      form.metadata.school = SCHOOL;
      expect(refusal(await school('post', '/payment-method/confirm'))).toEqual([409, 'NO_NEW_CARD']);
      form.metadata.school = FOUNDER;
      form.setup_intent.created = Math.floor(Date.now() / 1000) - 3600; // before billing was started
      expect(refusal(await school('post', '/payment-method/confirm'))).toEqual([409, 'NO_NEW_CARD']);
      const before = await row();
      t.stripe.wrongAccount();
      expect(refusal(await school('post', '/payment-method/confirm'))).toEqual([503, 'BILLING_NOT_READY']);
      expect(refusal(await owner('post', '/billing/stop'))).toEqual([503, 'WRONG_ACCOUNT']);
      await sweep();
      expect(await row()).toEqual(before);
      expect(t.stripe.subscriptions.size).toBe(0);
    });
  });

  describe('a payment that fails', () => {
    it('is said to its full administrators and the owner, blocks nothing, and is put right with a new card', async () => {
      const sub = await paying();
      setClock('2027-03-01T15:30:00Z');
      t.stripe.nextMonth(sub); // February
      t.stripe.nextMonth(sub, { paid: false });
      await about(sub, 'invoice.payment_failed');
      expect(await page()).toMatchObject({ state: 'payment_failed', openInvoice: { amountCents: 7500 }, lastDay: null, readOnlyFrom: null, can: { payNow: true, updateCard: true, setUpPayment: false } });
      expect(mails().map(([to, s]) => [to === OWNER, s]).sort()).toEqual([[false, "We couldn't take your payment"], [true, expect.stringMatching(/'s payment failed$/)]]);
      expect(mockSend.mock.calls.map(([m]) => m.html).join()).not.toMatch(/read-only/);
      // Not a word to anybody else, and everything works on, however long.
      const extras = async (who) => (await sessionExtras({ user_id: PEOPLE[who].userId, school: FOUNDER })).schoolBilling;
      await t.setSchool(FOUNDER, { past_due_since: new Date(Date.now() - 200 * DAY) });
      expect(await extras('founderAdmin')).toMatchObject({ state: 'payment_failed', ownerSet: true, lastDay: null });
      await t.pool().query(`INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school) VALUES ('550e8400-e29b-41d4-a716-446655441070', 'fteacher@example.test', 'Test', '!', 'Test', 'Teacher', $1, 'TEACHER', true, true)`, [FOUNDER]);
      expect((await sessionExtras({ user_id: '550e8400-e29b-41d4-a716-446655441070', school: FOUNDER })).schoolBilling).toBeNull();
      expect((await t.as('founderAdmin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
      expect([await standing.isReadOnly(FOUNDER), await standing.closedToPublic(FOUNDER), await heldSchools(t.pool())]).toEqual([false, null, []]);

      const { body: { clientSecret } } = await school('post', '/payment-method/session');
      t.stripe.saveCard(clientSecret, { brand: 'mastercard', last4: '4444' });
      expect((await school('post', '/payment-method/confirm')).body).toMatchObject({ state: 'payment_failed', paymentMethod: { last4: '4444' } });
      expect((await school('post', '/pay-now')).body).toMatchObject({ state: 'active', openInvoice: null });
      t.stripe.nextMonth(sub);
      expect(ahead(sub, YEAR.slice(4))).toEqual(AGREED.slice(4));
    });

    it('until Stripe gives up: the school adds a card, is charged for no month twice, and pays what it owes', async () => {
      const sub = await paying();
      setClock('2027-03-01T15:30:00Z');
      t.stripe.nextMonth(sub);
      t.stripe.nextMonth(sub, { paid: false });
      await about(sub, 'invoice.payment_failed');
      setClock('2027-03-22T15:00:00Z');
      t.stripe.giveUp(sub);
      await about(sub, 'customer.subscription.deleted');
      expect(await page()).toMatchObject({ state: 'payment_failed', plan: null, openInvoice: { amountCents: 7500 }, dueAtSetupCents: 0, can: { setUpPayment: true, payNow: false, updateCard: false } });
      expect(mails().map(([, s]) => s)).toEqual(expect.arrayContaining([expect.stringMatching(/plan ended in Stripe$/)]));
      await sweep(); // its old card starts nothing by itself
      expect(t.stripe.subscriptions.size).toBe(1);

      const { sub: next, done } = await addCard({ last4: '1111' });
      expect(next.id).not.toBe(sub.id);
      expect([next.latest_invoice, ahead(next, YEAR.slice(3))]).toEqual([null, AGREED.slice(3)]); // March has its invoice
      expect(done.body).toMatchObject({ state: 'active', openInvoice: { amountCents: 7500 }, can: { payNow: true } });
      expect((await school('post', '/pay-now')).body).toMatchObject({ openInvoice: null });
      expect(sub.latest_invoice.status).toBe('paid');
    });
  });

  describe('the owner changes what is to come', () => {
    const edit = (terms) => owner('put', '/billing/terms', { terms });

    it('while the school pays: the months ahead at Stripe, and none that was billed', async () => {
      const sub = await paying();
      const next = [TERMS[0], { from: '2027-03', monthlyCents: 9900 }, { from: '2027-08', monthlyCents: null }, { from: '2027-10', monthlyCents: 20000 }];
      const res = await edit(next);
      expect([res.status, res.body.data.billing.terms]).toEqual([200, next]);
      expect(ahead(sub, YEAR)).toEqual([7500, 7500, 9900, 9900, 9900, 9900, 9900, 0, 0, 20000, 20000, 20000]);
      expect((await audits()).at(-1)).toMatchObject({ action: 'school.billing_terms', changes: [{ before: '2027-01 7500, 2027-07 not billed, 2027-09 15000', after: '2027-01 7500, 2027-03 9900, 2027-08 not billed, 2027-10 20000' }] });
      expect([t.stripe.subscriptions.size, sub.items.data[0].price.unit_amount]).toEqual([1, 7500]);
      const calls = t.stripe.calls.length;
      expect((await edit(next)).status).toBe(200); // the same again asks nothing
      expect(t.stripe.calls.length).toBe(calls);
    });

    it.each([
      ['another price for the month that is billed', [{ from: '2027-01', monthlyCents: 7000 }, TERMS[1], TERMS[2]]], ['this month free', [{ from: '2027-02', monthlyCents: 7500 }]], ['a start before it', [{ from: '2026-12', monthlyCents: 7500 }, TERMS[1]]],
    ])('is refused %s', async (_name, terms) => {
      const sub = await paying();
      const res = await edit(terms);
      expect([...refusal(res), res.body.message]).toEqual([409, 'MONTH_ALREADY_BILLED', expect.stringMatching(/^(January 2027|December 2026) has been billed already/)]);
      expect([ahead(sub, YEAR), (await page()).terms]).toEqual([AGREED, TERMS]);
    });

    it('before there is a card anything goes, from this month on', async () => {
      await begin();
      expect((await edit([{ from: '2027-02', monthlyCents: 5000 }])).status).toBe(200);
      expect((await page()).terms).toEqual([{ from: '2027-02', monthlyCents: 5000 }]);
      expect(refusal(await edit([{ from: '2026-10', monthlyCents: 5000 }]))).toEqual([400, 'BAD_INPUT']);
      expect(refusal(await owner('put', '/billing/terms', { terms: TERMS }, SCHOOL))).toEqual([409, 'NOT_STARTED']);
      expect(t.stripe.calls).toEqual([]);
    });

    it("when Stripe doesn't answer: nothing is written, and what it may have changed is put back by the daily look", async () => {
      const sub = await paying();
      t.stripe.intercept((method, path) => (method === 'POST' && path.startsWith('/v1/subscription_schedules/') ? () => { throw new Error('socket hang up'); } : undefined));
      const res = await edit([TERMS[0], { from: '2027-04', monthlyCents: 9900 }]);
      expect(refusal(res)).toEqual([502, 'OUTCOME_UNKNOWN']);
      expect([(await page()).terms, ahead(sub, ['2027-04'])]).toEqual([TERMS, [9900]]);
      t.stripe.intercept(null);
      await sweep();
      expect(ahead(sub, YEAR)).toEqual(AGREED);
    });

    it('also after the last change has come, when Stripe has let go of the schedule', async () => {
      await begin([{ from: '2027-01', monthlyCents: 7500 }]);
      setClock('2027-01-10T15:00:00Z');
      const { sub } = await addCard();
      t.stripe.take(sub);
      await about(sub, 'invoice.paid');
      t.stripe.nextMonth(sub);
      expect(sub.schedule).toBeNull();
      setClock('2027-02-05T15:00:00Z');
      expect((await edit([{ from: '2027-01', monthlyCents: 7500 }, { from: '2027-04', monthlyCents: null }, { from: '2027-05', monthlyCents: 8000 }])).status).toBe(200);
      expect(ahead(sub, YEAR.slice(1, 7))).toEqual([7500, 7500, 0, 8000, 8000, 8000]);
    });

    it('with more changes than Stripe holds: the next ones follow as time goes by, before their month', async () => {
      const many = Array.from({ length: 24 }, (_, i) => ({ from: addMonths('2027-01', i), monthlyCents: 1000 + i * 100 }));
      await begin(many);
      const { sub } = await addCard();
      const charged = [];
      for (let i = 0; i < 24; i += 1) {
        const month = addMonths('2027-01', i);
        setClock(`${month}-01T15:30:00Z`);
        t.stripe.nextMonth(sub);
        await about(sub, 'invoice.paid');
        charged.push(sub.latest_invoice.total);
        if (i % 3 === 0) await sweep(); // two daily looks in three months would do as well
      }
      expect(charged).toEqual(many.map((m) => m.monthlyCents));
    });
  });

  describe('the owner stops it', () => {
    it("ends the plan at once, asks nothing more of the school, and starting it again doesn't charge a paid month twice", async () => {
      const sub = await paying();
      const res = await owner('post', '/billing/stop');
      await settled();
      expect([res.status, res.body.data.billing.state, sub.status]).toEqual([200, 'exempt', 'canceled']);
      expect([t.stripe.schedules.get(sub.schedule).status, mails()]).toEqual(['canceled', []]);
      await about(sub, 'customer.subscription.deleted');
      expect([await page(), mails()]).toEqual([expect.objectContaining({ state: 'exempt', ownerSet: false, plan: null }), []]);

      setClock('2027-01-20T15:00:00Z');
      await begin([{ from: '2027-01', monthlyCents: 7500 }]);
      expect(await page()).toMatchObject({ state: 'invited', dueAtSetupCents: 0 });
      const { sub: next } = await addCard();
      expect([next.latest_invoice, ahead(next, ['2027-02'])]).toEqual([null, [7500]]);
    });

    it('and starts it again after a payment that never went through: the school is asked for a card, as at first', async () => {
      const sub = await paying();
      t.stripe.nextMonth(sub, { paid: false });
      await about(sub, 'invoice.payment_failed');
      t.stripe.giveUp(sub);
      await about(sub, 'customer.subscription.deleted');
      await owner('post', '/billing/stop');
      setClock('2027-05-10T15:00:00Z');
      mockSend.mockClear();
      await begin([{ from: '2027-05', monthlyCents: 8000 }]);
      expect([(await page()).state, mails().map(([, s]) => s)]).toEqual(['invited', ["Set up payment for your school's plan"]]);
      // The owner hears that nothing came of it, once, when a week has gone by.
      for (const day of ['2027-05-16', '2027-05-18', '2027-05-25']) { setClock(`${day}T15:00:00Z`); await sendDueNotices(FOUNDER); }
      expect(mails().slice(1)).toEqual([[OWNER, expect.stringMatching(/ hasn't set up payment$/)]]);
    });

    it("and a form that was open then is closed, not shown again: Stripe dates a card by when its form was opened", async () => {
      await begin();
      const first = (await school('post', '/checkout')).body.clientSecret;
      await owner('post', '/billing/stop');
      setClock('2026-12-22T15:00:00Z');
      await begin();
      const second = (await school('post', '/checkout')).body.clientSecret;
      expect(second).not.toBe(first);
      expect([...t.stripe.sessions.values()].map((s) => s.status)).toEqual(['expired', 'open']);
      t.stripe.saveCard(second);
      expect((await school('post', '/payment-method/confirm')).body.state).toBe('active');
    });

    it('and hears nothing of a plan that ended: he ended it, whichever of the two is written down first', async () => {
      const sub = await paying();
      // Stripe's event is there before our own row is written.
      t.stripe.intercept((method) => (method === 'DELETE' ? async () => { t.stripe.intercept(null); await about(sub, 'customer.subscription.deleted'); } : undefined));
      expect((await owner('post', '/billing/stop')).status).toBe(200);
      await settled();
      expect(mails()).toEqual([]);
    });

    it('and the row is put right by the daily look when neither the answer nor the event was written down', async () => {
      const sub = await paying();
      await owner('post', '/billing/stop');
      await t.setSchool(FOUNDER, { subscription_status: 'active', subscription_ended_at: null, cancel_at_period_end: false }); // as it was
      expect(sub.status).toBe('canceled');
      await sweep();
      expect((await row()).subscription_status).toBe('canceled');
      expect(mails()).toEqual([]);
    });

    it("not when Stripe doesn't answer: the school would go on being charged", async () => {
      const sub = await paying();
      t.stripe.intercept((method) => { if (method === 'DELETE') throw new Error('socket hang up'); });
      expect(refusal(await owner('post', '/billing/stop'))).toEqual([502, 'OUTCOME_UNKNOWN']);
      expect([(await page()).ownerSet, sub.status]).toEqual([true, 'active']);
      t.stripe.intercept(null);
      expect((await owner('post', '/billing/stop')).status).toBe(200);
    });
  });

  describe('held to paying, when the owner says so', () => {
    const hold = (enforced) => owner('post', '/billing/enforced', { enforced });

    it('without a card: seven days, said beforehand, and then read-only for everybody until it has one', async () => {
      await begin();
      setClock('2027-02-10T15:00:00Z');
      mockSend.mockClear();
      expect((await hold(true)).body.data.billing).toMatchObject({ enforced: true, state: 'invited', lastDay: '2027-02-17' });
      await settled();
      expect(mails().map(([, s]) => s)).toEqual(expect.arrayContaining(['Set up payment by February 17, 2027', expect.stringMatching(/hasn't set up payment$/)]));
      expect(await standing.isReadOnly(FOUNDER)).toBe(false);
      setClock('2027-02-18T05:30:00Z');
      expect(await standing.isReadOnly(FOUNDER)).toBe(true);
      expect((await t.as('founderAdmin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).body.code).toBe('SCHOOL_READ_ONLY');
      expect(await heldSchools(t.pool())).toEqual([FOUNDER]);
      await sendDueNotices(FOUNDER);
      expect(mails().map(([, s]) => s)).toEqual(expect.arrayContaining([expect.stringMatching(/is now read-only$/)]));
      const { done } = await addCard(); // the way out stays open
      expect(done.body.state).toBe('active');
      expect(await standing.isReadOnly(FOUNDER)).toBe(false);
    });

    it('a failed payment: the ordinary days, and none of it any more once it is turned off', async () => {
      const sub = await paying();
      t.stripe.nextMonth(sub, { paid: false });
      await about(sub, 'invoice.payment_failed');
      await t.setSchool(FOUNDER, { past_due_since: new Date('2027-02-01T15:30:00Z') });
      setClock('2027-03-20T15:00:00Z');
      await hold(true);
      expect(await page()).toMatchObject({ state: 'past_due', lastDay: '2027-03-27', enforced: true });
      setClock('2027-03-29T15:00:00Z');
      expect(await standing.isReadOnly(FOUNDER)).toBe(true);
      expect((await hold(false)).body.data.billing).toMatchObject({ state: 'payment_failed', enforced: false, readOnlyFrom: null });
      expect(await standing.isReadOnly(FOUNDER)).toBe(false);
      expect((await audits()).filter((a) => a.action === 'school.billing_enforced').map((a) => a.changes[0].after)).toEqual([true, false]);
      expect(refusal(await hold('yes'))).toEqual([400, 'BAD_INPUT']);
      expect(refusal(await owner('post', '/billing/enforced', { enforced: true }, SCHOOL))).toEqual([409, 'NOT_STARTED']);
    });
  });

  // 3: what it comes to, in Stripe's own figures.
  describe('with the tax', () => {
    beforeEach(() => t.env('BILLING_TAX', 'on'));
    const NONE = { totalCents: null, taxCents: null, taxLabel: null };
    const observed = async (code = FOUNDER) => (await t.as('owner', 'get', '/api/observe/schools')).body.data.find((x) => x.code === code).billing;

    it('is said as soon as Stripe can work it out: once there is an address', async () => {
      await begin();
      expect(await page()).toMatchObject({ nextCharge: { on: '2027-01-01', monthlyCents: 7500, ...NONE }, taxLabel: null, dueAtSetup: { amountCents: 0, ...NONE } });
      expect(t.stripe.calls).toEqual([]);
      await addCard();
      expect(await page()).toMatchObject({ nextCharge: { on: '2027-01-01', monthlyCents: 7500, totalCents: 8475, taxCents: 975, taxLabel: 'HST' }, taxLabel: 'HST', dueAtSetup: null });
      expect(await observed()).toMatchObject({ taxLabel: 'HST', nextCharge: { monthlyCents: 7500, totalCents: 8475, taxCents: 975, taxLabel: 'HST' } });
      expect(await observed(SCHOOL)).toMatchObject({ nextCharge: null, taxLabel: null });
    });

    it('also of what a card is charged as soon as it is added', async () => {
      const sub = await paying('2027-02-10T15:00:00Z');
      t.stripe.giveUp(sub);
      await about(sub, 'customer.subscription.deleted');
      setClock('2027-03-10T15:00:00Z');
      t.stripe.customers.get(sub.customer).address = { line1: '5 Sample Road', city: 'Ottawa', state: 'ON', postal_code: 'K1A 0B1', country: 'CA' };
      expect(await page()).toMatchObject({ dueAtSetupCents: 7500, dueAtSetup: { amountCents: 7500, totalCents: 8475, taxCents: 975, taxLabel: 'HST' } });
    });

    it("is null when Stripe can't say, and never an error", async () => {
      await begin();
      await addCard();
      require('../../../services/billing/shown').forget();
      t.stripe.intercept((_method, path) => { if (path === '/v1/invoices/create_preview') throw t.stripe.refusal(500, {}); });
      expect(await page()).toMatchObject({ stripeAnswered: true, paymentMethod: { last4: '4242' }, nextCharge: { monthlyCents: 7500, ...NONE }, taxLabel: null });
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect((await observed()).nextCharge).toEqual({ on: '2027-01-01', monthlyCents: 7500, ...NONE });
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      expect((await page()).nextCharge).toMatchObject(NONE);
    });

    it('its name is there for a school that chose its plan, too', async () => {
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await about(sub, 'customer.subscription.created');
      expect((await school('get', '', undefined, 'admin')).body).toMatchObject({ ownerSet: false, taxLabel: 'HST', nextCharge: null, dueAtSetup: null });
    });
  });

  // 1: a phase is entered with the card the schedule has.
  describe('a card that was changed', () => {
    const change = async (card) => { const { body } = await school('post', '/payment-method/session'); t.stripe.saveCard(body.clientSecret, card); return school('post', '/payment-method/confirm'); };

    it('is the one that is charged after the price changes, too', async () => {
      await begin();
      const { sub } = await addCard({ last4: '1111' });
      setClock('2026-12-28T15:00:00Z');
      expect((await change({ last4: '2222' })).body.paymentMethod.last4).toBe('2222');
      const schedule = t.stripe.schedules.get(sub.schedule);
      expect(t.stripe.cards.get(schedule.default_settings.default_payment_method).card.last4).toBe('2222');
      t.stripe.nextMonth(sub); // January: from $0 to $75
      expect([sub.latest_invoice.total, sub.latest_invoice.card]).toEqual([7500, '2222']);
    });

    it('also where somebody gave one of the phases a card of its own in Stripe', async () => {
      await begin();
      const { sub } = await addCard({ last4: '1111' });
      const schedule = t.stripe.schedules.get(sub.schedule);
      schedule.phases[1].default_payment_method = sub.default_payment_method;
      await change({ last4: '2222' });
      t.stripe.nextMonth(sub);
      expect(sub.latest_invoice.card).toBe('2222');
      expect(ahead(sub, YEAR)).toEqual(AGREED);
    });

    it('is not "changed already" when Stripe stopped answering before the schedule had it', async () => {
      await begin();
      const { sub } = await addCard({ last4: '1111' });
      t.stripe.intercept((method, path) => { if (method === 'POST' && path.startsWith('/v1/subscription_schedules/')) throw new Error('socket hang up'); });
      expect(refusal(await change({ last4: '2222' }))).toEqual([502, 'OUTCOME_UNKNOWN']);
      t.stripe.intercept(null);
      expect((await school('post', '/payment-method/confirm')).body.paymentMethod.last4).toBe('2222');
      t.stripe.nextMonth(sub);
      expect(sub.latest_invoice.card).toBe('2222');
    });
  });

  describe('what somebody did by hand', () => {
    const news = () => mails().filter(([to]) => to === OWNER).map(([, s]) => s);
    const daily = async (times = 1) => { for (let i = 0; i < times; i += 1) { await sweep(); await settled(); } };

    it('the price list is gone from the table: the page answers, nothing is charged otherwise, and the owner hears it once', async () => {
      await begin();
      mockSend.mockClear();
      await t.pool().query('DELETE FROM billing_price_schedule');
      const res = await school('get');
      expect([res.status, res.body]).toEqual([200, expect.objectContaining({ state: 'invited', ownerSet: true, terms: [], nextCharge: null, dueAtSetupCents: null, dueAtSetup: null, can: expect.objectContaining({ setUpPayment: false }) })]);
      expect(refusal(await school('post', '/checkout'))).toEqual([503, 'BILLING_NOT_READY']);
      await daily(3);
      expect(news()).toEqual([expect.stringMatching(/ has no agreed price$/)]);
      expect(mails()).toHaveLength(1);
      // And with a plan: Stripe goes on with what it has, and the owner can write it down again.
      await owner('put', '/billing/terms', { terms: TERMS });
      const { sub } = await addCard();
      await t.pool().query('DELETE FROM billing_price_schedule');
      await daily();
      expect([ahead(sub, YEAR), (await school('get')).status]).toEqual([AGREED, 200]);
      expect((await owner('put', '/billing/terms', { terms: TERMS })).status).toBe(200);
    });

    it('a subscription made in Stripe that is not billed on the 1st: put aside, and said once', async () => {
      await begin();
      const customer = t.stripe.addCustomer(FOUNDER);
      await t.setSchool(FOUNDER, { stripe_customer_id: customer });
      const sub = t.stripe.addSubscription(customer, { school: FOUNDER, plan: 'small' });
      mockSend.mockClear();
      expect((await t.deliver(eventOf('customer.subscription.created', sub))).status).toBe(200);
      const form = t.stripe.sessions.set('cs_h', { id: 'cs_h', mode: 'setup', status: 'complete', customer, metadata: { school: FOUNDER, purpose: 'card' }, setup_intent: { status: 'succeeded', customer, payment_method: t.stripe.addCard(customer), created: Math.floor(Date.now() / 1000) } }).get('cs_h');
      expect((await t.deliver(eventOf('checkout.session.completed', form))).status).toBe(200);
      await daily(3);
      expect(news().filter((s) => /by hand/.test(s))).toEqual(["A school's subscription was made by hand"]);
      expect([sub.items.data[0].price.unit_amount, t.stripe.schedules.size]).toEqual([7900, 0]);
      expect(refusal(await owner('put', '/billing/terms', { terms: [...TERMS, { from: '2028-01', monthlyCents: 100 }] }))).toEqual([409, 'PLAN_BY_HAND']);
    });

    it.each([
      ['a quantity', (sub) => { sub.items.data[0].quantity = 3; }], ['a second line', (sub) => { sub.items.data.push({ ...sub.items.data[0], id: 'si_more', quantity: 1 }); }],
      ['a quantity in a month to come', (sub) => { t.stripe.schedules.get(sub.schedule).phases[1].items[0].quantity = 2; }],
    ])('%s on an agreed plan is put back, and said', async (_name, change) => {
      await begin();
      const { sub } = await addCard();
      mockSend.mockClear();
      change(sub);
      await daily(2);
      expect([sub.items.data.length, sub.items.data[0].quantity, t.stripe.schedules.get(sub.schedule).phases.map((p) => p.items[0].quantity), ahead(sub, YEAR)]).toEqual([1, 1, [1, 1, 1, 1], AGREED]);
      expect(news()).toEqual(['An agreed plan was changed by hand in Stripe']);
    });

    it('a discount is left, and said once: the owner may have meant it', async () => {
      await begin();
      const { sub } = await addCard();
      mockSend.mockClear();
      sub.discounts = ['di_1'];
      await daily(3);
      expect([sub.discounts, news()]).toEqual([['di_1'], ['An agreed plan has a discount in Stripe']]);
    });

    it('its customer is deleted in Stripe: no other is made by itself, and the owner hears it once', async () => {
      const sub = await paying();
      t.stripe.deleteCustomer(sub.customer);
      await about(sub, 'customer.subscription.deleted');
      mockSend.mockClear();
      expect(refusal(await school('post', '/checkout'))).toEqual([503, 'BILLING_NOT_READY']);
      expect(t.stripe.customers.size).toBe(1);
      await daily(2);
      expect(news()).toEqual(["A school's customer was deleted in Stripe"]);
      expect((await owner('post', '/forget-stripe-customer')).status).toBe(200);
      expect((await school('post', '/checkout')).status).toBe(200);
    });
  });

  describe('starting', () => {
    const start = () => owner('post', '/billing/start', { terms: TERMS });

    it.each([['BILLING_STRIPE_SECRET_KEY'], ['BILLING_STRIPE_PUBLISHABLE_KEY'], ['BILLING_ALLOW_TEST_KEY']])('is refused, and nobody is written to, on a server without %s: the school could not add a card', async (name) => {
      t.env(name, undefined);
      expect(refusal(await start())).toEqual([503, 'BILLING_NOT_READY']);
      expect([mails(), (await row()).billing_started_at]).toEqual([[], null]);
    });

    it("is refused with a customer in Stripe that isn't this school's, until that is forgotten", async () => {
      const stray = t.stripe.addCustomer('SOMEBODYELSE');
      await t.setSchool(FOUNDER, { stripe_customer_id: stray });
      t.stripe.addSubscription(stray, { school: 'SOMEBODYELSE' }); // whose plan is none of this school's
      const res = await start();
      expect([...refusal(res), res.body.message]).toEqual([409, 'CUSTOMER_NOT_THIS_SCHOOL', expect.stringContaining('Forget Stripe customer')]);
      t.stripe.customers.get(stray).metadata = {};
      expect(refusal(await start())).toEqual([409, 'CUSTOMER_NOT_THIS_SCHOOL']);
      expect((await owner('post', '/forget-stripe-customer')).status).toBe(200);
      expect((await start()).status).toBe(200);
    });

    it('is refused with a customer that was deleted, or that this key does not know', async () => {
      const gone = t.stripe.addCustomer(FOUNDER);
      await t.setSchool(FOUNDER, { stripe_customer_id: gone });
      t.stripe.deleteCustomer(gone);
      expect(refusal(await start())).toEqual([409, 'CUSTOMER_DELETED']);
      t.stripe.wrongAccount();
      expect(refusal(await start())).toEqual([503, 'WRONG_ACCOUNT']);
      expect(mails()).toEqual([]);
    });
  });

  // 14: the hour of the 1st comes while Stripe is being asked.
  describe('a card saved in the last seconds before a month is billed', () => {
    const form = async () => { await begin(); setClock('2027-02-01T13:59:58Z'); const { body } = await school('post', '/checkout'); t.stripe.saveCard(body.clientSecret); };

    it.each([
      ['while Stripe is asked what there is', (method, path) => method === 'GET' && path === '/v1/invoices'], ['on the way to Stripe with the plan', (method, path) => method === 'POST' && path === '/v1/subscription_schedules'],
    ])('%s: the month is charged, once', async (_name, when) => {
      await form();
      let passed = false;
      t.stripe.intercept((method, path) => { if (!passed && when(method, path)) { passed = true; setClock('2027-02-01T14:00:01Z'); } });
      expect((await school('post', '/payment-method/confirm')).body.state).toBe('active');
      const sub = theSub();
      expect([t.stripe.subscriptions.size, sub.latest_invoice.total, sub.items.data[0].current_period_start]).toEqual([1, 7500, anchorOf('2027-02')]);
    });
  });

  // 8
  it('the owner hears only of months that were really never charged, and of a first payment once', async () => {
    const sub = await paying('2027-02-10T15:00:00Z'); // January had no card
    t.stripe.nextMonth(sub);
    t.stripe.nextMonth(sub, { paid: false });
    await about(sub, 'invoice.payment_failed');
    t.stripe.giveUp(sub);
    await about(sub, 'customer.subscription.deleted');
    setClock('2027-05-10T15:00:00Z');
    mockSend.mockClear();
    await t.pool().query('DELETE FROM owner_notices'); // one of a kind a day, by the database's clock
    const { sub: next } = await addCard();
    t.stripe.take(next);
    await about(next, 'invoice.paid');
    const all = mockSend.mock.calls.map(([m]) => m);
    expect(all.find((m) => / set up payment$/.test(m.subject)).html).toContain('January 2027: there was no card yet');
    expect(all.map((m) => m.subject).filter((s) => /first payment|paid$/.test(s))).toEqual([]);
  });
});
