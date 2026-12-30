// The emails about trials, plans and payments, and the daily worker that sends
// them: who gets which, that each goes once, and that a school nobody bills
// never gets one. Stripe is a stand-in that takes the place of fetch.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
const { trialEnd } = require('../../../services/schoolSignup/rules');
const { torontoDay } = require('../../../services/schools/defaults');
const { sendDueNotices } = require('../../../services/billing/notices');
const worker = require('../../../services/billing/worker');
const { billingSetup, eventOf, endTrial, charge, FOUNDER, SCHOOL, OTHER, OWNER, inDays } = require('../../helpers/billingSetup');

describe('billing notices', () => {
  const t = billingSetup();
  beforeEach(() => mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null }));
  afterEach(() => worker.stopWorker());

  /** The emails sent since the last look, as "to: subject". */
  const sent = () => {
    const list = mockSend.mock.calls.map(([m]) => `${[].concat(m.to).join(', ')}: ${m.subject}`);
    mockSend.mockClear();
    return list;
  };
  const html = () => mockSend.mock.calls.at(-1)[0].html;
  const ADMIN = 'admin@example.test';
  const endsIn = (days) => trialEnd(new Date(), days);
  const longDay = (at) => at.toLocaleDateString('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: 'long', day: 'numeric' });
  // OTHER is let off here, so that every email is about SCHOOL.
  beforeEach(() => t.setSchool(OTHER, { billing_exempt: true, trial_ends_at: inDays(-100) }));

  describe('a trial', () => {
    it('is quiet until seven days are left, then says so once, and again only after more days are given', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(8) });
      await worker.sweep();
      expect(sent()).toEqual([]);
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(7) });
      await worker.sweep();
      expect(html()).toContain(`ends on ${longDay(endsIn(7))}`);
      expect(html()).toContain('https://schoolmule.test/admin-panel/billing');
      expect(sent()).toEqual([`${ADMIN}: Your free trial ends in 7 days`]);
      await worker.sweep();
      expect(sent()).toEqual([]);
      expect(await t.notices()).toEqual([`${SCHOOL} trial_ending:${torontoDay(endsIn(7))}`]);

      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(1) });
      await worker.sweep();
      expect(sent()).toEqual([`${ADMIN}: Your free trial ends tomorrow`]);
    });

    it('that ended: until when it still works, then that it is read-only, each once, and the owner hears of the second', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-1) });
      await worker.sweep();
      expect(html()).toContain(`Choose a plan by ${longDay(endsIn(6))} to keep working`);
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-8) });
      await worker.sweep();
      expect(sent().sort()).toEqual([`${ADMIN}: Playground School is now read-only`, `${OWNER}: Playground School is now read-only`]);
      for (let i = 0; i < 3; i += 1) await worker.sweep();
      expect(sent()).toEqual([]);
    });

    it('two servers at the same moment send one', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-1) });
      await Promise.all([sendDueNotices(SCHOOL), sendDueNotices(SCHOOL), sendDueNotices(SCHOOL)]);
      expect(sent()).toHaveLength(1);
    });

    it('one that could not be sent is tried again', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-1) });
      mockSend.mockResolvedValue({ data: null, error: { message: 'Too many requests' } });
      await worker.sweep();
      expect(await t.notices()).toEqual([]);
      mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
      await worker.sweep();
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
    });
  });

  it('go to every full administrator and to nobody else; a school without one is told once it has', async () => {
    await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-1) });
    const { rows: [role] } = await t.pool().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Test Role', '{users}') RETURNING role_id", [SCHOOL]);
    const add = (email, fields = {}) => {
      const row = { email, username: 'Test Person', password: '!', first_name: 'Test', last_name: 'Person', school: SCHOOL, role: 'ADMIN', is_verified: true, is_verified_school: true, ...fields };
      const keys = Object.keys(row);
      return t.pool().query(`INSERT INTO users (${keys.join(', ')}) VALUES (${keys.map((_, i) => `$${i + 1}`).join(', ')})`, Object.values(row));
    };
    await add('second@example.test');
    await add('limited@example.test', { staff_role_id: role.role_id });
    await add('left@example.test', { is_archived: true });
    await add('unproven@example.test', { is_verified: false });
    await t.pool().query("UPDATE users SET is_archived = true WHERE email = $1 OR email = 'second@example.test'", [ADMIN]);
    await worker.sweep();
    expect([sent(), await t.notices()]).toEqual([[], []]);
    await t.pool().query("UPDATE users SET is_archived = false WHERE email = $1 OR email = 'second@example.test'", [ADMIN]);
    await worker.sweep();
    expect(sent()).toEqual([`${ADMIN}, second@example.test: Your free trial has ended`]);
  });

  describe('a plan', () => {
    /** Once the trial is over, choosing a plan is paying for it. */
    const paid = async (choice) => { await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) }); const sub = await t.subscribe('admin', choice); await t.deliver(eventOf('checkout.session.completed', { mode: 'subscription', subscription: sub.id })); return sub; };

    it('chosen in the free trial: when the card is charged, then that it was, and the owner hears of both', async () => {
      const ends = trialEnd(new Date(), 12);
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      const sub = await t.subscribe('admin', { plan: 'medium', interval: 'month' });
      const about = (type) => t.deliver(eventOf(type, type.startsWith('invoice') ? { subscription: sub.id } : sub));
      await about('customer.subscription.created');
      const [toSchool] = mockSend.mock.calls.map(([m]) => m).filter((m) => m.to.includes(ADMIN));
      expect(toSchool.html).toContain(`your card will be charged $179, plus applicable taxes, on ${longDay(ends)}, and nothing before then`);
      expect(sent().sort()).toEqual([`${ADMIN}: Your plan is chosen`, `${OWNER}: Playground School chose a plan (first charge on ${longDay(ends)})`]);
      await about('customer.subscription.updated');
      await worker.sweep();
      expect(sent()).toEqual([]);

      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-0.1) });
      endTrial(sub);
      await about('customer.subscription.updated');
      expect(sent()).toEqual([]); // active, and nothing is paid yet
      charge(sub);
      await about('invoice.paid');
      expect(sent().sort()).toEqual([`${ADMIN}: Your plan is active`, `${OWNER}: Playground School paid`]);
    });

    it('that starts: thanks to the school, and news to the owner, once however many events there are', async () => {
      const sub = await paid({ plan: 'medium', interval: 'year' });
      const [toSchool] = mockSend.mock.calls.map(([m]) => m).filter((m) => m.to.includes(ADMIN));
      expect(toSchool.html).toMatch(/on the Medium plan, paid yearly\. It renews on \w+ \d+, \d{4}\./);
      expect(sent().sort()).toEqual([`${ADMIN}: Your plan is active`, `${OWNER}: Playground School paid`]);
      await t.deliver(eventOf('invoice.paid', { parent: { subscription_details: { subscription: sub.id } } }));
      await worker.sweep();
      expect(sent()).toEqual([]);
    });

    it('whose payment fails: by when to update the card; then read-only; and all of it again the next time', async () => {
      const sub = await paid({ plan: 'small', interval: 'month' });
      sent();
      const fail = async () => { sub.status = 'past_due'; await t.deliver(eventOf('invoice.payment_failed', { subscription: sub.id })); await t.deliver(eventOf('customer.subscription.updated', sub)); };
      await fail();
      expect(html()).toMatch(/Update your card by \w+ \d+, \d{4} to keep working/);
      expect(sent()).toEqual([`${ADMIN}: We couldn't take your payment`]);
      await t.setSchool(SCHOOL, { past_due_since: inDays(-8), trial_ends_at: inDays(-60) });
      await worker.sweep();
      const [m] = mockSend.mock.calls.map(([x]) => x).filter((x) => x.to.includes(ADMIN));
      expect(m.html).toContain('Update your card and everything works again');
      expect(sent().sort()).toEqual([`${ADMIN}: Playground School is now read-only`, `${OWNER}: Playground School is now read-only`]);

      sub.status = 'active';
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect(sent()).toEqual([]);
      await fail();
      expect(sent()).toEqual([`${ADMIN}: We couldn't take your payment`]);
    });

    it('that is cancelled: the owner is told once, when it is asked for', async () => {
      const sub = await paid({ plan: 'small', interval: 'month' });
      sent();
      sub.cancel_at = sub.items.data[0].current_period_end;
      await t.deliver(eventOf('customer.subscription.updated', sub));
      expect(sent()).toEqual([`${OWNER}: Playground School cancelled its plan`]);
      sub.status = 'canceled';
      await t.deliver(eventOf('customer.subscription.deleted', sub));
      expect(sent()).toEqual([]);
    });

    it('that the school outgrew: the owner is told once, and nothing is blocked', async () => {
      const { rows: [{ id }] } = await t.pool().query('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
      await t.pool().query("INSERT INTO students (name, grade, school, school_year_id) SELECT 'Test Student ' || n, '5', $1, $2 FROM generate_series(1, 50) n", [SCHOOL, id]);
      await paid({ plan: 'small', interval: 'month' });
      expect(sent().sort()).toEqual([`${ADMIN}: Your plan is active`, `${OWNER}: Playground School outgrew its plan`, `${OWNER}: Playground School paid`]);
      await worker.sweep();
      expect(sent()).toEqual([]);
      expect((await t.as('admin', 'post', '/api/students').send({ name: 'Test Student', grade: '5' })).status).toBe(201);
    });
  });

  it('never about a founder, exempt or suspended school', async () => {
    await t.setSchool(FOUNDER, { trial_ends_at: inDays(-60), subscription_status: 'unpaid', stripe_subscription_id: 'sub_9' });
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60), status: 'suspended' });
    await worker.sweep();
    for (const code of [FOUNDER, SCHOOL, OTHER, 'NOSUCHSCHOOL']) await sendDueNotices(code);
    expect([sent(), await t.notices()]).toEqual([[], []]);
  });

  describe('the worker', () => {
    beforeEach(() => t.setSchool(SCHOOL, { trial_ends_at: endsIn(-1) }));
    const at = (time) => new Date(`2027-01-20T${time}-05:00`);

    it('runs only where BILLING and BILLING_WORKER are both on', async () => {
      for (const [billing, own] of [[undefined, 'on'], ['on', undefined], ['on', 'true'], [undefined, undefined]]) {
        t.env('BILLING', billing); t.env('BILLING_WORKER', own);
        await worker.tick(at('10:00:00'));
        worker.startWorker();
      }
      t.env('BILLING', undefined);
      await sendDueNotices(SCHOOL);
      expect([sent(), await t.notices()]).toEqual([[], []]);
    });

    it('once a day, not before eight in the morning in Toronto', async () => {
      t.env('BILLING_WORKER', 'on');
      await worker.tick(at('07:59:00'));
      expect(await t.notices()).toEqual([]);
      await t.setSchool(SCHOOL, { trial_ends_at: new Date('2027-01-19T04:59:59.999Z') });
      await worker.tick(at('08:00:00'));
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
      await t.pool().query('DELETE FROM billing_notices');
      await worker.tick(at('15:00:00'));
      expect(sent()).toEqual([]);
      await worker.tick(new Date('2027-01-21T08:30:00-05:00'));
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
    });
  });

  describe('an event that never arrived', () => {
    it('a school that paid is not left read-only, nor told that it is', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-20) });
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await worker.sweep();
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'active', stripe_subscription_id: sub.id });
      expect(sent().sort()).toEqual([`${ADMIN}: Your plan is active`, `${OWNER}: Playground School paid`]);
    });

    it("a school whose first payment we never heard of loses its trial limits", async () => {
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-1) });
      endTrial(sub);
      await t.deliver(eventOf('customer.subscription.updated', sub));
      const { standingOf } = require('../../../services/schools/standing');
      expect(await standingOf(SCHOOL)).toMatchObject({ billing: 'active', onTrial: true });
      charge(sub); // and its event is lost
      await worker.sweep();
      expect(await standingOf(SCHOOL)).toMatchObject({ billing: 'active', onTrial: false });
    });

    it('a school that stopped paying does not go on for nothing', async () => {
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60), current_period_end: inDays(-2) });
      sub.status = 'canceled';
      sub.items.data[0].current_period_end = Math.floor(inDays(-2) / 1000);
      sent();
      await worker.sweep();
      expect((await t.as('admin', 'get', '/api/billing')).body.state).toBe('read_only');
      expect(sent()).toContain(`${ADMIN}: Playground School is now read-only`);
    });

    it("schools whose customer Stripe doesn't know are left as they are, and the owner is told once, not every day", async () => {
      // A key of another account, or the other mode, knows none of our customers.
      const row = (n) => ({ stripe_customer_id: `cus_elsewhere${n}`, stripe_subscription_id: `sub_elsewhere${n}`, subscription_status: 'active', plan: 'small', current_period_end: inDays(-1), trial_ends_at: inDays(-60), subscription_first_paid_at: inDays(-50) });
      await t.setSchool(SCHOOL, row(1));
      await t.setSchool(OTHER, { ...row(2), billing_exempt: false });
      for (const code of [SCHOOL, OTHER]) await sendDueNotices(code);
      sent();
      const was = [await t.school(SCHOOL), await t.school(OTHER)];
      const nextDay = () => t.pool().query('UPDATE owner_notices SET day = day - 1');
      const NOTICE = `${OWNER}: Stripe doesn't know the customers of 2 schools`;
      for (let day = 0; day < 3; day += 1) { await worker.sweep(); await nextDay(); }
      expect([await t.school(SCHOOL), await t.school(OTHER)]).toEqual(was);
      expect(sent()).toEqual([NOTICE]);

      // The right key again for a day, and then the wrong one: that is news.
      for (const [n, school] of [[1, SCHOOL], [2, OTHER]]) {
        t.stripe.customers.set(`cus_elsewhere${n}`, { id: `cus_elsewhere${n}`, object: 'customer', metadata: { school } });
        t.stripe.addSubscription(`cus_elsewhere${n}`, { school, id: `sub_elsewhere${n}` });
      }
      await worker.sweep();
      expect((await t.notices()).filter((k) => k.includes('unknown'))).toEqual([]);
      expect(sent()).toEqual([]);
      t.stripe.wrongAccount();
      for (const code of [SCHOOL, OTHER]) await t.setSchool(code, { current_period_end: inDays(-1) });
      await worker.sweep();
      expect(sent()).toEqual([NOTICE]);
    });

    it('a school whose customer was deleted in Stripe has no plan any more, and no key is in doubt', async () => {
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60), current_period_end: inDays(-1) });
      t.stripe.deleteCustomer(sub.customer); // and its event is lost
      sent();
      await worker.sweep();
      expect(await t.school(SCHOOL)).toMatchObject({ subscription_status: 'canceled' });
      expect(sent().filter((m) => m.includes("doesn't know"))).toEqual([]);
    });

    it('a year that is paid for, and cancelled: known the next morning, not in a year', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60) });
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'year' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      sent();
      Object.assign(sub, { status: 'canceled', ended_at: Math.floor(Date.now() / 1000), cancellation_details: { reason: 'payment_disputed' } }); // and its event is lost
      await worker.sweep();
      expect((await t.as('admin', 'get', '/api/billing')).body).toMatchObject({ state: 'read_only', plan: null });
      expect(sent()).toContain(`${ADMIN}: Playground School is now read-only`);
    });

    it('every school with a subscription is asked about each day, a suspended one too; one that never was a customer is not', async () => {
      await t.setSchool(OTHER, { billing_exempt: false, trial_ends_at: inDays(10) });
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      await t.deliver(eventOf('customer.subscription.created', sub));
      for (const status of ['active', 'suspended']) {
        await t.setSchool(SCHOOL, { status });
        const before = t.stripe.calls.length;
        await worker.sweep();
        const asked = t.stripe.calls.slice(before);
        expect([status, asked.map((c) => c.path)]).toEqual([status, ['/v1/subscriptions', `/v1/subscriptions/${sub.id}`]]);
      }
    });

    it('Stripe being away stops nothing', async () => {
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(-2), stripe_customer_id: t.stripe.addCustomer(SCHOOL) });
      t.stripe.intercept(() => { throw new Error('ECONNREFUSED'); });
      await worker.sweep();
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
    });
  });

  describe('a plan cancelled before its first charge', () => {
    const { addDays } = require('../../../services/staffCheckIn/clock');
    const SAID = (from) => `Your plan was cancelled before it started. You can choose one again from ${longDay(new Date(`${from}T17:00:00Z`))}, or undo the cancellation under Manage billing.`;
    const chosenAndCancelled = async (ends) => {
      await t.setSchool(SCHOOL, { trial_ends_at: ends });
      const sub = await t.subscribe('admin', { plan: 'small', interval: 'month' });
      sub.cancel_at = sub.trial_end;
      await t.deliver(eventOf('customer.subscription.updated', sub));
      return sub;
    };

    it('its emails about the trial say so, and never to choose a plan it can\'t choose yet', async () => {
      await chosenAndCancelled(endsIn(6));
      const mail = mockSend.mock.calls.map(([m]) => m).find((m) => m.subject === 'Your free trial ends in 6 days');
      expect(mail.html).toContain(SAID(addDays(torontoDay(new Date()), 7)));
      expect(mail.html).toContain('Manage billing</a>');
      expect(mail.html).not.toContain('Choose a plan');
      sent();
      // The trial is over, and Stripe has not told us that it closed the old one.
      const ended = endsIn(-1);
      await t.setSchool(SCHOOL, { trial_ends_at: ended, current_period_end: new Date(Math.floor(ended / 1000) * 1000) });
      await sendDueNotices(SCHOOL);
      expect(html()).toContain(SAID(torontoDay(new Date())));
      expect(html()).not.toContain('Choose a plan');
      expect(sent()).toEqual([`${ADMIN}: Your free trial has ended`]);
    });

    it('once it is ended the emails say to choose a plan again', async () => {
      await chosenAndCancelled(endsIn(12));
      expect((await t.as('admin', 'post', '/api/billing/start-over')).status).toBe(200);
      sent();
      await t.setSchool(SCHOOL, { trial_ends_at: endsIn(5) });
      await sendDueNotices(SCHOOL);
      expect(html()).toContain('Choose a plan');
      expect(html()).not.toContain('cancelled before it started');
    });
  });

  it('the days emails name are the last ones that work', async () => {
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-60), stripe_subscription_id: 'sub_1', subscription_status: 'past_due', past_due_since: inDays(-1), subscription_first_paid_at: inDays(-50), billing_first_paid_at: inDays(-50) });
    await sendDueNotices(SCHOOL);
    const { lastDay, readOnlyFrom } = (await t.as('admin', 'get', '/api/billing')).body;
    expect(html()).toContain(`Update your card by ${longDay(new Date(`${lastDay}T17:00:00Z`))} to keep working`);
    const { billingOf } = require('../../../services/billing/state');
    const { getSchoolBilling } = require('../../../services/billing/billing');
    const row = await getSchoolBilling(SCHOOL);
    const states = [-1, 0].map((ms) => billingOf(row, new Date(Date.parse(readOnlyFrom) + ms)).state);
    expect([states, torontoDay(new Date(Date.parse(readOnlyFrom) - 1))]).toEqual([['past_due', 'read_only'], lastDay]);
  });

  it('no email has an em dash, names Canada as where data stays, or shows what a school typed as markup', async () => {
    await t.pool().query("UPDATE schools SET name = 'A <b>bold</b> & Sons' WHERE school_code = $1", [SCHOOL]);
    for (const fields of [{ trial_ends_at: endsIn(3) }, { trial_ends_at: endsIn(-1) }, { trial_ends_at: endsIn(-9) }]) { await t.setSchool(SCHOOL, fields); await worker.sweep(); }
    await t.setSchool(SCHOOL, { stripe_subscription_id: 'sub_1', subscription_status: 'past_due', past_due_since: new Date(), plan: 'small', billing_interval: 'month' });
    await sendDueNotices(SCHOOL);
    await t.setSchool(SCHOOL, { subscription_status: 'active', cancel_at_period_end: true, current_period_end: inDays(20), subscription_first_paid_at: new Date() });
    await sendDueNotices(SCHOOL);
    await t.setSchool(SCHOOL, {
      stripe_subscription_id: 'sub_2', subscription_status: 'trialing', cancel_at_period_end: false, subscription_first_paid_at: null, trial_ends_at: endsIn(9),
      subscription_amount_cents: 17950, subscription_discount_note: '20% off for <b>bold</b> months',
    });
    await sendDueNotices(SCHOOL);
    const mails = mockSend.mock.calls.map(([m]) => m);
    expect(mails.map((m) => m.subject)).toEqual(expect.arrayContaining(['Your plan is chosen', 'Your plan is active', "We couldn't take your payment"]));
    expect(mails.length).toBeGreaterThanOrEqual(9);
    expect(mails.find((m) => m.subject === 'Your plan is chosen').html).toContain('$179.50 (20% off for &lt;b&gt;bold&lt;/b&gt; months)');
    for (const m of mails) {
      expect(m.html).not.toContain('<b>bold</b>');
      expect(m.subject + m.html).not.toMatch(/—|in Canada/);
    }
  });
});
