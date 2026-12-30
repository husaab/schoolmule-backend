// A school that stopped paying, on the real routes: nothing can be changed,
// everything can still be read, and a school that was here before notices
// nothing. And with BILLING off, nobody notices anything.
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({ data: { id: 'sent' }, error: null }) } })) }));
const bcrypt = require('bcrypt');
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const db = require('../../../config/database');
const { billingSetup, PEOPLE, FOUNDER, SCHOOL, OTHER, inDays } = require('../../helpers/billingSetup');

describe('Integration: a read-only school', () => {
  const t = billingSetup();
  const REFUSED = {
    success: false, status: 'failed', code: 'SCHOOL_READ_ONLY',
    message: "Your school's plan has ended, so SchoolMule is read-only. An administrator can choose a plan to carry on.",
  };
  beforeEach(() => t.setSchool(SCHOOL, { trial_ends_at: inDays(-30) }));

  const addStudent = (who, name = 'Test Student') => t.as(who, 'post', '/api/students').send({ name, grade: '5' });
  const students = async (school) => (await t.pool().query('SELECT name FROM students_all WHERE school = $1', [school])).rows.length;

  it('can read, and not write', async () => {
    const res = await addStudent('admin');
    expect([res.status, res.body]).toEqual([402, REFUSED]);
    expect(await students(SCHOOL)).toBe(0);
    expect((await t.as('admin', 'get', '/api/students')).status).toBe(200);
    for (const [who, method, path] of [
      ['admin', 'put', '/api/schools/x'], ['admin', 'post', '/api/school-setup/dismiss'], ['admin', 'post', '/api/school-years'],
      ['teacher', 'post', '/api/attendance/general'], ['teacher', 'post', '/api/assistant/turns'], ['teacher', 'post', '/api/ai-usage/start'],
      ['parent', 'post', '/api/messaging/conversations'], ['parent', 'delete', '/api/messaging/conversations/x'], ['admin', 'patch', '/api/admin/users/x'],
    ]) {
      const refused = await t.as(who, method, path).send({});
      expect([who, method, path, refused.status, refused.body]).toEqual([who, method, path, 402, REFUSED]);
    }
    for (const [who, path] of [['admin', '/api/school-setup'], ['admin', '/api/school-years'], ['teacher', '/api/profile'], ['parent', '/api/messaging/conversations'], ['parent', '/api/school-years']]) {
      expect([who, path, (await t.as(who, 'get', path)).status]).toEqual([who, path, 200]);
    }
  });

  it('can still pay, look after its own account and ask for help', async () => {
    const mine = `/api/users/${PEOPLE.admin.userId}`;
    expect((await t.as('admin', 'post', '/api/billing/checkout').send({ plan: 'small', interval: 'month' })).status).toBe(200);
    expect((await t.as('admin', 'post', '/api/billing/portal')).status).toBe(200);
    expect((await t.as('admin', 'put', mine).send({ email: PEOPLE.admin.email, username: 'New Name', school: SCHOOL, role: 'ADMIN' })).status).toBe(200);
    expect((await t.as('admin', 'put', '/api/profile/phone').send({ phone: '' })).status).not.toBe(402);
    expect((await t.as('teacher', 'post', '/api/ai-usage/record').send({ feature: 'generate_comment', inputTokens: 5 })).status).not.toBe(402);
    expect((await t.as('teacher', 'post', '/api/email/ticket').send({ subject: 'Hi', description: 'Hello' })).status).not.toBe(402);
    // Not somebody else's account.
    expect((await t.as('admin', 'put', `/api/users/${PEOPLE.teacher.userId}`).send({ email: 'x@example.test', username: 'X Y', school: SCHOOL, role: 'TEACHER' })).status).toBe(402);
  });

  it('its people can sign in and out, and are told', async () => {
    await t.pool().query("UPDATE users SET password = $1, password_set_at = NOW() WHERE email = 'teacher@example.test'", [await bcrypt.hash('test-password-1', 4)]);
    const post = (path, body, token) => {
      const req = request(getApp()).post(path);
      return (token ? req.set('Authorization', `Bearer ${token}`) : req).send(body);
    };
    const signIn = await post('/api/auth/login', { email: 'teacher@example.test', password: 'test-password-1' });
    expect([signIn.status, signIn.body.data.schoolBilling]).toEqual([200, { state: 'read_only', daysLeft: null, until: null }]);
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
      { subscription_status: 'canceled', current_period_end: inDays(1) },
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
        schoolTrialEndsAt: row.trial_ends_at.toISOString(), schoolSetupOpen: true, schoolBilling: null,
      });
      expect(await extras('founderAdmin')).toEqual({
        schoolName: expect.any(String), schoolLogoUrl: null, hasPassword: false, schoolSlug: 'alhaadiacademy',
        schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null,
      });
      t.env('BILLING', 'on');
      expect(await extras('founderAdmin')).toEqual({
        schoolName: expect.any(String), schoolLogoUrl: null, hasPassword: false, schoolSlug: 'alhaadiacademy',
        schoolTrialEndsAt: null, schoolSetupOpen: false, schoolBilling: null,
      });
    });
  });
});
