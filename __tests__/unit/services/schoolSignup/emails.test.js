const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
jest.mock('../../../../services/observe/alerts/ownerPush', () => ({ refresh: jest.fn(), send: jest.fn() }));

const db = require('../../../__mocks__/config/database');
const ownerPush = require('../../../../services/observe/alerts/ownerPush');
const { sendCode, sendAccountExists, sendWelcome, noticeOwner, noticeCap } = require('../../../../services/schoolSignup/emails');

const school = {
  code: 'MAPLEGROVE', name: 'Maple Grove Academy', sizeBand: '50_150', gradesOffered: ['JK', 'SK', '1', '2'],
};
const founder = { user_id: 'u1', email: 'founder@example.test', first_name: 'Test', last_name: 'Founder', google_sub: null, password_set_at: new Date() };
const withGoogle = { ...founder, google_sub: 'g-1', password_set_at: null };
const sent = () => mockSend.mock.calls[0][0];

describe('sign-up emails', () => {
  const env = { owners: process.env.PLATFORM_OWNER_EMAILS, url: process.env.FRONTEND_URL };
  beforeEach(() => {
    mockSend.mockResolvedValue({ data: { id: 'sent' }, error: null });
    ownerPush.send.mockResolvedValue({ sent: 0, devices: 0 });
    process.env.PLATFORM_OWNER_EMAILS = 'owner@example.test';
    process.env.FRONTEND_URL = 'https://schoolmule.test';
  });
  afterAll(() => {
    process.env.PLATFORM_OWNER_EMAILS = env.owners;
    process.env.FRONTEND_URL = env.url;
  });

  describe('the code', () => {
    it('is in the body, once, and never in the subject (subjects are logged)', async () => {
      await sendCode({ to: 'founder@example.test', code: '048213' });
      expect(mockSend).toHaveBeenCalledTimes(1);
      expect(sent()).toMatchObject({ to: 'founder@example.test', from: expect.stringMatching(/^"SchoolMule" <verify@/) });
      expect(sent().html.match(/048213/g)).toHaveLength(1);
      expect(sent().html).toMatch(/>048213</);
      expect(sent().html).toContain('10 minutes');
      expect(sent().subject).not.toMatch(/\d/);
    });

    it('a refused send reaches the caller, without the code', async () => {
      mockSend.mockResolvedValue({ data: null, error: { message: 'refused' } });
      const err = await sendCode({ to: 'founder@example.test', code: '048213' }).catch((e) => e);
      expect(err).toBeInstanceOf(Error);
      expect(JSON.stringify([err.message, err.stack, { ...err }])).not.toContain('048213');
    });
  });

  it('an address with an account is told so, with a way to sign in and no code', async () => {
    await sendAccountExists({ to: 'teacher@example.test' });
    expect(sent()).toMatchObject({ to: 'teacher@example.test', from: expect.stringMatching(/<verify@/) });
    expect(sent().html).toContain('https://schoolmule.test/login');
    expect(sent().html).toContain('https://schoolmule.test/forgot-password');
    expect(sent().html).not.toMatch(/>\s*\d{6}\s*</);
  });

  describe('welcome', () => {
    it('to a founder who used a code: what to do next, and that they sign in with the password they chose', async () => {
      await sendWelcome({ user: founder, school });
      const { to, subject, html } = sent();
      expect(to).toBe('founder@example.test');
      expect(subject).toBe('Maple Grove Academy is ready');
      expect(html).toContain('https://schoolmule.test/get-started');
      expect(html).toContain('Next time, sign in with founder@example.test and the password you chose.');
      expect(html).not.toMatch(/reset-password|Choose a password|Forgot password/);
      expect(db.query).not.toHaveBeenCalled();
      expect(html).toContain('href="https://schoolmule.test/signup/maplegrove"');
      expect(html).toContain('>schoolmule.test/signup/maplegrove</a>');
      for (const step of ['Add your students', 'Invite your staff', 'Share your sign-up page']) expect(html).toContain(step);
      expect(html.toLowerCase()).not.toContain('invited');
    });

    it('has whole addresses even where FRONTEND_URL is missing or ends in a slash', async () => {
      for (const [url, start] of [[undefined, 'https://schoolmule.ca/'], ['https://schoolmule.test/', 'https://schoolmule.test/']]) {
        if (url === undefined) delete process.env.FRONTEND_URL; else process.env.FRONTEND_URL = url;
        mockSend.mockClear();
        await sendWelcome({ user: withGoogle, school });
        expect(sent().html).toContain(`href="${start}get-started"`);
        expect(sent().html).toContain(`>${start.slice(8)}signup/maplegrove</a>`);
        expect(sent().html).not.toMatch(/href="(?!https:)/);
      }
    });

    it('to a founder who used Google: that, and not a word about a password they have not', async () => {
      await sendWelcome({ user: withGoogle, school });
      expect(sent().html).toContain('Next time, sign in with Continue with Google as founder@example.test.');
      expect(sent().html).not.toMatch(/password/i);
    });

    it('to one who used Google and chose a password too: both', async () => {
      await sendWelcome({ user: { ...withGoogle, password_set_at: new Date() }, school });
      expect(sent().html).toContain('Next time, sign in with Continue with Google, or with founder@example.test and the password you chose.');
    });

    it('prints a name as text, whatever is in it', async () => {
      await sendWelcome({ user: { ...withGoogle, first_name: '<b>Test' }, school: { ...school, name: '<img src=x> Academy' } });
      expect(sent().html).not.toContain('<img src=x>');
      expect(sent().html).not.toContain('<b>Test');
    });

    it('never throws', async () => {
      mockSend.mockRejectedValue(new Error('mail is down'));
      await expect(sendWelcome({ user: founder, school })).resolves.toBe(false);
      await expect(sendWelcome({ user: withGoogle, school })).resolves.toBe(false);
    });
  });

  describe('the notice to the owner', () => {
    // The claim answers a row when this notice may go out, and none when it may not.
    const claimed = (may = true) => db.query.mockResolvedValueOnce({ rows: may ? [{ kind: 'x' }] : [] });

    it('says who joined, by email and by push', async () => {
      claimed();
      await noticeOwner({ user: founder, school });
      const { to, subject, html } = sent();
      expect(to).toEqual(['owner@example.test']);
      expect(subject).toBe('New school: Maple Grove Academy');
      for (const fact of ['maplegrove', 'founder@example.test', '50 to 150', 'JK, SK, 1, 2']) expect(html).toContain(fact);
      expect(ownerPush.refresh).toHaveBeenCalledWith(expect.any(Number), { force: true });
      expect(ownerPush.send).toHaveBeenCalledWith(expect.objectContaining({ path: '/observe/schools', title: 'New school: Maple Grove Academy' }));
    });

    it('says where they heard of SchoolMule, when it is known', async () => {
      claimed();
      await noticeOwner({ user: founder, school, source: { heardFrom: 'search', cameFrom: 'ofis' } });
      for (const fact of ['Google or another search', 'from=ofis']) expect(sent().html).toContain(fact);
      claimed();
      await noticeOwner({ user: founder, school, source: { heardFrom: null, cameFrom: null } });
      expect(mockSend.mock.calls[1][0].html).not.toContain('Heard about us');
    });

    it('is claimed first, against 10 an hour, and says nothing when it is not given', async () => {
      claimed(false);
      await noticeOwner({ user: founder, school });
      expect(db.query).toHaveBeenCalledWith(expect.stringContaining('INSERT INTO owner_notices'), ['school:MAPLEGROVE', 10]);
      expect(mockSend).not.toHaveBeenCalled();
      expect(ownerPush.send).not.toHaveBeenCalled();
    });

    it("a day's limit reached: which one, what stops working, and what to change", async () => {
      claimed();
      await noticeCap('codes');
      expect(db.query).toHaveBeenCalledWith(expect.any(String), ['cap:codes', 10]);
      expect(sent()).toMatchObject({ to: ['owner@example.test'], subject: "Today's limit on sign-up codes is reached" });
      expect(sent().html).toContain('SELF_SERVE_MAX_CODES_PER_DAY');
      claimed();
      await noticeCap('schools');
      expect(mockSend.mock.calls[1][0].html).toContain('SELF_SERVE_MAX_SCHOOLS_PER_DAY');
      expect(ownerPush.send).toHaveBeenCalledTimes(2);
    });

    it('never throws, and a failed email does not stop the push', async () => {
      claimed();
      mockSend.mockRejectedValue(new Error('mail is down'));
      await noticeOwner({ user: founder, school });
      expect(ownerPush.send).toHaveBeenCalledTimes(1);
      db.query.mockRejectedValueOnce(new Error('database is down'));
      await expect(noticeOwner({ user: founder, school })).resolves.toBe(false);
    });
  });

  it('no email uses an em dash', async () => {
    db.query.mockResolvedValue({ rows: [{ token: 't', n: 1 }] });
    await sendCode({ to: 'a@example.test', code: '048213' });
    await sendAccountExists({ to: 'a@example.test' });
    await sendWelcome({ user: founder, school });
    await noticeOwner({ user: founder, school });
    await noticeCap('codes');
    await noticeCap('schools');
    expect(mockSend).toHaveBeenCalledTimes(6);
    for (const [payload] of mockSend.mock.calls) expect(payload.subject + payload.html).not.toContain('—');
  });
});
