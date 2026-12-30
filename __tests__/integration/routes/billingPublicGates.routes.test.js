// A read-only school towards people who aren't signed in: it takes in nobody and
// nothing new, by any door, and says so without a word about plans or paying.
// Every other school's doors stay as they were.
const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../services/google/googleSignIn', () => ({
  ...jest.requireActual('../../../services/google/googleSignIn'), verifySignInCode: jest.fn(),
}));
jest.mock('../../../services/apple/appleSignIn', () => ({
  ...jest.requireActual('../../../services/apple/appleSignIn'), verifyIdentityToken: jest.fn(),
}));

const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const { verifySignInCode } = require('../../../services/google/googleSignIn');
const { verifyIdentityToken } = require('../../../services/apple/appleSignIn');
const charges = require('../../../services/payments/charges');
const { billingSetup, PEOPLE, SCHOOL, OTHER, FOUNDER, inDays } = require('../../helpers/billingSetup');

const CLOSED = { status: 403, code: 'SCHOOL_CLOSED', message: "This school isn't taking new sign-ups right now. Please contact the school." };
const ABOUT_PAYING = /\bplan\b|\bplans\b|price|pay\b|payment|billing|subscri|trial/i;

describe('Integration: a read-only school, from outside', () => {
  const t = billingSetup();
  beforeEach(() => mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null }));
  const call = (method, path, body) => { const req = request(getApp())[method](path); return body === undefined ? req : req.send(body); };
  const close = () => t.setSchool(SCHOOL, { trial_ends_at: inDays(-30) });
  const reopen = () => t.setSchool(SCHOOL, { trial_ends_at: inDays(20) });
  const answerOf = (res) => ({ status: res.status, code: res.body.code, message: res.body.message });

  it('takes no new accounts, by any way of signing up, and emails nobody about it', async () => {
    await close();
    const google = (n) => verifySignInCode.mockResolvedValue({ sub: `google-${n}`, email: `new${n}@example.test`, emailVerified: true, givenName: 'New', familyName: 'Person' });
    const apple = (n) => verifyIdentityToken.mockResolvedValue({ sub: `apple-${n}`, email: `new${n}@example.test`, emailVerified: true, privateEmail: false });
    const WAYS = {
      password: (school, n) => call('post', '/api/auth/register', { username: 'New Person', email: `new${n}@example.test`, password: 'test-password-1', school, role: 'PARENT' }),
      google: (school, n) => { google(n); return call('post', '/api/auth/google', { code: 'popup-code', intent: 'signup', school, role: 'PARENT' }); },
      apple: (school, n) => { apple(n); return call('post', '/api/auth/apple', { identityToken: 'x', nonce: 'y', intent: 'signup', school, role: 'PARENT' }); },
      student: (school, n) => call('post', '/api/auth/student-request', { school, firstName: 'New', lastName: 'Student', grade: '8', email: `new${n}@example.test` }),
    };
    const people = async () => (await t.pool().query("SELECT email FROM users WHERE email LIKE 'new%' UNION ALL SELECT email FROM student_account_requests ORDER BY 1")).rows.map((r) => r.email);
    for (const [n, way] of Object.keys(WAYS).entries()) {
      const res = await WAYS[way](SCHOOL, n);
      expect([way, answerOf(res)]).toEqual([way, CLOSED]);
      expect(JSON.stringify(res.body)).not.toMatch(ABOUT_PAYING);
    }
    expect(await people()).toEqual([]);
    expect(mockSend).not.toHaveBeenCalled();

    // The school next door, and the one that was here before, still do.
    for (const [n, way] of Object.keys(WAYS).entries()) {
      for (const [i, school] of [OTHER, FOUNDER].entries()) {
        const res = await WAYS[way](school, 10 + n * 2 + i);
        expect([way, school, res.status, res.body.code]).not.toEqual([way, school, 403, 'SCHOOL_CLOSED']);
      }
    }
    expect((await people()).length).toBeGreaterThanOrEqual(6);
  });

  it('is not found by a search, by its link or in the directory, until it can write again', async () => {
    await t.pool().query("UPDATE schools SET signup_listed = true, signup_position = 90 WHERE school_code = ANY($1::text[]::school[])", [[SCHOOL, OTHER, FOUNDER]]);
    const found = async () => ({
      directory: (await call('get', '/api/public/schools')).body.data.map((s) => s.code),
      search: (await call('get', '/api/public/schools/find?q=playground')).body.data.map((s) => s.code),
      link: (await call('get', '/api/public/schools/by-slug/playground')).status,
    });
    const before = await found();
    expect(before).toEqual({ directory: expect.arrayContaining([FOUNDER, SCHOOL, OTHER]), search: [SCHOOL], link: 200 });
    await close();
    expect(await found()).toEqual({ directory: before.directory.filter((c) => c !== SCHOOL), search: [], link: 404 });
    // With billing off, a school long past its trial is found as ever.
    t.env('BILLING', undefined);
    expect(await found()).toEqual(before);
    t.env('BILLING', 'on');
    await reopen();
    expect(await found()).toEqual(before);
  });

  it("takes no form, file or order: its public pages are down, and come back as they were", async () => {
    for (const [school, slug, who] of [[SCHOOL, 'play-ground', 'admin'], [OTHER, 'maple-grove', 'otherAdmin']]) {
      await t.pool().query('UPDATE schools SET slug = $2 WHERE school_code = $1', [school, slug]);
      await t.pool().query("INSERT INTO registration_forms (school, title, slug, status, created_by) VALUES ($1, 'Open house', 'open-house', 'published', $2)", [school, PEOPLE[who].userId]);
    }
    const CALLS = (slug) => [
      ['get', `/api/registration/public/${slug}/open-house`],
      ['get', `/api/shop/public/${slug}`],
      ['post', `/api/registration/public/${slug}/open-house/submit`, { answers: {} }],
      ['post', `/api/registration/public/${slug}/open-house/uploads`, { fieldId: 'x', fileName: 'a.pdf', sizeBytes: 1, mimeType: 'application/pdf' }],
      ['post', `/api/shop/public/${slug}/quote`, { items: [] }],
      ['post', `/api/shop/public/${slug}/orders`, { items: [] }],
    ];
    const statuses = (slug) => Promise.all(CALLS(slug).map(async ([method, path, body]) => (await call(method, path, body)).status));
    const submissions = async () => (await t.pool().query('SELECT count(*)::int AS n FROM registration_form_submissions')).rows[0].n;
    const [open, others] = [await statuses('play-ground'), await statuses('maple-grove')];
    expect(open.slice(0, 2)).toEqual([200, 200]);
    const sofar = await submissions();
    await close();
    for (const [method, path, body] of CALLS('play-ground')) {
      const res = await call(method, path, body);
      expect([path, res.status]).toEqual([path, 404]);
      expect(res.body.message).not.toMatch(ABOUT_PAYING);
    }
    expect(await submissions()).toBe(sofar);
    expect((await statuses('maple-grove')).slice(0, 2)).toEqual(others.slice(0, 2));
    await reopen();
    expect((await statuses('play-ground')).slice(0, 2)).toEqual([200, 200]);
  });

  it('takes no card payment: what is owed still reads, and a new payment is not started', async () => {
    jest.spyOn(charges, 'publicView').mockImplementation(async (token) => ({ row: { school: token === 'theirs' ? OTHER : SCHOOL, charge_id: '550e8400-e29b-41d4-a716-446655449999' }, view: {} }));
    const checkout = jest.spyOn(charges, 'openCheckout').mockResolvedValue({ url: 'https://checkout.example.test/x' });
    const pay = (token) => call('post', `/api/registration/public/payments/${token}/checkout`, {});
    expect((await pay('ours')).status).toBe(200);
    await close();
    const res = await pay('ours');
    expect([res.status, res.body.code]).toEqual([charges.notTakingCards().status, charges.notTakingCards().code]);
    expect(checkout).toHaveBeenCalledTimes(1);
    expect((await pay('theirs')).status).toBe(200);
  });
});
