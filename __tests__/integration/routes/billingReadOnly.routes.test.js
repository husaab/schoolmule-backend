// A school that stopped paying, on the real routes: nothing can be changed,
// everything can still be read, and a school that was here before notices
// nothing. And with BILLING off, nobody notices anything.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
const bcrypt = require('bcrypt');
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const db = require('../../../config/database');
const { billingSetup, PEOPLE, FOUNDER, SCHOOL, OTHER, inDays } = require('../../helpers/billingSetup');

describe('Integration: a read-only school', () => {
  const t = billingSetup();
  const REFUSED = {
    success: false, status: 'failed', code: 'SCHOOL_READ_ONLY',
    message: "SchoolMule is read-only for your school right now, so this wasn't saved.",
  };
  beforeEach(() => { mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null }); return t.setSchool(SCHOOL, { trial_ends_at: inDays(-30) }); });

  const addStudent = (who, name = 'Test Student') => t.as(who, 'post', '/api/students').send({ name, grade: '5' });
  const students = async (school) => (await t.pool().query('SELECT name FROM students_all WHERE school = $1', [school])).rows.length;

  it('can read, and not write', async () => {
    const res = await addStudent('admin');
    expect([res.status, res.body]).toEqual([402, REFUSED]);
    expect(await students(SCHOOL)).toBe(0);
    expect((await t.as('admin', 'get', '/api/students')).status).toBe(200);
    for (const [who, method, path] of [
      ['admin', 'put', '/api/schools/x'], ['admin', 'post', '/api/school-setup/dismiss'], ['admin', 'post', '/api/school-years'],
      ['teacher', 'post', '/api/attendance/general'], ['teacher', 'post', '/api/assistant/actions/x/apply'],
      ['parent', 'post', '/api/messaging/conversations'], ['parent', 'delete', '/api/messaging/conversations/x'], ['admin', 'patch', '/api/admin/users/x'],
    ]) {
      const refused = await t.as(who, method, path).send({});
      expect([who, method, path, refused.status, refused.body]).toEqual([who, method, path, 402, REFUSED]);
    }
    for (const [who, path] of [['admin', '/api/school-setup'], ['admin', '/api/school-years'], ['teacher', '/api/profile'], ['parent', '/api/messaging/conversations'], ['parent', '/api/school-years']]) {
      expect([who, path, (await t.as(who, 'get', path)).status]).toEqual([who, path, 200]);
    }
  });

  describe('what it already has', () => {
    const yearOf = async () => (await t.pool().query('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [SCHOOL])).rows[0].id;
    /** A Grade 2 student with a sign-in of their own. */
    const addStudentLogin = async () => {
      const year = await yearOf();
      const { rows: [{ student_id: studentId }] } = await t.pool().query(
        "INSERT INTO students (name, grade, school, school_year_id) VALUES ('Test Student', '2', $1, $2) RETURNING student_id", [SCHOOL, year]);
      const { rows: [{ user_id: userId }] } = await t.pool().query(
        `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
         VALUES ('student@example.test', 'Test Student', 'hashed', 'Test', 'Student', $1, 'STUDENT', true, true) RETURNING user_id`, [SCHOOL]);
      await t.pool().query('INSERT INTO student_accounts (user_id, school, consent_at) VALUES ($1, $2, NOW())', [userId, SCHOOL]);
      await t.pool().query('INSERT INTO student_account_links (user_id, student_id, school_year_id) VALUES ($1, $2, $3)', [userId, studentId, year]);
      await t.pool().query("INSERT INTO school_classroom_settings (school, enabled) VALUES ($1, true)", [SCHOOL]);
      return studentId;
    };

    it('keeps the sign-in cards it printed: a sheet would make new ones, and those in use would stop working', async () => {
      const studentId = await addStudentLogin();
      const { rows: [{ user_id: userId }] } = await t.pool().query('SELECT user_id FROM student_account_links WHERE student_id = $1', [studentId]);
      await t.pool().query("UPDATE student_accounts SET qr_secret_hash = 'in-use', qr_issued_at = NOW() WHERE user_id = $1", [userId]);
      for (const path of ['/api/admin/student-accounts/cards.pdf', '/api/admin/student-accounts/qr/void']) {
        const res = await t.as('admin', 'post', path).send({ studentIds: [studentId] });
        expect([path, res.status, res.body]).toEqual([path, 402, REFUSED]);
      }
      const { rows: [row] } = await t.pool().query('SELECT qr_secret_hash FROM student_accounts WHERE user_id = $1', [userId]);
      expect(row.qr_secret_hash).toBe('in-use');
    });

    it('can download a report it already has, and not make a new one', async () => {
      const studentId = await addStudentLogin();
      const filePath = `${SCHOOL}/Term 1/test_student_report_card.pdf`;
      await t.pool().query(
        "INSERT INTO report_cards (student_id, term, student_name, file_path, grade, school) VALUES ($1, 'Term 1', 'Test Student', $2, '2', $3)", [studentId, filePath, SCHOOL]);
      const supabase = require('../../__mocks__/config/supabaseClient');
      supabase._reset();
      const res = await t.as('admin', 'get', `/api/report-cards/signed-url?path=${encodeURIComponent(filePath)}`);
      expect(res.status).toBe(200);
      expect(res.body.url).toMatch(/^https:/);
      for (const [path, body] of [
        ['/api/report-cards/generate', { studentId, term: 'Term 1' }], ['/api/report-generation/runs', { studentIds: [studentId], term: 'Term 1' }],
      ]) expect([path, (await t.as('admin', 'post', path).send(body)).status]).toEqual([path, 402]);
    });
  });

  it('can still pay, look after its own account and ask for help', async () => {
    const mine = `/api/users/${PEOPLE.admin.userId}`;
    expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
    expect((await t.as('admin', 'put', mine).send({ email: PEOPLE.admin.email, username: 'New Name', school: SCHOOL, role: 'ADMIN' })).status).toBe(200);
    expect((await t.as('admin', 'put', '/api/profile/phone').send({ phone: '' })).status).not.toBe(402);
    expect((await t.as('teacher', 'post', '/api/ai-usage/record').send({ feature: 'generate_comment', inputTokens: 5 })).status).toBe(200);
    // Everybody there: the office may be away, and somebody else notices.
    for (const who of ['admin', 'teacher', 'parent']) {
      const res = await t.as(who, 'post', '/api/email/ticket').send({ issueType: 'account_issue', description: 'How do we pay?', contactEmail: 'office@example.test' });
      expect([who, res.status, res.body.success]).toEqual([who, 200, true]);
    }
    expect(mockSend.mock.calls.map(([m]) => [m.to, m.subject])).toEqual([1, 2, 3].map(() => ['info@schoolmule.ca', expect.stringMatching(/^Account: /)]));
    // Not somebody else's account.
    expect((await t.as('admin', 'put', `/api/users/${PEOPLE.teacher.userId}`).send({ email: 'x@example.test', username: 'X Y', school: SCHOOL, role: 'TEACHER' })).status).toBe(402);
  });

  it('can look at its tuition statements and the email a family would get, and send none', async () => {
    const REALM = '9130000000000001';
    const one = async (sql, values) => (await t.pool().query(sql, values)).rows[0];
    const { id: year } = await one('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [SCHOOL]);
    await one("INSERT INTO finance_qbo_connections (school, realm_id, company_name, refresh_token, status, backfill_completed_at, last_success_at, cdc_cursor) VALUES ($1, $2, 'Test School', 'enc', 'active', now(), now(), now())", [SCHOOL, REALM]);
    const { id: family } = await one("INSERT INTO families (school, school_year_id, name) VALUES ($1, $2, 'Test Family') RETURNING family_id AS id", [SCHOOL, year]);
    await one("INSERT INTO family_contacts (family_id, name, email, relation, is_primary, source) VALUES ($1, 'Test Parent', 'family@example.test', 'mother', true, 'roster')", [family]);
    await one("INSERT INTO qbo_customers (school, realm_id, qbo_id, display_name, emails, last_updated_time, raw) VALUES ($1, $2, '1', 'Test Family', '{}', now(), '{}'::jsonb)", [SCHOOL, REALM]);
    await one("INSERT INTO family_customer_links (school, family_id, school_year_id, qbo_customer_id, effective_from) VALUES ($1, $2, $3, '1', '2025-08-01')", [SCHOOL, family, year]);
    await one("INSERT INTO qbo_invoices (school, realm_id, qbo_id, doc_number, customer_qbo_id, txn_date, due_date, total_amt, balance, email_status, last_updated_time, kind_auto, raw) VALUES ($1, $2, '10', '100', '1', '2025-09-01', '2025-09-01', 450, 450, 'EmailSent', now(), 'parent', '{}'::jsonb)", [SCHOOL, REALM]);

    const period = { from: '2025-09', to: '2025-12' };
    const ask = (method, path, body = period) => t.as('admin', method, `/api/finance/statements${path}`).send(body);
    const list = await ask('post', '/preview');
    expect([list.status, list.body.data?.rows.map((r) => r.familyId)]).toEqual([200, [family]]);
    const email = await ask('post', `/families/${family}/email`);
    expect([email.status, email.body.data?.to]).toEqual([200, ['family@example.test']]);

    const families = [{ familyId: family, hash: list.body.data.rows[0].hash }];
    for (const [method, path, body] of [['post', '/send', { ...period, families }], ['post', `/families/${family}/test`], ['put', '/settings', { footerNote: 'x' }], ['post', '/settings/reset', {}]]) {
      const res = await ask(method, path, body);
      expect([path, res.status, res.body]).toEqual([path, 402, REFUSED]);
    }
    expect(mockSend).not.toHaveBeenCalled();
    expect((await t.pool().query("SELECT 1 FROM email_outbox WHERE school::text = $1", [SCHOOL])).rowCount).toBe(0);
  });

  it('spends no AI: not a comment, not Muley, not a voice, not a summary made for a parent', async () => {
    for (const [path, body] of [
      ['/api/ai-usage/start', { feature: 'generate_comment' }], ['/api/assistant/turns', { message: 'Hello' }], ['/api/assistant/transcribe', {}], ['/api/assistant/notice', {}],
    ]) {
      const res = await t.as('teacher', 'post', path).send(body);
      expect([path, res.status, res.body]).toEqual([path, 429, { success: false, status: 'failed', code: 'AI_LIMIT_SCHOOL_PAUSED', message: "AI features aren't available at your school right now." }]);
    }
    // The weekly summary is made on a GET, which the check above never sees.
    const aiUsage = require('../../../services/aiUsage');
    const verdict = await aiUsage.checkSchool(SCHOOL);
    expect(verdict).toEqual({ ok: false, code: 'AI_LIMIT_SCHOOL_PAUSED', message: "AI features aren't available at your school right now." });
    expect((await aiUsage.checkSchool(OTHER)).ok).toBe(true);
    expect((await aiUsage.checkSchool(FOUNDER)).ok).toBe(true);
  });

  it('answers what the apps send on their own as if it were done, and writes nothing', async () => {
    // On the school's network, where a school that can write would note it.
    const OFFICE_IP = '203.0.113.7';
    for (const school of [SCHOOL, OTHER]) await t.pool().query("INSERT INTO staff_check_in_networks (school, label, network_key, family) VALUES ($1, 'Office', $2, 'v4')", [school, OFFICE_IP]);
    const seenBy = (who) => t.as(who, 'post', '/api/staff-check-in/seen').set('X-Real-IP', OFFICE_IP);
    const seen = async () => (await t.pool().query('SELECT school::text AS school FROM staff_seen_days')).rows.map((r) => r.school);
    const shared = async (code) => (await t.pool().query('SELECT signup_link_shared_at AS at FROM schools WHERE school_code = $1', [code])).rows[0].at;
    expect((await seenBy('teacher')).body).toEqual({ status: 'success', data: null });
    const res = await t.as('admin', 'post', '/api/school-setup/shared');
    expect([res.status, res.body]).toEqual([200, { status: 'success', data: null }]);
    expect([await seen(), await shared(SCHOOL)]).toEqual([[], null]);
    // At a school that can write, both are kept.
    expect((await seenBy('otherAdmin')).status).toBe(200);
    expect(await seen()).toEqual([OTHER]);
    expect((await t.as('otherAdmin', 'post', '/api/school-setup/shared')).status).toBe(200);
    expect(await shared(OTHER)).toEqual(expect.any(Date));
    // Not a way past the check for anything beside them.
    for (const path of ['/api/staff-check-in/tap', '/api/school-setup/dismiss']) expect([path, (await t.as('admin', 'post', path).send({ action: 'in' })).status]).toEqual([path, 402]);
  });

  it("doesn't ask the staff to check in, which would be refused", async () => {
    const today = async (who) => (await t.as(who, 'get', '/api/staff-check-in/today')).body.data;
    expect(await today('teacher')).toMatchObject({ unavailable: true, canTapHere: false, date: expect.any(String) });
    expect(await today('otherAdmin')).toMatchObject({ unavailable: false, canTapHere: true });
    expect(await today('founderAdmin')).toMatchObject({ unavailable: false, canTapHere: true });
    t.env('BILLING', undefined);
    expect(await today('teacher')).toMatchObject({ unavailable: false, canTapHere: true });
  });

  it('takes in nobody new, though those routes stand ahead of the check', async () => {
    const { rows: [pending] } = await t.pool().query(
      `INSERT INTO users (email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ('pending@example.test', 'Test Person', '!', 'Test', 'Person', $1, 'TEACHER', true, false) RETURNING user_id`, [SCHOOL]);
    for (const path of ['/api/auth/approve-school', '/api/auth/resend-approval-email', '/api/auth/decline-school']) {
      const res = await t.as('admin', 'post', path).send({ userId: pending.user_id, email: 'pending@example.test', role: 'TEACHER' });
      expect([path, res.status, res.body]).toEqual([path, 402, REFUSED]);
    }
    const { rows } = await t.pool().query('SELECT is_verified_school FROM users WHERE user_id = $1', [pending.user_id]);
    expect(rows).toEqual([{ is_verified_school: false }]);
  });

  it('its people can sign in and out, and are told', async () => {
    await t.pool().query("UPDATE users SET password = $1, password_set_at = NOW() WHERE email = 'teacher@example.test'", [await bcrypt.hash('test-password-1', 4)]);
    const post = (path, body, token) => {
      const req = request(getApp()).post(path);
      return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
    };
    const signIn = await post('/api/auth/login', { email: 'teacher@example.test', password: 'test-password-1' });
    expect([signIn.status, signIn.body.data.schoolBilling]).toEqual([200, { ownerSet: false,
      state: 'read_only', daysLeft: null, until: null, lastDay: null, ending: false, firstChargeOn: null, readOnlyFrom: expect.any(String), cancelledBeforeStart: false, chooseAgainFrom: null,
    }]);
    const me = await request(getApp()).get('/api/auth/me').set('Authorization', `Bearer ${signIn.body.data.token}`);
    expect(JSON.stringify(me.body)).toContain('"schoolBilling":{"state":"read_only"');
    expect((await post('/api/auth/logout', {}, signIn.body.data.token)).status).toBe(200);
  });

  it('stops no other school, whatever is on its row', async () => {
    // As wrong as a row could be: a founder school is exempt before anything else is read.
    await t.setSchool(FOUNDER, { trial_ends_at: inDays(-500), stripe_subscription_id: 'sub_9', subscription_status: 'unpaid', past_due_since: inDays(-90) });
    expect((await addStudent('founderAdmin')).status).toBe(201);
    expect((await addStudent('otherAdmin')).status).toBe(201);
    expect([await students(FOUNDER), await students(OTHER)]).toEqual([1, 1]);
  });

  it('the days of grace, a late payment and an exemption leave everything working', async () => {
    for (const fields of [
      { trial_ends_at: inDays(-6) },
      { trial_ends_at: inDays(-90), stripe_subscription_id: 'sub_1', subscription_status: 'past_due', past_due_since: inDays(-6) },
      { subscription_status: 'canceled', current_period_end: inDays(1), subscription_first_paid_at: inDays(-40) },
      { subscription_status: null, stripe_subscription_id: null, billing_exempt: true },
    ]) {
      await t.setSchool(SCHOOL, fields);
      expect([fields, (await addStudent('admin')).status]).toEqual([fields, 201]);
    }
  });

  it('never stops the platform owner, at a school of their own that stopped paying', async () => {
    await t.pool().query('UPDATE users SET school = $1 WHERE email = $2', [SCHOOL, PEOPLE.owner.email]);
    require('../../../services/access/accessStore').invalidateAll();
    const owner = { school: SCHOOL };
    expect((await t.as('owner', 'post', '/api/students', owner).send({ name: 'Test Student', grade: '5' })).status).toBe(201);
    expect((await t.as('owner', 'post', `/api/observe/schools/${OTHER}/custom-price`, owner).send({ monthlyCents: 5000 })).status).toBe(200);
  });

  it('goes ahead when the standing cannot be read', async () => {
    const query = db.query.bind(db);
    jest.spyOn(db, 'query').mockImplementation((sql, ...rest) => (String(sql).includes('school:standing') ? Promise.reject(new Error('timeout')) : query(sql, ...rest)));
    expect((await addStudent('admin')).status).toBe(201);
  });

  it('asks the database for the standing once in many requests', async () => {
    const query = jest.spyOn(db, 'query');
    for (let i = 0; i < 4; i += 1) expect((await addStudent('admin')).status).toBe(402);
    expect(query.mock.calls.filter(([sql]) => String(sql).includes('school:standing'))).toHaveLength(1);
  });

  it('a suspended school is told it is suspended, not that it should pay', async () => {
    await t.setSchool(SCHOOL, { status: 'suspended' });
    require('../../../services/access/accessStore').invalidateAll();
    const res = await addStudent('admin');
    expect([res.status, res.body.code]).toEqual([403, 'SCHOOL_SUSPENDED']);
  });

  describe('with BILLING off', () => {
    beforeEach(() => t.env('BILLING', undefined));

    it('a school long past its trial works as it always did', async () => {
      const query = jest.spyOn(db, 'query');
      expect((await addStudent('admin')).status).toBe(201);
      expect(query.mock.calls.filter(([sql]) => String(sql).includes('school:standing'))).toHaveLength(0);
      expect(await students(SCHOOL)).toBe(1);
    });

    it('what a session says about the school is as before, with nothing about paying', async () => {
      const { sessionExtras } = require('../../../services/account/sessionExtras');
      const extras = (who) => sessionExtras({ user_id: PEOPLE[who].userId, school: PEOPLE[who].school });
      const { rows: [row] } = await t.pool().query('SELECT trial_ends_at FROM schools WHERE school_code = $1', [SCHOOL]);
      expect(await extras('admin')).toEqual({
        schoolName: 'Playground School', schoolLogoUrl: null, hasPassword: false, schoolSlug: 'playground',
        schoolTrialEndsAt: row.trial_ends_at.toISOString(), schoolSetupOpen: true, schoolBilling: null, highSchool: null, schoolReportWording: 'neutral',
      });
      expect(await extras('founderAdmin')).toEqual({
        schoolName: expect.any(String), schoolLogoUrl: null, hasPassword: false, schoolSlug: 'alhaadiacademy',
        schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null, highSchool: null, schoolReportWording: 'islamic',
      });
      t.env('BILLING', 'on');
      expect(await extras('founderAdmin')).toEqual({
        schoolName: expect.any(String), schoolLogoUrl: null, hasPassword: false, schoolSlug: 'alhaadiacademy',
        schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null, highSchool: null, schoolReportWording: 'islamic',
      });
    });
  });
});
