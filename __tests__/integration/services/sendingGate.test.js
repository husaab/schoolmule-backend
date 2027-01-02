// The daily email cap and the suspend switch, on the four real email queues.
// Every test has a school that is not held beside the one that is: its emails
// must go out exactly as before. Made-up people and schools only.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
const mockPushes = jest.fn().mockResolvedValue([]);
jest.mock('../../../services/push/expoClient', () => ({
  ...jest.requireActual('../../../services/push/expoClient'), sendBatch: (...args) => mockPushes(...args),
}));
// A few outbox kinds with a plain email, so the queue is what is tested.
const mockPlain = {
  build: async (job, siblings) => ({
    message: { to: [job.recipient_email], subject: [job, ...siblings].map((j) => j.payload.title).join(' + '), html: 'Hello' },
  }),
};
jest.mock('../../../services/bells/alertEmail', () => ({ ...jest.requireActual('../../../services/bells/alertEmail'), bellAlertHandler: mockPlain }));
jest.mock('../../../services/payments/emails', () => ({
  ...jest.requireActual('../../../services/payments/emails'), receiptHandler: mockPlain, refundHandler: mockPlain, requestHandler: mockPlain,
}));
jest.mock('../../../services/shop/orderEmails', () => ({
  ...jest.requireActual('../../../services/shop/orderEmails'), receivedHandler: mockPlain, readyHandler: mockPlain,
}));

const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const db = require('../../../config/database');
const outbox = require('../../../services/email/outbox');
const notifier = require('../../../services/messageNotifier');
const classroom = require('../../../services/classroom/classroomNotifier');
const { setSchoolStatus } = require('../../../services/schools/schools');
const standing = require('../../../services/schools/standing');
const { heldSchools, noteSent, forgetNotices } = require('../../../services/email/sendingGate');
const { extendTrial, setExempt } = require('../../../services/billing/ownerActions');
const { lookAt, settled } = require('../../../services/billing/events');

const OWNER = 'owner@example.test';
const FOUNDER = 'ALHAADIACADEMY'; // made by SchoolMule's owner, like every school before sign-up opened
const TRIAL = 'PLAYGROUND'; // made itself, on a trial

describe('the email queues and the sending gate', () => {
  let pool;
  const people = {}; // school -> { teacherId, parentId, studentUserId, studentId, classId, yearId }
  const env = { ...process.env };
  const KEYS = ['PLATFORM_OWNER_EMAILS', 'ALERT_EMAILS', 'SELF_SERVE_DAILY_EMAIL_CAP', 'BILLING'];

  beforeAll(() => { getApp(); pool = getTestPool(); });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => KEYS.forEach((k) => { if (env[k] === undefined) delete process.env[k]; else process.env[k] = env[k]; }));

  const one = async (sql, params) => Object.values((await pool.query(sql, params)).rows[0])[0];
  const addSchool = async (school) => {
    const user = (name, role) => one(
      `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, 'Test Person', 'hashed', 'Test', 'Person', $2, $3, true, true) RETURNING user_id`, [`${name}.${school.toLowerCase()}@example.test`, school, role]);
    const yearId = await one('SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [school]);
    const [teacherId, parentId, studentUserId] = [await user('teacher', 'TEACHER'), await user('parent', 'PARENT'), await user('student', 'STUDENT')];
    const classId = await one(
      `INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id) VALUES ($1, '5', 'Science', 'Test Person', $2, $3) RETURNING class_id`,
      [school, teacherId, yearId]);
    const studentId = await one("INSERT INTO students (name, grade, school, school_year_id) VALUES ('Test Student', '5', $1, $2) RETURNING student_id", [school, yearId]);
    await pool.query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2)', [classId, studentId]);
    await pool.query(
      `INSERT INTO parent_students (parent_id, student_id, parent_name, parent_email, relation, school) VALUES ($1, $2, 'Test Person', $3, 'Mother', $4)`,
      [parentId, studentId, `parent.${school.toLowerCase()}@example.test`, school]);
    await pool.query('INSERT INTO student_account_links (user_id, student_id, school_year_id) VALUES ($1, $2, $3)', [studentUserId, studentId, yearId]);
    await pool.query('INSERT INTO student_accounts (user_id, school, consent_at) VALUES ($1, $2, NOW())', [studentUserId, school]);
    await pool.query('INSERT INTO school_classroom_settings (school, enabled) VALUES ($1, true)', [school]);
    people[school] = { teacherId, parentId, studentUserId, studentId, classId, yearId };
  };

  beforeEach(async () => {
    KEYS.forEach((k) => delete process.env[k]);
    process.env.PLATFORM_OWNER_EMAILS = OWNER;
    ownerMail.length = 0;
    mockSend.mockReset().mockImplementation(async (m) => {
      if ([].concat(m.to).includes(OWNER)) ownerMail.push(m);
      return { data: { id: 'sent' }, error: null };
    });
    classroom.resetScheduleState();
    outbox.resetOutboxState();
    forgetNotices();
    await pool.query(
      `INSERT INTO schools (school_code, name, origin, trial_ends_at) VALUES ($1, 'Maple Grove Academy', 'self_serve', NOW() + interval '20 days')`, [TRIAL]);
    await addSchool(FOUNDER);
    await addSchool(TRIAL);
  });

  const outboxRow = (school, title, fields = {}) => ({
    kind: 'bell_device_alert', school, recipientEmail: `office.${school.toLowerCase()}@example.test`, subjectType: 'test', dedupeKey: title, payload: { title }, ...fields,
  });

  // Each queue: put one email in it for a school, due now; send what is due.
  const QUEUES = {
    email_outbox: {
      add: (school, title) => outbox.enqueue(db, [outboxRow(school, title)]),
      drain: () => outbox.drainOutbox({ pauseMs: 0 }),
    },
    message_email_jobs: {
      add: async (school, title) => {
        const { teacherId, parentId, studentId, classId } = people[school];
        const conversationId = await one(
          'INSERT INTO conversations (school, student_id, class_id, title, created_by) VALUES ($1, $2, $3, $4, $5) RETURNING conversation_id',
          [school, studentId, classId, title, teacherId]);
        await pool.query("INSERT INTO messages (conversation_id, sender_id, sender_role, body) VALUES ($1, $2, 'TEACHER', 'Hello')", [conversationId, teacherId]);
        await pool.query("INSERT INTO message_email_jobs (conversation_id, recipient_id, school, send_after) VALUES ($1, $2, $3, NOW() - interval '1 second')",
          [conversationId, parentId, school]);
      },
      drain: () => notifier.drainAll(),
    },
    announcement_email_jobs: {
      add: async (school, title) => {
        const { teacherId, parentId, yearId } = people[school];
        const announcementId = await one(
          `INSERT INTO announcements (school, school_year_id, scope, title, body, author_id, author_role) VALUES ($1, $2, 'school', $3, 'Hello', $4, 'TEACHER') RETURNING announcement_id`,
          [school, yearId, title, teacherId]);
        await pool.query(
          `INSERT INTO announcement_email_jobs (announcement_id, recipient_id, recipient_email, kind, school, send_after)
           VALUES ($1, $2, $3, 'account', $4, NOW() - interval '1 second')`, [announcementId, parentId, `parent.${school.toLowerCase()}@example.test`, school]);
      },
      drain: () => notifier.drainAnnouncements(),
    },
    classroom_email_jobs: {
      add: async (school, title) => {
        const { teacherId, studentUserId, studentId, classId } = people[school];
        const itemId = await one("INSERT INTO classwork_items (class_id, kind, title, created_by, posted_at) VALUES ($1, 'material', $2, $3, NOW()) RETURNING item_id",
          [classId, title, teacherId]);
        await pool.query(
          `INSERT INTO classroom_email_jobs (kind, digest_key, recipient_id, recipient_email, school, payload, send_after)
           VALUES ('new_work', $1, $2, $3, $4, $5, NOW() - interval '1 second')`,
          [`item:${itemId}`, studentUserId, `student.${school.toLowerCase()}@example.test`, school, { itemId, studentId }]);
      },
      drain: () => classroom.drainClassroomJobs(),
    },
  };

  // The drains don't wait for the owner's notice, so its email is collected apart from theirs.
  const ownerMail = [];
  const toOwner = async (n) => {
    for (let i = 0; i < 40 && ownerMail.length < n; i += 1) await new Promise((resolve) => setTimeout(resolve, 50));
    if (!n) await new Promise((resolve) => setTimeout(resolve, 300));
    return ownerMail.map((m) => m.subject);
  };
  /** The queued emails that went out since the last look, as the titles they were about. */
  const sent = (titles) => {
    const mails = mockSend.mock.calls.map(([m]) => m).filter((m) => ![].concat(m.to).includes(OWNER));
    mockSend.mockClear();
    return mails.map((m) => titles.find((t) => `${m.subject} ${m.html}`.includes(t)) ?? m.subject).sort();
  };
  const waiting = async (table, school) => (await pool.query(
    `SELECT status, attempts, last_error, send_after <= NOW() AS due FROM ${table} WHERE school = $1 AND status <> 'sent'`, [school])).rows;
  const counted = async () => (await pool.query('SELECT school, sent FROM school_email_daily ORDER BY school')).rows;
  const UNTOUCHED = { status: 'pending', attempts: 0, last_error: null, due: true };

  describe.each(Object.keys(QUEUES))('%s', (table) => {
    const { add, drain } = QUEUES[table];

    it("leaves a suspended school's email waiting and sends it once the school is resumed; the other school's goes out both times", async () => {
      const titles = ['Held one', 'Other one', 'Other two'];
      await add(TRIAL, 'Held one');
      await add(FOUNDER, 'Other one');
      await setSchoolStatus(TRIAL, { status: 'suspended' });
      await drain();
      expect(sent(titles)).toEqual(['Other one']);
      expect(await waiting(table, TRIAL)).toEqual([UNTOUCHED]);

      await setSchoolStatus(TRIAL, { status: 'active' });
      await add(FOUNDER, 'Other two');
      await drain();
      expect(sent(titles)).toEqual(['Held one', 'Other two']);
      expect(await waiting(table, TRIAL)).toEqual([]);
    });

    it("leaves a read-only school's email waiting and sends it once the school pays; the other school's goes out both times", async () => {
      process.env.BILLING = 'on';
      const titles = ['Held one', 'Other one', 'Other two'];
      await add(TRIAL, 'Held one');
      await add(FOUNDER, 'Other one');
      await pool.query("UPDATE schools SET trial_ends_at = NOW() - interval '30 days'"); // the founder school's row too
      standing.refresh();
      await drain();
      expect(sent(titles)).toEqual(['Other one']);
      expect(await waiting(table, TRIAL)).toEqual([UNTOUCHED]);

      await pool.query("UPDATE schools SET stripe_subscription_id = 'sub_1', subscription_status = 'active' WHERE school_code = $1", [TRIAL]);
      standing.refresh();
      await add(FOUNDER, 'Other two');
      await drain();
      expect(sent(titles)).toEqual(['Held one', 'Other two']);
      expect(await waiting(table, TRIAL)).toEqual([]);
    });

    it('holds nobody for its bill in the days of grace, nor at all while BILLING is off', async () => {
      const titles = ['In grace', 'Long over'];
      process.env.BILLING = 'on';
      await pool.query("UPDATE schools SET trial_ends_at = NOW() - interval '3 days' WHERE school_code = $1", [TRIAL]);
      standing.refresh();
      await add(TRIAL, 'In grace');
      await drain();
      expect(sent(titles)).toEqual(['In grace']);

      delete process.env.BILLING;
      await pool.query("UPDATE schools SET trial_ends_at = NOW() - interval '400 days' WHERE school_code = $1", [TRIAL]);
      standing.refresh();
      await add(TRIAL, 'Long over');
      await drain();
      expect(sent(titles)).toEqual(['Long over']);
      expect(await toOwner(0)).toEqual([]);
    });

    it("stops a trial school at its cap until tomorrow, tells the owner once, and sends all of a founder school's", async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '2';
      const titles = ['Trial one', 'Trial two', 'Trial three', 'Founder one', 'Founder two', 'Founder three'];
      for (const title of titles) await add(title.startsWith('Trial') ? TRIAL : FOUNDER, title);
      await drain();
      expect(await toOwner(1)).toEqual(["Maple Grove Academy reached today's email limit"]);
      const first = sent(titles);
      expect(first.filter((t) => t.startsWith('Founder'))).toEqual(['Founder one', 'Founder three', 'Founder two']);
      expect(first.filter((t) => t.startsWith('Trial'))).toHaveLength(2);
      expect(await waiting(table, TRIAL)).toEqual([UNTOUCHED]);
      expect(await counted()).toEqual([{ school: TRIAL, sent: 2 }]);

      await drain();
      expect(sent(titles)).toEqual([]); // still waiting

      await pool.query('UPDATE school_email_daily SET day = day - 1');
      await drain();
      expect(sent(titles)).toHaveLength(1);
      expect(await waiting(table, TRIAL)).toEqual([]);
      expect(await toOwner(0)).toHaveLength(1); // told once
    });

    it('sends everything when the gate cannot be read', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
      await add(TRIAL, 'Trial one');
      await add(FOUNDER, 'Founder one');
      const query = db.query.bind(db);
      jest.spyOn(db, 'query').mockImplementation((sql, ...rest) => (
        String(sql).startsWith('/* email:') ? Promise.reject(new Error('relation "school_email_daily" does not exist')) : query(sql, ...rest)));
      await drain();
      expect(sent(['Trial one', 'Founder one'])).toEqual(['Founder one', 'Trial one']);
      expect(await waiting(table, TRIAL)).toEqual([]);
    });
  });

  /** What Stripe answers about a subscription of the trial school that has just been paid for. */
  const paid = {
    retrieveSubscription: async (id) => ({
      id, status: 'active', metadata: { school: TRIAL }, customer: { id: 'cus_1', metadata: { school: TRIAL } }, discounts: [],
      items: { data: [{ current_period_start: Math.floor(Date.now() / 1000), current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
        price: { lookup_key: 'schoolmule_small_month', currency: 'cad', unit_amount: 7900, recurring: { interval: 'month', interval_count: 1 } } }] },
      latest_invoice: { status: 'paid', billing_reason: 'subscription_create' },
    }),
  };
  const suspend = () => setSchoolStatus(TRIAL, { status: 'suspended' });
  const endTrial = async () => {
    process.env.BILLING = 'on';
    await pool.query("UPDATE schools SET trial_ends_at = NOW() - interval '90 days' WHERE school_code = $1", [TRIAL]);
    standing.refresh();
  };
  const COMES_BACK = {
    'is resumed': [suspend, () => setSchoolStatus(TRIAL, { status: 'active' })],
    pays: [endTrial, async () => { await lookAt(paid, 'sub_1'); await settled(); }],
    'is given more days': [endTrial, () => extendTrial(TRIAL, 10)],
    'is let off paying': [endTrial, () => setExempt(TRIAL, true)],
  };

  describe.each(Object.keys(QUEUES))('%s, when a school comes back', (table) => {
    const { add, drain } = QUEUES[table];
    /** What was just put in, waiting since then. */
    const since = (school, ago) => pool.query(
      `UPDATE ${table} SET send_after = NOW() - $2::interval, created_at = NOW() - $2::interval WHERE school = $1 AND created_at > NOW() - interval '1 hour'`, [school, ago]);
    const TITLES = ['Too old', 'Still news', 'Next door'];

    it.each(Object.keys(COMES_BACK))('and %s: what waited over seven days goes to nobody, the rest goes out', async (way) => {
      const [hold, back] = COMES_BACK[way];
      await add(TRIAL, 'Too old');
      await since(TRIAL, '7 days 1 minute');
      await add(TRIAL, 'Still news');
      await since(TRIAL, '6 days 23 hours 59 minutes');
      await add(FOUNDER, 'Next door');
      await since(FOUNDER, '30 days');
      await hold();
      await pool.query(`UPDATE ${table} SET send_after = NOW() + interval '1 day' WHERE school = $1`, [FOUNDER]); // not yet
      await drain();
      expect(sent(TITLES)).toEqual([]);
      expect(await waiting(table, TRIAL)).toEqual([UNTOUCHED, UNTOUCHED]);

      await pool.query(`UPDATE ${table} SET send_after = NOW() - interval '30 days' WHERE school = $1`, [FOUNDER]);
      await back();
      await drain();
      expect(sent(TITLES)).toEqual(['Next door', 'Still news']);
      const { rows } = await pool.query(`SELECT status, attempts, ${table === 'email_outbox' ? 'skip_reason' : 'last_error'} AS why FROM ${table} WHERE school = $1 AND status <> 'sent'`, [TRIAL]);
      expect(rows).toEqual([{ status: 'skipped', attempts: 0, why: 'waited too long' }]);
    });
  });

  describe('receipts', () => {
    const KINDS = { payment_receipt: 'Receipt', payment_refund: 'Refund', shop_order_received: 'Order', payment_request: 'Please pay', shop_order_ready: 'Ready' };
    const TITLES = Object.values(KINDS);
    const RECEIPTS = ['Order', 'Receipt', 'Refund'];
    const addAll = (ago) => outbox.enqueue(db, Object.entries(KINDS).map(([kind, title]) => outboxRow(TRIAL, title, { kind })))
      .then(() => pool.query("UPDATE email_outbox SET send_after = NOW() - $1::interval, created_at = NOW() - $1::interval", [ago]));
    const drain = () => QUEUES.email_outbox.drain();

    it('go out at a read-only school, and nothing else does', async () => {
      await endTrial();
      await addAll('1 second');
      await drain();
      expect(sent(TITLES)).toEqual(RECEIPTS);
      expect(await waiting('email_outbox', TRIAL)).toEqual([UNTOUCHED, UNTOUCHED]);
    });

    it("wait at a suspended school, also one that is read-only too, and go out when it is resumed, however late", async () => {
      await endTrial();
      await suspend();
      await addAll('40 days');
      await drain();
      expect(sent(TITLES)).toEqual([]);
      await setSchoolStatus(TRIAL, { status: 'active' });
      await drain();
      expect(sent(TITLES)).toEqual(RECEIPTS);
      expect((await pool.query("SELECT kind FROM email_outbox WHERE status = 'skipped' ORDER BY kind")).rows.map((r) => r.kind)).toEqual(['payment_request', 'shop_order_ready']);
    });

    it('wait at a school that is at its cap for the day, read-only or not', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
      await endTrial();
      await addAll('1 second');
      await drain();
      expect(sent(TITLES)).toEqual([]);
    });
  });

  // One person can be on file at two schools, and some emails to them are put together.
  it("a held school's waiting email never holds back, or joins, another school's to the same address", async () => {
    const together = { recipientEmail: 'both@example.test', coalesceKey: 'same-day' };
    await outbox.enqueue(db, [outboxRow(TRIAL, 'Held', together)]);
    await outbox.enqueue(db, [outboxRow(FOUNDER, 'First', together)]);
    await outbox.enqueue(db, [outboxRow(FOUNDER, 'Second', together)]);
    await setSchoolStatus(TRIAL, { status: 'suspended' });
    await QUEUES.email_outbox.drain();
    expect(mockSend.mock.calls.map(([m]) => m.subject)).toEqual(['First + Second']);
    expect(await waiting('email_outbox', TRIAL)).toEqual([UNTOUCHED]);

    mockSend.mockClear();
    await setSchoolStatus(TRIAL, { status: 'active' });
    await QUEUES.email_outbox.drain();
    expect(mockSend.mock.calls.map(([m]) => m.subject)).toEqual(['Held']);
  });

  it("a missing-work alert never uses up a held school's alert to the same address", async () => {
    for (const school of [TRIAL, FOUNDER]) {
      await pool.query(
        `INSERT INTO classroom_email_jobs (kind, digest_key, recipient_id, recipient_email, school, send_after)
         VALUES ('missing_alert', $1, $2, 'both@example.test', $1::text::school, NOW() - interval '1 second')`, [school, people[FOUNDER].parentId]);
    }
    await setSchoolStatus(TRIAL, { status: 'suspended' });
    await QUEUES.classroom_email_jobs.drain();
    expect(await waiting('classroom_email_jobs', TRIAL)).toEqual([UNTOUCHED]);
    expect(await waiting('classroom_email_jobs', FOUNDER)).toEqual([expect.objectContaining({ status: 'skipped', attempts: 1 })]);
  });

  describe('what is counted', () => {
    const HELD = async () => heldSchools(db);

    it('a trial school, by the Toronto day; never a founder school, nor a self-made one whose trial was cleared', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '1';
      await noteSent(db, FOUNDER, 1000);
      expect([await counted(), await HELD()]).toEqual([[], []]);
      await noteSent(db, TRIAL);
      expect([await counted(), await HELD()]).toEqual([[{ school: TRIAL, sent: 1 }], [TRIAL]]);
      expect(await one("SELECT day = (NOW() AT TIME ZONE 'America/Toronto')::date FROM school_email_daily")).toBe(true);
      await pool.query('UPDATE schools SET trial_ends_at = NULL WHERE school_code = $1', [TRIAL]);
      expect(await HELD()).toEqual([]);
    });

    it('goes on after the trial ends: the limit is lifted by clearing the trial, not by waiting it out', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '1';
      await pool.query("UPDATE schools SET trial_ends_at = NOW() - interval '1 day' WHERE school_code = $1", [TRIAL]);
      await noteSent(db, TRIAL);
      expect(await HELD()).toEqual([TRIAL]);
    });

    it('is lifted when the school pays, or is let off', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '1';
      const set = async (change) => { await pool.query(`UPDATE schools SET ${change} WHERE school_code = $1`, [TRIAL]); standing.refresh(); };
      await noteSent(db, TRIAL, 5);
      expect(await HELD()).toEqual([TRIAL]);
      await set("stripe_subscription_id = 'sub_1', subscription_status = 'trialing', current_period_end = NOW() + interval '9 days'");
      expect(await HELD()).toEqual([TRIAL]); // a plan is chosen, and nothing paid yet
      await set("subscription_status = 'active', subscription_first_paid_at = NOW()");
      expect(await HELD()).toEqual([]);
      await noteSent(db, TRIAL);
      expect(await counted()).toEqual([{ school: TRIAL, sent: 5 }]);
      await set("stripe_subscription_id = NULL, subscription_status = NULL, billing_exempt = true");
      expect(await HELD()).toEqual([]);
    });

    it('several workers sending at once lose no count', async () => {
      await Promise.all(Array.from({ length: 10 }, () => noteSent(db, TRIAL)));
      expect(await counted()).toEqual([{ school: TRIAL, sent: 10 }]);
    });

    it('a founder school at any count is never held, even if a row says so', async () => {
      process.env.SELF_SERVE_DAILY_EMAIL_CAP = '1';
      await pool.query("INSERT INTO school_email_daily (school, day, sent) VALUES ($1, (NOW() AT TIME ZONE 'America/Toronto')::date, 100000)", [FOUNDER]);
      expect(await HELD()).toEqual([]);
    });
  });

  it('holds the school, and sends the rest, when the owner cannot be told', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
    mockSend.mockImplementation(async ({ to }) => { if ([].concat(to).includes(OWNER)) throw new Error('no mail'); return { data: { id: 'sent' }, error: null }; });
    mockPushes.mockRejectedValueOnce(new Error('no push'));
    await QUEUES.email_outbox.add(TRIAL, 'Trial one');
    await QUEUES.email_outbox.add(FOUNDER, 'Founder one');
    await QUEUES.email_outbox.drain();
    expect(sent(['Trial one', 'Founder one'])).toEqual(['Founder one']);
    expect(await waiting('email_outbox', TRIAL)).toEqual([UNTOUCHED]);
  });

  it("a notice past the hour's limit is dropped, not tried again before every email", async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
    await pool.query("INSERT INTO owner_notices (kind, day) SELECT 'school:TEST' || n, CURRENT_DATE FROM generate_series(1, 10) n");
    const query = jest.spyOn(db, 'query');
    for (let i = 0; i < 5; i += 1) await heldSchools(db);
    expect(await toOwner(0)).toEqual([]);
    expect(query.mock.calls.filter(([sql]) => sql.includes('INSERT INTO owner_notices'))).toHaveLength(1);
  });

  it('tells the owner once even when two servers find out together, or this one restarts', async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
    await heldSchools(db);
    forgetNotices();
    await heldSchools(db);
    expect(await toOwner(1)).toHaveLength(1);
    expect(await toOwner(0)).toHaveLength(1);
  });

  it("another school's email does not wait for a slow notice", async () => {
    process.env.SELF_SERVE_DAILY_EMAIL_CAP = '0';
    mockSend.mockImplementation(({ to }) => ([].concat(to).includes(OWNER) ? new Promise(() => {}) : Promise.resolve({ data: { id: 'sent' }, error: null })));
    await QUEUES.email_outbox.add(FOUNDER, 'Founder one');
    const began = Date.now();
    await QUEUES.email_outbox.drain();
    expect(Date.now() - began).toBeLessThan(3000);
    expect(sent(['Founder one'])).toEqual(['Founder one']);
  });
});
