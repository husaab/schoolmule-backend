// What a school does with the plan it has, all of it on our own page: the card,
// paying what is due, another plan, cancelling and keeping it, the invoices and
// who they are addressed to. Stripe is a stand-in that takes the place of fetch
// and answers as its sandbox did.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));

const standing = require('../../../services/schools/standing');
const { billingSetup, eventOf, endTrial, charge, FOUNDER, SCHOOL, OTHER, OWNER, inDays } = require('../../helpers/billingSetup');

const URL = '/api/billing';

describe('Integration: managing a plan', () => {
  const t = billingSetup();
  beforeEach(() => mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null }));

  const call = (who, method, path, body) => t.as(who, method, `${URL}${path}`).send(body);
  const post = (path, body, who = 'admin') => call(who, 'post', path, body);
  const get = async (who = 'admin') => (await t.as(who, 'get', URL)).body;
  const refusal = (res) => [res.status, res.body.status, res.body.code];
  const about = (sub, type) => t.deliver(eventOf(type, type.startsWith('invoice') ? { id: 'in_1', subscription: sub.id } : sub));
  const audits = async () => (await t.pool().query("SELECT school::text AS school, action, changes FROM audit_log WHERE action LIKE 'billing.%' ORDER BY ts")).rows;
  /** Calls that change something at Stripe. */
  const changes = () => t.stripe.calls.filter((c) => c.method !== 'GET' && c.path !== '/v1/invoices/create_preview').map((c) => `${c.method} ${c.path}`);
  const quiet = () => { t.stripe.calls.length = 0; };

  /** A school in its free trial with a plan chosen, not charged yet. */
  const chosen = async (choice = { plan: 'small', interval: 'month' }, who = 'admin') => {
    const sub = await t.subscribe(who, choice);
    await about(sub, 'customer.subscription.created');
    quiet();
    return sub;
  };
  /** A school that has paid for its plan, half its period gone. */
  const paying = async (choice, who = 'admin', school = SCHOOL) => {
    await t.setSchool(school, { trial_ends_at: inDays(-60) });
    const sub = await t.subscribe(who, choice ?? { plan: 'small', interval: 'month' });
    Object.assign(sub.items.data[0], { current_period_start: Math.floor(inDays(-15) / 1000), current_period_end: Math.floor(inDays(15) / 1000) });
    await about(sub, 'customer.subscription.created');
    quiet();
    return sub;
  };
  /** One whose renewal was refused. */
  const late = async (who = 'admin', school = SCHOOL) => {
    const sub = await paying(undefined, who, school);
    sub.older = [sub.latest_invoice];
    sub.latest_invoice = { id: `in_late_${sub.id}`, status: 'open', billing_reason: 'subscription_cycle', created: Math.floor(inDays(-1) / 1000) };
    sub.status = 'past_due';
    t.stripe.cards.get(sub.default_payment_method).fails = true;
    await about(sub, 'invoice.payment_failed');
    quiet();
    return sub;
  };
  const newCard = async (card = { brand: 'mastercard', last4: '4444' }, who = 'admin') => {
    const res = await post('/payment-method/session', undefined, who);
    expect([res.status, res.body]).toEqual([200, { clientSecret: expect.stringMatching(/_secret_/) }]);
    return t.stripe.saveCard(res.body.clientSecret, card);
  };

  describe('GET /api/billing, with a plan', () => {
    it('has everything the page shows and which buttons do something, in one answer', async () => {
      const sub = await paying();
      expect(await get()).toMatchObject({
        publishableKey: 'pk_test_billing', state: 'active', plan: 'small', paymentMethod: { brand: 'visa', last4: '4242', expMonth: 12, expYear: 2030 }, openInvoice: null,
        details: { name: 'Playground School', email: 'admin@example.test', address: null }, creditCents: 0, stripeAnswered: true,
        can: { choosePlan: false, changePlan: true, cancel: true, resume: false, updateCard: true, payNow: false, editDetails: true },
      });
      expect(changes()).toEqual([]);
      // The customer's own card, when the subscription has none of its own.
      sub.default_payment_method = null;
      t.stripe.customers.get(sub.customer).invoice_settings = { default_payment_method: t.stripe.addCard(sub.customer, { last4: '1881' }) };
      require('../../../services/billing/shown').forget();
      expect((await get()).paymentMethod.last4).toBe('1881');
    });

    it('asks Stripe once for a page that asks again and again, and again after anything changed', async () => {
      await paying();
      for (let i = 0; i < 4; i += 1) await get();
      expect(t.stripe.calls).toHaveLength(1);
      expect((await post('/cancel')).body).toMatchObject({ ending: true, can: { cancel: false, resume: true, changePlan: false } });
    });

    it('says what is due when a payment failed', async () => {
      const sub = await late();
      const { openInvoice, can, state } = await get();
      expect([state, openInvoice]).toEqual(['past_due', { amountCents: 7900, dueOn: new Date(sub.latest_invoice.created * 1000).toISOString(), hostedPayable: true }]);
      expect(can).toMatchObject({ payNow: true, changePlan: false, updateCard: true });
    });

    it("still answers when Stripe doesn't, and says that this part couldn't be read", async () => {
      await paying();
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      const body = await get();
      expect(body).toMatchObject({ state: 'active', plan: 'small', stripeAnswered: false, paymentMethod: null, details: null });
    });

    it('asks nothing for a school that never was at checkout, or pays nothing', async () => {
      await get();
      expect(await get('founderAdmin')).toMatchObject({ state: 'exempt', can: { choosePlan: false, cancel: false, editDetails: false } });
      expect(t.stripe.calls).toEqual([]);
    });
  });

  // Every one of them, the same way. (Three values each: jest would put a callback in the place of a missing one.)
  const ROUTES = [
    ['post', '/payment-method/session', {}], ['post', '/payment-method/confirm', {}], ['post', '/pay-now', {}], ['post', '/change-plan/preview', { plan: 'medium', interval: 'month' }],
    ['post', '/change-plan', { plan: 'medium', interval: 'month', prorationDate: Math.floor(Date.now() / 1000), dueTodayCents: 0, nextChargeCents: 0 }],
    ['post', '/cancel', {}], ['post', '/resume', {}], ['post', '/start-over', {}], ['get', '/invoices', undefined], ['put', '/details', { name: 'Test Office', email: 'office@example.test' }],
  ];

  describe('who may', () => {
    it.each(ROUTES)('%s %s: a full administrator, of a school that has a bill, while billing is on', async (method, path, body) => {
      await paying();
      for (const who of ['teacher', 'parent']) expect([who, (await call(who, method, path, body)).status]).toEqual([who, 403]);
      expect(refusal(await call('founderAdmin', method, path, body))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      await t.setSchool(OTHER, { billing_exempt: true });
      expect(refusal(await call('otherAdmin', method, path, body))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      t.env('BILLING', undefined);
      expect((await call('admin', method, path, body)).status).toBe(404);
      expect(changes()).toEqual([]);
    });

    it.each(ROUTES)('%s %s: open to a read-only school, for which it is the way out', async (method, path, body) => {
      await late();
      await t.setSchool(SCHOOL, { past_due_since: inDays(-9) });
      expect(await standing.isReadOnly(SCHOOL)).toBe(true);
      const res = await call('admin', method, path, body);
      expect([res.status === 402 && res.body.code === 'SCHOOL_READ_ONLY', res.status < 500]).toEqual([false, true]);
    });

    it.each(ROUTES)('%s %s: says it is not ready without a key, and gives nothing away when Stripe is down', async (method, path, body) => {
      await paying();
      t.stripe.intercept(() => { throw new Error('getaddrinfo ENOTFOUND api.stripe.com'); });
      const down = await call('admin', method, path, body);
      expect(refusal(down)).toEqual([502, 'failed', 'STRIPE_UNAVAILABLE']);
      expect(JSON.stringify(down.body)).not.toMatch(/stripe\.com|sk_test|ENOTFOUND/);
      t.env('BILLING_STRIPE_SECRET_KEY', undefined);
      expect(refusal(await call('admin', method, path, body))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
      expect(await audits()).toEqual([]);
    });
  });

  // What is said after something went wrong is what is known: money may have moved.
  describe('when Stripe stops answering halfway', () => {
    const FAILS = [['no answer', () => { throw new Error('socket hang up'); }], ['a fault of its own', () => { throw t.stripe.refusal(500, {}); }]];
    const failOn = (method, path, fail) => t.stripe.intercept((m, p) => { if (m === method && p.startsWith(path)) fail(); });

    it.each(FAILS)("%s to a change: nobody knows, and it doesn't say that nothing was changed", async (_name, fail) => {
      const sub = await paying();
      const seen = (await post('/change-plan/preview', { plan: 'medium', interval: 'month' })).body;
      const card = await newCard();
      expect(card.status).toBe('complete');
      failOn('POST', '/v1/subscriptions/', fail);
      for (const [path, body] of [['/cancel'], ['/change-plan', seen], ['/payment-method/confirm']]) {
        const res = await post(path, body);
        expect([path, refusal(res), res.body.message]).toEqual([path, [502, 'failed', 'OUTCOME_UNKNOWN'], "We're not sure that went through. Reload this page before trying again."]);
      }
      expect(await audits()).toEqual([]);
      expect(sub.cancel_at_period_end).toBeFalsy();
    });

    it.each(FAILS)('%s to a payment', async (_name, fail) => {
      await late();
      failOn('POST', '/v1/invoices/', fail);
      expect(refusal(await post('/pay-now'))).toEqual([502, 'failed', 'OUTCOME_UNKNOWN']);
    });

    it.each(FAILS)('%s to a question asked before anything was changed: that is known', async (_name, fail) => {
      await paying();
      failOn('GET', '/v1/subscriptions/', fail);
      const res = await post('/cancel');
      expect([refusal(res), res.body.message]).toEqual([[502, 'failed', 'STRIPE_UNAVAILABLE'], "We couldn't reach the payment service, and nothing was changed. Try again in a minute."]);
      expect(refusal(await post('/checkout', { plan: 'small', interval: 'month' }, 'otherAdmin'))[2]).not.toBe('OUTCOME_UNKNOWN');
    });

    it('after the change was made: it was made, it is in the log, and what Stripe says is written down later', async () => {
      const sub = await paying();
      let changed = false;
      t.stripe.intercept((method, path) => {
        if (changed) throw new Error('socket hang up');
        if (method === 'POST' && path === `/v1/subscriptions/${sub.id}`) changed = true;
      });
      const res = await post('/cancel');
      expect([res.status, res.body.stripeAnswered]).toEqual([200, false]);
      expect((await audits()).map((a) => a.action)).toEqual(['billing.cancel']);
      expect(sub.cancel_at_period_end).toBe(true);
      t.stripe.intercept(null);
      await about(sub, 'customer.subscription.updated');
      expect(await get()).toMatchObject({ ending: true });
    });
  });

  // Whatever the request says, it is the school's own row that counts; and what Stripe has must still be that school's.
  describe('never another school', () => {
    const NOSY = (theirs) => ({
      school: OTHER, customer: theirs.customer, subscription: theirs.id, subscriptionId: theirs.id, invoice: theirs.latest_invoice.id, invoiceId: theirs.latest_invoice.id,
      paymentMethod: theirs.default_payment_method, payment_method: theirs.default_payment_method, session: 'cs_other', id: theirs.id,
    });

    it.each(ROUTES)('%s %s reads no id from the request', async (method, path, body) => {
      const mine = await late();
      const theirs = await late('otherAdmin', OTHER);
      t.stripe.cards.get(mine.default_payment_method).fails = false;
      const before = JSON.stringify([theirs, t.stripe.customers.get(theirs.customer), await t.school(OTHER)]);
      await t.as('admin', method, `${URL}${path}?school=${OTHER}&customer=${theirs.customer}`).send({ ...NOSY(theirs), ...body });
      expect(JSON.stringify([theirs, t.stripe.customers.get(theirs.customer), await t.school(OTHER)])).toBe(before);
      const asked = JSON.stringify(t.stripe.calls);
      for (const id of [theirs.id, theirs.customer, theirs.latest_invoice.id, theirs.default_payment_method]) expect(asked).not.toContain(id);
    });

    it("a subscription on the row that is another customer's in Stripe is touched by nothing", async () => {
      const theirs = await paying(undefined, 'otherAdmin', OTHER);
      await t.pool().query('UPDATE schools SET stripe_subscription_id = NULL WHERE school_code = $1', [OTHER]);
      await t.setSchool(SCHOOL, { stripe_customer_id: t.stripe.addCustomer(SCHOOL), stripe_subscription_id: theirs.id, subscription_status: 'active', plan: 'small', trial_ends_at: inDays(-60), subscription_first_paid_at: inDays(-20) });
      const before = JSON.stringify(theirs);
      for (const [method, path, body] of ROUTES.filter(([, p]) => !['/invoices', '/details'].includes(p))) {
        const res = await call('admin', method, path, body);
        expect([path, res.status, ['CHANGED', 'NOT_CANCELLED'].includes(res.body.code)]).toEqual([path, 409, true]);
      }
      expect(JSON.stringify(theirs)).toBe(before);
      expect(changes()).toEqual([]);
    });

    it('a key of another account writes nothing down, anywhere', async () => {
      await paying();
      const before = await t.school(SCHOOL);
      t.stripe.wrongAccount();
      for (const [method, path, body] of ROUTES) {
        const res = await call('admin', method, path, body);
        if (path === '/invoices') expect(res.body).toEqual({ invoices: [] });
        else expect([path, ...refusal(res)]).toEqual([path, 503, 'failed', 'BILLING_NOT_READY']);
      }
      expect(await t.school(SCHOOL)).toEqual(before);
      expect(await get()).toMatchObject({ state: 'active', plan: 'small', stripeAnswered: false });
    });
  });

  describe('the card', () => {
    it("shows Stripe's form for a card, and then charges the one that was typed in", async () => {
      const sub = await paying();
      const old = sub.default_payment_method;
      const form = await newCard();
      const [{ params }] = t.stripe.called('POST', '/v1/checkout/sessions');
      expect(params).toEqual({
        mode: 'setup', ui_mode: 'embedded_page', customer: sub.customer, allowed_payment_method_types: { 0: 'card' }, metadata: { school: SCHOOL, purpose: 'card' },
        setup_intent_data: { metadata: { school: SCHOOL } }, redirect_on_completion: 'if_required', return_url: 'https://schoolmule.test/billing?card=1', wallet_options: { link: { display: 'never' } },
      });
      expect(sub.default_payment_method).toBe(old); // until the page says it is done
      const res = await post('/payment-method/confirm');
      expect([res.status, res.body.paymentMethod]).toEqual([200, { brand: 'mastercard', last4: '4444', expMonth: 12, expYear: 2030 }]);
      const card = form.setup_intent.payment_method;
      expect([sub.default_payment_method, t.stripe.customers.get(sub.customer).invoice_settings.default_payment_method]).toEqual([card, card]);
      expect(await audits()).toEqual([{ school: SCHOOL, action: 'billing.card_change', changes: [] }]);

      // Said again, it changes nothing and is written down once.
      quiet();
      expect((await post('/payment-method/confirm')).status).toBe(200);
      expect([changes(), (await audits()).length]).toEqual([[], 1]);
    });

    it('is changed though the page was closed before it said so: Stripe says it too', async () => {
      const sub = await paying();
      const form = await newCard();
      const event = eventOf('checkout.session.completed', { ...form, metadata: { school: OTHER }, setup_intent: 'seti_other' });
      expect((await t.deliver(event)).status).toBe(200);
      expect(sub.default_payment_method).toBe(form.setup_intent.payment_method);
      expect((await t.billingEvents()).at(-1)).toMatchObject({ handled: true, error: null, school: SCHOOL });
      expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'active' }); // and says nothing about paying
      // In the log once, though the page says it too after all.
      expect((await post('/payment-method/confirm')).status).toBe(200);
      expect(await audits()).toEqual([{ school: SCHOOL, action: 'billing.card_change', changes: [] }]);
      expect((await t.pool().query("SELECT source, actor_user_id FROM audit_log WHERE action = 'billing.card_change'")).rows).toEqual([{ source: 'system', actor_user_id: null }]);
    });

    it('is the newest one of several, and only a finished form of this school\'s own', async () => {
      const sub = await paying();
      await newCard({ last4: '1111' });
      const last = await newCard({ last4: '2222' });
      t.stripe.sessions.set('cs_x', { id: 'cs_x', mode: 'setup', status: 'complete', customer: sub.customer, metadata: { school: OTHER, purpose: 'card' }, setup_intent: { status: 'succeeded', customer: sub.customer, payment_method: 'pm_x', created: 9e9 } });
      t.stripe.sessions.set('cs_y', { id: 'cs_y', mode: 'setup', status: 'complete', customer: sub.customer, metadata: { school: SCHOOL, purpose: 'card' }, setup_intent: { status: 'succeeded', customer: 'cus_other', payment_method: 'pm_y', created: 9e9 } });
      t.stripe.sessions.set('cs_z', { id: 'cs_z', mode: 'setup', status: 'complete', customer: sub.customer, metadata: { school: SCHOOL, purpose: 'card' }, setup_intent: { status: 'requires_action', customer: sub.customer, payment_method: 'pm_z', created: 9e9 } });
      expect((await post('/payment-method/confirm')).body.paymentMethod.last4).toBe('2222');
      expect(sub.default_payment_method).toBe(last.setup_intent.payment_method);
    });

    it('is changed once, and logged once, when the page and Stripe say it at the same moment', async () => {
      const sub = await paying();
      const form = await newCard();
      t.stripe.intercept(() => new Promise((resolve) => { setTimeout(resolve, 40); }));
      const both = await Promise.all([post('/payment-method/confirm'), t.deliver(eventOf('checkout.session.completed', form)), post('/payment-method/confirm')]);
      expect(both.map((r) => r.status)).toEqual([200, 200, 200]);
      expect(both[0].body.paymentMethod.last4).toBe('4444');
      expect((await audits()).map((a) => a.action)).toEqual(['billing.card_change']);
      expect(t.stripe.called('POST', `/v1/subscriptions/${sub.id}`)).toHaveLength(1);
    });

    // Stripe may send an event again days later.
    it('is not one that was typed in for an earlier plan: the card this plan was paid with stays', async () => {
      const sub = await paying();
      const form = await newCard();
      form.setup_intent.created = sub.created - 3600;
      const card = sub.default_payment_method;
      expect(refusal(await post('/payment-method/confirm'))).toEqual([409, 'failed', 'NO_NEW_CARD']);
      expect((await t.deliver(eventOf('checkout.session.completed', form))).status).toBe(200);
      expect(sub.default_payment_method).toBe(card);
    });

    it('there is none when no form was finished', async () => {
      await paying();
      await post('/payment-method/session');
      expect(refusal(await post('/payment-method/confirm'))).toEqual([409, 'failed', 'NO_NEW_CARD']);
      expect(refusal(await post('/payment-method/session', undefined, 'otherAdmin'))).toEqual([409, 'failed', 'NO_SUBSCRIPTION']);
      // A school that pays nothing hears that, and not that the server isn't ready.
      t.env('BILLING_STRIPE_PUBLISHABLE_KEY', undefined);
      expect(refusal(await post('/payment-method/session', undefined, 'founderAdmin'))).toEqual([409, 'failed', 'BILLING_NOT_NEEDED']);
      expect(refusal(await post('/payment-method/session'))).toEqual([503, 'failed', 'BILLING_NOT_READY']);
    });
  });

  describe('paying what is due', () => {
    it('is refused with a card that is refused; with a new one everything works again', async () => {
      const sub = await late();
      await t.setSchool(SCHOOL, { past_due_since: inDays(-9) });
      expect(await standing.isReadOnly(SCHOOL)).toBe(true);
      const no = await post('/pay-now');
      expect([refusal(no), no.body.message]).toEqual([[402, 'failed', 'CARD_DECLINED'], 'The card was declined. Use another card, or ask your bank.']);
      expect(JSON.stringify(no.body)).not.toContain('secret-words');
      expect(await audits()).toEqual([]);

      await newCard();
      await post('/payment-method/confirm');
      const yes = await post('/pay-now');
      expect([yes.status, yes.body]).toEqual([200, expect.objectContaining({ state: 'active', openInvoice: null, pastDueSince: null })]);
      expect(t.stripe.called('POST', `/v1/invoices/${sub.latest_invoice.id}/pay`)).toHaveLength(2);
      expect(await standing.isReadOnly(SCHOOL)).toBe(false);
      expect((await audits()).at(-1)).toEqual({ school: SCHOOL, action: 'billing.pay', changes: [{ key: 'paidCents', label: 'Paid (cents)', before: null, after: 7900 }] });
      // Pressed again: nothing is due, and nothing is charged.
      quiet();
      expect((await post('/pay-now')).status).toBe(200);
      expect([changes(), (await audits()).length]).toEqual([[], 2]);
    });

    it.each([['insufficient_funds', /enough money/], ['expired_card', /expired/], ['authentication_required', /Add the card again/], ['wants_approval', /Add the card again/], ['do_not_honor', /ask your bank/]])('says what a person can do about %s', async (why, words) => {
      const sub = await late();
      t.stripe.cards.get(sub.default_payment_method).fails = why;
      expect((await post('/pay-now')).body).toMatchObject({ code: 'CARD_DECLINED', message: expect.stringMatching(words) });
    });

    it('is not a payment until Stripe says that it is paid', async () => {
      const sub = await late();
      t.stripe.cards.get(sub.default_payment_method).fails = false;
      t.stripe.slowBank(true); // answers 200 with the invoice still open
      const res = await post('/pay-now');
      expect([refusal(res), res.body.message]).toEqual([[409, 'failed', 'PAYMENT_PROCESSING'], 'Your payment is still going through. Look again in a few minutes before you try again.']);
      expect([await audits(), (await get()).state]).toEqual([[], 'past_due']);
    });

    it('that went through before another was refused is written down before the refusal is said', async () => {
      const sub = await late();
      const card = t.stripe.cards.get(sub.default_payment_method);
      card.fails = false;
      sub.older.unshift({ id: 'in_older', status: 'open', total: 7900, billing_reason: 'subscription_cycle', created: Math.floor(inDays(-31) / 1000) });
      t.stripe.intercept((_method, path) => { if (path === `/v1/invoices/${sub.latest_invoice.id}/pay`) card.fails = true; });
      const res = await post('/pay-now');
      expect(refusal(res)).toEqual([402, 'failed', 'CARD_DECLINED']);
      expect(await audits()).toEqual([{ school: SCHOOL, action: 'billing.pay', changes: [{ key: 'paidCents', label: 'Paid (cents)', before: null, after: 7900 }] }]);
      expect((await get()).openInvoice.amountCents).toBe(7900);
    });

    it("pays them the oldest first, and is not put out by Stripe's own try coming before", async () => {
      const sub = await late();
      t.stripe.cards.get(sub.default_payment_method).fails = false;
      sub.older.unshift({ id: 'in_older', status: 'open', billing_reason: 'subscription_cycle', created: Math.floor(inDays(-31) / 1000) });
      t.stripe.intercept((method, path) => { if (path === '/v1/invoices/in_older/pay') sub.older[0].status = 'paid'; });
      expect((await post('/pay-now')).body.state).toBe('active');
      expect(changes()).toEqual(['POST /v1/invoices/in_older/pay', `POST /v1/invoices/${sub.latest_invoice.id}/pay`]);
    });

    it('needs a card, and is tried ten times in ten minutes at most', async () => {
      const sub = await late();
      sub.default_payment_method = null;
      expect(refusal(await post('/pay-now'))).toEqual([409, 'failed', 'NO_CARD']);
      // Trying plans doesn't use these up.
      for (let i = 0; i < 9; i += 1) { await post('/change-plan', {}); expect((await post('/pay-now')).body.code).toBe('NO_CARD'); }
      const limited = await post('/pay-now');
      expect([refusal(limited), limited.body.retryAfterSeconds > 0]).toEqual([[429, 'failed', 'TOO_MANY_TRIES'], true]);
    });

    it.each(['/pay-now', '/change-plan'])('%s: and twenty times by a school, however many administrators it has', async (path) => {
      const as = (n) => ({ userId: `550e8400-e29b-41d4-a716-4466554412${String(n).padStart(2, '0')}`, email: `admin${n}@example.test` });
      const go = (n) => t.as('admin', 'post', `${URL}${path}`, as(n)).send({});
      for (let i = 0; i < 20; i += 1) expect((await go(Math.floor(i / 7))).status).not.toBe(429);
      expect(refusal(await go(9))).toEqual([429, 'failed', 'TOO_MANY_TRIES']);
      expect((await t.as('otherAdmin', 'post', `${URL}${path}`).send({})).status).not.toBe(429);
    });
  });

  describe('another plan', () => {
    const look = async (choice, who) => (await post('/change-plan/preview', choice, who)).body;
    const agree = (seen, extra = {}) => post('/change-plan', { plan: seen.plan, interval: seen.interval, prorationDate: seen.prorationDate, dueTodayCents: seen.dueTodayCents, nextChargeCents: seen.nextChargeCents, ...extra });

    it("shows what it costs, in Stripe's own figures, and then costs that", async () => {
      const sub = await paying();
      const seen = await look({ plan: 'medium', interval: 'month' });
      expect(seen).toEqual({
        plan: 'medium', interval: 'month', dueTodayCents: expect.any(Number), taxTodayCents: 0, leavesCredit: false, creditUsedCents: 0, creditCents: 0, nextChargeCents: 17900,
        nextChargeOn: new Date(sub.items.data[0].current_period_end * 1000).toISOString(), prorationDate: expect.any(Number),
        lines: [{ description: 'Unused time', amountCents: expect.any(Number) }, { description: 'Remaining time', amountCents: expect.any(Number) }],
      });
      expect(seen.lines[0].amountCents + seen.lines[1].amountCents).toBe(seen.dueTodayCents);
      expect(seen.dueTodayCents).toBeGreaterThan(4500); // half the difference
      expect(changes()).toEqual([]);

      const res = await agree(seen);
      expect([res.status, res.body]).toEqual([200, expect.objectContaining({ plan: 'medium', interval: 'month', state: 'active' })]);
      expect(sub.latest_invoice).toMatchObject({ status: 'paid', amount_paid: seen.dueTodayCents });
      const [{ params }] = t.stripe.called('POST', `/v1/subscriptions/${sub.id}`);
      expect(params).toMatchObject({ items: { 0: { id: sub.items.data[0].id } }, proration_behavior: 'always_invoice', proration_date: String(seen.prorationDate), payment_behavior: 'error_if_incomplete' });
      expect(t.stripe.subscriptions.size).toBe(1);
      expect(await audits()).toEqual([{ school: SCHOOL, action: 'billing.plan_change', changes: [{ key: 'plan', label: 'Plan', before: 'small, month', after: 'medium, month' }] }]);
      expect(await standing.standingOf(SCHOOL)).toMatchObject({ billing: 'active', onTrial: false });
    });

    it('a dearer plan left early is money kept for later charges, not given back', async () => {
      await paying({ plan: 'large', interval: 'month' });
      const seen = await look({ plan: 'small', interval: 'month' });
      expect(seen).toMatchObject({ dueTodayCents: 0, leavesCredit: true, creditCents: expect.any(Number), nextChargeCents: 0 });
      expect(seen.creditCents).toBeGreaterThan(7900);
      expect((await agree(seen)).body).toMatchObject({ plan: 'small', creditCents: seen.creditCents });

      // The next one is paid with it first: what is shown adds up, and says nothing about the change before.
      const up = await look({ plan: 'small', interval: 'year' });
      expect(up.lines).toHaveLength(2);
      expect(up).toMatchObject({ creditUsedCents: seen.creditCents, creditCents: 0 });
      expect(up.lines[0].amountCents + up.lines[1].amountCents + up.taxTodayCents - up.creditUsedCents).toBe(up.dueTodayCents);
      expect((await agree(up)).status).toBe(200);
      const { invoices } = (await t.as('admin', 'get', `${URL}/invoices`)).body;
      expect(invoices.map((i) => [i.amountCents, i.chargedCents, Boolean(i.receiptUrl)])).toEqual([
        [up.dueTodayCents + up.creditUsedCents, up.dueTodayCents, true], [-seen.creditCents, 0, false], [27500, 27500, true],
      ]);
    });

    it('from monthly to yearly', async () => {
      const sub = await paying();
      const seen = await look({ plan: 'small', interval: 'year' });
      expect(seen).toMatchObject({ nextChargeCents: 79000, nextChargeOn: new Date((sub.items.data[0].current_period_start + 365 * 86_400) * 1000).toISOString() });
      expect((await agree(seen)).body).toMatchObject({ plan: 'small', interval: 'year' });
    });

    it('in the free trial it costs nothing today, and the first charge is that of the new plan, less a code', async () => {
      const sub = await chosen();
      sub.discounts = [{ id: 'di_1', end: null, source: { coupon: { percent_off: 20, duration: 'once' } } }];
      const seen = await look({ plan: 'medium', interval: 'year' });
      expect(seen).toMatchObject({ dueTodayCents: 0, creditCents: 0, lines: [], nextChargeCents: 143200, nextChargeOn: new Date(sub.trial_end * 1000).toISOString() });
      const { body } = await agree(seen);
      expect(body).toMatchObject({ plan: 'medium', interval: 'year', firstChargeOn: seen.nextChargeOn });
      expect(await standing.standingOf(SCHOOL)).toMatchObject({ onTrial: true }); // nothing was paid
    });

    it('is not made for another amount than was agreed to: the new one is shown', async () => {
      const sub = await paying({ plan: 'large', interval: 'month' });
      await t.setSchool(SCHOOL, { custom_monthly_cents: 50000 });
      const seen = await look({ plan: 'custom', interval: 'month' });
      await t.setSchool(SCHOOL, { custom_monthly_cents: 60000 });
      const res = await agree(seen);
      expect([refusal(res), res.body.preview]).toEqual([[409, 'failed', 'PRICE_CHANGED'], expect.objectContaining({ plan: 'custom', nextChargeCents: 60000 })]);
      expect(res.body.preview.dueTodayCents).toBeGreaterThan(seen.dueTodayCents);
      expect(sub.items.data[0].price.unit_amount).toBe(27500);
      const ok = await agree(res.body.preview);
      expect([ok.status, sub.items.data[0].price.unit_amount]).toEqual([200, 60000]);
    });

    it('also in the trial, where nothing is due today either way', async () => {
      await chosen();
      await t.setSchool(SCHOOL, { custom_monthly_cents: 5000 });
      const seen = await look({ plan: 'custom', interval: 'month' });
      await t.setSchool(SCHOOL, { custom_monthly_cents: 60000 });
      expect(refusal(await agree(seen))).toEqual([409, 'failed', 'PRICE_CHANGED']);
    });

    it.each([
      ['an hour ago', () => -3600], ['later, when less is left to pay for', () => 5 * 86_400], ['in the future by a minute', () => 60],
    ])('is not worked out for a second the person chose: %s', async (_name, by) => {
      await paying();
      const seen = await look({ plan: 'medium', interval: 'month' });
      expect(refusal(await agree(seen, { prorationDate: seen.prorationDate + by() }))).toEqual([409, 'failed', 'PRICE_CHANGED']);
      expect(changes()).toEqual([]);
    });

    it('nor for a second before the period that is going on: it has renewed since', async () => {
      const sub = await paying();
      const seen = await look({ plan: 'medium', interval: 'month' });
      Object.assign(sub.items.data[0], { current_period_start: seen.prorationDate + 1, current_period_end: seen.prorationDate + 30 * 86_400 });
      await new Promise((resolve) => { setTimeout(resolve, 2100); });
      expect(refusal(await agree(seen))).toEqual([409, 'failed', 'PRICE_CHANGED']);
    });

    it.each([
      [{ param: 'proration_date' }, 409, 'CHANGED'], [{ code: 'resource_missing', param: 'subscription_details[items][0][price_data][product]' }, 503, 'BILLING_NOT_READY'],
      [{ code: 'customer_tax_location_invalid' }, 409, 'ADDRESS_NEEDED'], [{ param: 'something_else' }, 500, 'SERVER_ERROR'],
    ])("says what Stripe's refusal %j means, not that Stripe couldn't be reached", async (error, status, code) => {
      await paying();
      t.stripe.intercept((_method, path) => { if (path === '/v1/invoices/create_preview') throw t.stripe.refusal(400, error); });
      expect(refusal(await post('/change-plan/preview', { plan: 'medium', interval: 'month' }))).toEqual([status, 'failed', code]);
    });

    it.each([[{ dueTodayCents: 0 }, 409], [{ nextChargeCents: 1 }, 409], [{ dueTodayCents: '5000' }, 400], [{ prorationDate: undefined }, 400], [{ dueTodayCents: null }, 400], [{ nextChargeCents: 1.5 }, 400]])('nor for amounts that were not shown: %j', async (wrong, status) => {
      const sub = await paying();
      const seen = await look({ plan: 'medium', interval: 'month' });
      expect((await agree(seen, wrong)).status).toBe(status);
      expect([changes(), sub.items.data[0].price.unit_amount]).toEqual([[], 7900]);
    });

    it('with a card that is refused nothing changes at all', async () => {
      const sub = await paying();
      t.stripe.cards.get(sub.default_payment_method).fails = 'insufficient_funds';
      const seen = await look({ plan: 'medium', interval: 'month' });
      const res = await agree(seen);
      expect([refusal(res), res.body.message]).toEqual([[402, 'failed', 'CARD_DECLINED'], expect.stringContaining('enough money')]);
      expect(await get()).toMatchObject({ plan: 'small', state: 'active', openInvoice: null });
      expect(await audits()).toEqual([]);
      t.stripe.cards.get(sub.default_payment_method).fails = 'wants_approval';
      expect((await agree(await look({ plan: 'medium', interval: 'month' }))).body).toMatchObject({ code: 'CARD_DECLINED', message: expect.stringContaining('Add the card again') });
    });

    it.each([
      ['a payment that failed', async () => { await late(); }, 'PAYMENT_DUE'],
      ['a first charge about to be tried', async () => { const sub = await chosen(); endTrial(sub); await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) }); await about(sub, 'customer.subscription.updated'); }, 'PAYMENT_DUE'],
      ['a plan that is set to end', async () => { await paying(); await post('/cancel'); }, 'PLAN_ENDING'],
      ['no plan', async () => {}, 'NO_SUBSCRIPTION'],
    ])('is refused with %s', async (_name, arrange, code) => {
      await arrange();
      quiet();
      const choice = { plan: 'medium', interval: 'month' };
      expect(refusal(await post('/change-plan/preview', choice))).toEqual([409, 'failed', code]);
      expect(refusal(await agree({ ...choice, prorationDate: Math.floor(Date.now() / 1000), dueTodayCents: 0, nextChargeCents: 17900 }))).toEqual([409, 'failed', code]);
      expect(changes()).toEqual([]);
    });

    // Stripe makes the invoice of a renewal and charges it an hour later.
    it('says what is going on in the hour a renewal is being charged: nothing for the person to settle', async () => {
      const sub = await paying();
      sub.latest_invoice = { id: 'in_new', status: 'draft', billing_reason: 'subscription_cycle' };
      expect((await post('/change-plan/preview', { plan: 'medium', interval: 'month' })).body).toMatchObject({ code: 'PAYMENT_DUE', message: 'Your payment is being taken right now. Try again in an hour or two.' });
    });

    it('needs a plan of ours, another one than now, and for a custom one the price that was set', async () => {
      await paying();
      for (const choice of [{}, { plan: 'free', interval: 'month' }, { plan: 'small', interval: 'week' }, { plan: ['small'], interval: 'month' }, { plan: 'constructor', interval: 'month' }]) {
        expect(refusal(await post('/change-plan/preview', choice))).toEqual([400, 'failed', 'BAD_INPUT']);
      }
      expect(refusal(await post('/change-plan/preview', { plan: 'small', interval: 'month' }))).toEqual([409, 'failed', 'SAME_PLAN']);
      expect(refusal(await post('/change-plan/preview', { plan: 'custom', interval: 'month', monthlyCents: 1, cents: 1 }))).toEqual([400, 'failed', 'CUSTOM_PRICE_NEEDED']);
    });

    it('two administrators at the same moment change it once', async () => {
      const sub = await paying();
      const [a, b] = [await look({ plan: 'medium', interval: 'month' }), await look({ plan: 'large', interval: 'year' })];
      t.stripe.intercept(() => new Promise((resolve) => { setTimeout(resolve, 25); }));
      const all = await Promise.all([agree(a), agree(b), agree(a)]);
      expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(t.stripe.called('POST', `/v1/subscriptions/${sub.id}`)).toHaveLength(1);
      expect([t.stripe.subscriptions.size, (await audits()).length]).toEqual([1, 1]);
    });

    it('with tax on the amounts have the tax in them, and an address is needed to work it out', async () => {
      const sub = await paying();
      t.env('BILLING_TAX', 'on');
      expect(refusal(await post('/change-plan/preview', { plan: 'medium', interval: 'month' }))).toEqual([409, 'failed', 'ADDRESS_NEEDED']);
      expect((await call('admin', 'put', '/details', { name: 'Test Office', email: 'office@example.test', address: { line1: '5 Sample Road', city: 'Ottawa', province: 'ON', postalCode: 'K1A 0B1', country: 'CA' } })).status).toBe(200);
      const seen = await look({ plan: 'medium', interval: 'month' });
      expect([seen.nextChargeCents, seen.taxTodayCents > 0]).toEqual([20227, true]);
      expect((await agree(seen)).status).toBe(200);
      expect(sub.automatic_tax).toEqual({ enabled: true });
    });
  });

  describe('cancelling, and keeping it after all', () => {
    it('ends with what was paid for, can be taken back until then, and either said twice changes nothing more', async () => {
      const sub = await paying();
      const end = sub.items.data[0].current_period_end;
      const gone = await post('/cancel');
      expect(gone.body).toMatchObject({ state: 'active', ending: true, plan: 'small', currentPeriodEnd: new Date(end * 1000).toISOString(), can: { cancel: false, resume: true } });
      quiet();
      expect((await post('/cancel')).body).toMatchObject({ ending: true });
      expect(changes()).toEqual([]);

      expect((await post('/resume')).body).toMatchObject({ state: 'active', ending: false, readOnlyFrom: null, can: { cancel: true, resume: false } });
      expect([sub.cancel_at_period_end, sub.cancel_at]).toEqual([false, null]);
      quiet();
      expect((await post('/resume')).status).toBe(200);
      expect(changes()).toEqual([]);
      expect((await audits()).map((a) => a.action)).toEqual(['billing.cancel', 'billing.resume']);
    });

    it("takes back a day that was set in Stripe's dashboard too", async () => {
      const sub = await paying();
      sub.cancel_at = Math.floor(inDays(4) / 1000);
      await about(sub, 'customer.subscription.updated');
      expect((await post('/resume')).body).toMatchObject({ ending: false });
      expect(sub.cancel_at).toBeNull();
    });

    it('before the first charge it ends at once, and another plan can be chosen at once', async () => {
      const sub = await chosen();
      expect((await post('/cancel')).body).toMatchObject({ state: 'trial', plan: null, cancelledBeforeStart: false, can: { choosePlan: true, cancel: false } });
      expect(sub.status).toBe('canceled');
      // Pressed twice: it is cancelled, which is what was asked.
      quiet();
      const again = await post('/cancel');
      expect([again.status, again.body.plan, changes()]).toEqual([200, null, []]);
      expect(await audits()).toHaveLength(1);
      expect((await post('/checkout', { plan: 'medium', interval: 'year' })).status).toBe(200);
    });

    it('in the hour before the first charge too: the card is not charged after it', async () => {
      const sub = await chosen();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      endTrial(sub);
      await about(sub, 'customer.subscription.updated');
      expect((await post('/cancel')).body).toMatchObject({ state: 'grace', plan: null });
      expect(sub.status).toBe('canceled');
    });

    // The first charge has just gone through, and its event is on its way.
    it('goes by what Stripe says was paid, not by what we have heard: nobody loses a month they just paid for', async () => {
      const sub = await chosen();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      endTrial(sub);
      charge(sub);
      expect((await t.school(SCHOOL)).subscription_first_paid_at).toBeNull();
      const end = sub.items.data[0].current_period_end;
      expect(await get()).toMatchObject({ cancelEnds: 'period_end', cancelWouldEndOn: expect.stringMatching(/^\d{4}-\d\d-\d\d$/) });
      const { cancelWouldEndOn } = await get();
      const res = await post('/cancel');
      expect([res.status, sub.status, sub.cancel_at_period_end]).toEqual([200, 'active', true]);
      expect(res.body).toMatchObject({ ending: true, lastDay: cancelWouldEndOn, currentPeriodEnd: new Date(end * 1000).toISOString(), cancelEnds: null, cancelWouldEndOn: null });
    });

    it('says that a charge is on its way, in the hour before Stripe tries the card', async () => {
      const sub = await paying();
      expect((await get()).chargePending).toBe(false);
      sub.older = [sub.latest_invoice];
      sub.latest_invoice = { id: 'in_new', status: 'draft', billing_reason: 'subscription_cycle' };
      await about(sub, 'customer.subscription.updated');
      expect(await get()).toMatchObject({ state: 'active', chargePending: true, can: { changePlan: false, cancel: true }, cancelEnds: 'period_end' });
      sub.latest_invoice.status = 'paid';
      await about(sub, 'invoice.paid');
      expect((await get()).chargePending).toBe(false);
    });

    it("promises nothing about cancelling while Stripe can't be asked", async () => {
      await paying();
      t.stripe.intercept(() => { throw new Error('socket hang up'); });
      expect(await get()).toMatchObject({ stripeAnswered: false, can: { cancel: false }, cancelEnds: null, cancelWouldEndOn: null, chargePending: false });
    });

    // At the end of the period would be a month on, with Stripe trying the card all the while.
    it('with a payment that failed it ends now, and the school still has the days it was told', async () => {
      const sub = await late();
      const { lastDay, readOnlyFrom } = await get();
      const { body } = await post('/cancel');
      expect(body).toMatchObject({ state: 'active', ending: true, plan: null, lastDay, readOnlyFrom, openInvoice: null, can: { choosePlan: true, payNow: false } });
      expect(sub.status).toBe('canceled');
      expect((await t.as('admin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
    });

    it('the page can say beforehand which of the two it will be', async () => {
      const kinds = [];
      const ends = async () => { require('../../../services/billing/shown').forget(); kinds.push((await get()).cancelEnds); };
      await ends(); // no plan
      const sub = await chosen();
      await ends();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      endTrial(sub);
      await about(sub, 'customer.subscription.updated');
      await ends(); // the hour before the first charge
      charge(sub);
      await about(sub, 'invoice.paid');
      await ends();
      sub.latest_invoice = { id: 'in_late', status: 'open', billing_reason: 'subscription_cycle' };
      sub.status = 'past_due';
      await about(sub, 'invoice.payment_failed');
      await ends();
      expect(kinds).toEqual([null, 'now', 'now', 'period_end', 'now']);
      await post('/cancel');
      await ends();
      expect(kinds.at(-1)).toBeNull();
    });

    it('one at a time with everything else', async () => {
      const sub = await paying();
      t.stripe.intercept(() => new Promise((resolve) => { setTimeout(resolve, 25); }));
      const all = await Promise.all([post('/cancel'), post('/resume'), post('/cancel')]);
      expect(all.map((r) => r.status).sort()).toEqual([200, 409, 409]);
      expect(t.stripe.called('POST', `/v1/subscriptions/${sub.id}`).length).toBeLessThanOrEqual(1);
    });

    it('finds out that the plan has ended already, rather than ending something', async () => {
      const sub = await paying();
      Object.assign(sub, { status: 'canceled', ended_at: Math.floor(Date.now() / 1000) }); // and its event is on its way
      const res = await post('/cancel');
      expect([res.status, res.body]).toEqual([200, expect.objectContaining({ plan: null, can: expect.objectContaining({ choosePlan: true }) })]);
      expect([changes(), await audits()]).toEqual([[], []]);
    });

    it("that it can't be kept any more is said, and there is nothing to cancel without a plan", async () => {
      const sub = await paying();
      Object.assign(sub, { status: 'canceled', ended_at: Math.floor(Date.now() / 1000) });
      expect(refusal(await post('/resume'))).toEqual([409, 'failed', 'CHANGED']);
      expect(refusal(await post('/cancel', undefined, 'otherAdmin'))).toEqual([409, 'failed', 'NO_SUBSCRIPTION']);
    });
  });

  describe('invoices', () => {
    it("lists them, the newest first, with Stripe's own files; the free trial's of $0 is left out", async () => {
      const sub = await chosen();
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      const first = sub.latest_invoice;
      endTrial(sub);
      sub.older = [first];
      charge(sub);
      const paid = sub.latest_invoice;
      sub.older = [paid, first];
      sub.latest_invoice = { id: 'in_open', status: 'open', billing_reason: 'subscription_cycle' };
      sub.older.push({ id: 'in_draft', status: 'draft' }, { id: 'in_void', status: 'void', total: 1200 });
      const res = await t.as('admin', 'get', `${URL}/invoices`);
      const file = (id) => `https://pay.stripe.test/${id}/pdf`;
      expect([res.status, res.body]).toEqual([200, {
        invoices: [
          { number: 'TEST-in_open', date: expect.any(String), amountCents: 7900, chargedCents: 0, status: 'unpaid', pdfUrl: file('in_open'), receiptUrl: null },
          { number: `TEST-${paid.id}`, date: expect.any(String), amountCents: 7900, chargedCents: 7900, status: 'paid', pdfUrl: file(paid.id), receiptUrl: `https://pay.stripe.test/receipts/${paid.id}` },
          { number: 'TEST-in_void', date: expect.any(String), amountCents: 1200, chargedCents: 0, status: 'void', pdfUrl: file('in_void'), receiptUrl: null },
        ],
      }]);
      expect((await t.as('otherAdmin', 'get', `${URL}/invoices`)).body).toEqual({ invoices: [] });
    });

    it('are still there after the plan has ended', async () => {
      await paying();
      await post('/cancel');
      await t.setSchool(SCHOOL, { subscription_status: 'canceled' });
      expect((await t.as('admin', 'get', `${URL}/invoices`)).body.invoices).toHaveLength(1);
    });
  });

  describe('who the receipts are for', () => {
    const ADDRESS = { line1: ' 5 Sample Road ', line2: '', city: 'Ottawa', province: 'ON', postalCode: 'K1A 0B1', country: 'ca' };
    const save = (details, who = 'admin') => call(who, 'put', '/details', details);

    it('are saved, shown, and written down without saying what they are', async () => {
      await paying();
      const res = await save({ name: ' Maple Office ', email: 'receipts@example.test', address: ADDRESS });
      expect([res.status, res.body.details]).toEqual([200, { name: 'Maple Office', email: 'receipts@example.test', address: { line1: '5 Sample Road', line2: null, city: 'Ottawa', province: 'ON', postalCode: 'K1A 0B1', country: 'CA' } }]);
      const { rows } = await t.pool().query("SELECT * FROM audit_log WHERE action = 'billing.details'");
      expect(rows).toHaveLength(1);
      expect(JSON.stringify(rows)).not.toMatch(/receipts@|Sample Road/);
    });

    it.each([
      [{ email: 'a@example.test' }], [{ name: '  ', email: 'a@example.test' }], [{ name: 'x'.repeat(121), email: 'a@example.test' }], [{ name: 'A' }], [{ name: 'A', email: 'a@example.test, b@example.test' }],
      [{ name: 'A', email: { a: 1 } }], [{ name: 'A', email: 'a@example.test', address: { line1: '5 Sample Road' } }], [{ name: 'A', email: 'a@example.test', address: { ...ADDRESS, country: 'Canada' } }], [{ name: 'A', email: 'a@example.test', address: 'home' }],
    ])('refuses %j', async (details) => {
      await paying();
      expect(refusal(await save(details))).toEqual([400, 'failed', 'BAD_INPUT']);
      expect(changes()).toEqual([]);
    });

    it('with tax on an address is needed, one that Stripe can place', async () => {
      await paying();
      t.env('BILLING_TAX', 'on');
      expect(refusal(await save({ name: 'A', email: 'a@example.test' }))).toEqual([400, 'failed', 'BAD_INPUT']);
      expect(refusal(await save({ name: 'A', email: 'a@example.test', address: { ...ADDRESS, province: 'ZZ' } }))).toEqual([400, 'failed', 'ADDRESS_NOT_FOUND']);
      expect((await save({ name: 'A', email: 'a@example.test', address: ADDRESS })).status).toBe(200);
    });

    it('there are none before a plan was ever chosen', async () => {
      expect(refusal(await save({ name: 'A', email: 'a@example.test' }))).toEqual([409, 'failed', 'NO_CUSTOMER']);
    });
  });

  it("an invoice Stripe can't send: the owner is told, and the event is handled", async () => {
    const sub = await paying();
    mockSend.mockClear();
    expect((await about(sub, 'invoice.finalization_failed')).status).toBe(200);
    expect(mockSend.mock.calls.map(([m]) => [[].concat(m.to).join(), m.subject])).toEqual([[OWNER, "A school's invoice can't be sent"]]);
    expect((await t.billingEvents()).at(-1)).toMatchObject({ handled: true, error: null });
  });

  it('the portal is gone', async () => {
    await paying();
    expect((await post('/portal')).status).toBe(404);
    expect(FOUNDER).not.toBe(SCHOOL);
  });
});
