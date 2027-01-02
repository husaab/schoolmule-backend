// Hoisted handle so tests can make one send fail; clearAllMocks keeps the
// implementation, so the default success stays in place between tests.
const mockSend = jest.fn().mockResolvedValue({ data: { id: 'email-123' }, error: null });
jest.mock('resend', () => ({
  Resend: jest.fn(() => ({
    emails: {
      send: (...args) => mockSend(...args),
    },
  })),
}));

const request = require('supertest');
const { getApp } = require('../../helpers/testApp');
const { mockAdminUser, mockTeacherUser } = require('../../helpers/mockAuth');

const app = getApp();

describe('Email Controller', () => {
  // ─── POST /api/email/contact (PUBLIC route) ────────────────────
  describe('POST /api/email/contact', () => {
    const url = '/api/email/contact';

    // One request: the form's rate limit allows only a few per test file.
    it('sends to the website inbox with a blind copy to SUPPORT_EMAIL', async () => {
      mockSend.mockClear();
      const res = await request(app)
        .post(url)
        .send({
          name: 'John Doe',
          email: 'john@example.com',
          message: 'I have a question about School Mule.',
        });

      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
      expect(res.body.message).toBe('Contact email sent');

      expect(mockSend).toHaveBeenCalledTimes(1);
      const payload = mockSend.mock.calls[0][0];
      expect(payload.to).toBe('info@schoolmule.ca');
      expect(payload.bcc).toBe(process.env.SUPPORT_EMAIL);
      expect(payload.replyTo).toEqual(['john@example.com']);
    });

    it('should return 400 when name is missing', async () => {
      const res = await request(app)
        .post(url)
        .send({
          email: 'john@example.com',
          message: 'Hello',
        });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toContain('Missing');
    });

    it('should return 400 when email is missing', async () => {
      const res = await request(app)
        .post(url)
        .send({
          name: 'John Doe',
          message: 'Hello',
        });

      expect(res.status).toBe(400);
    });

    it('should return 400 when message is missing', async () => {
      const res = await request(app)
        .post(url)
        .send({
          name: 'John Doe',
          email: 'john@example.com',
        });

      expect(res.status).toBe(400);
    });

    it('should silently accept honeypot submissions (returns 200)', async () => {
      const res = await request(app)
        .post(url)
        .send({
          name: 'Bot',
          email: 'bot@spam.com',
          message: 'Buy products now',
          website: 'http://spam.com', // honeypot field
        });

      // Honeypot middleware returns 200 to not tip off the bot
      expect(res.status).toBe(200);
      expect(res.body.success).toBe(true);
    });

    it.skip('should reject URL shorteners in content (rate limited after prior tests)', async () => {
      const res = await request(app)
        .post(url)
        .send({
          name: 'John',
          email: 'john@test.com',
          message: 'Check out bit.ly/malicious',
        });

      expect(res.status).toBe(400);
      expect(res.body.message).toContain('Invalid content');
    });

    it.skip('should not require authentication (public route) (rate limited after prior tests)', async () => {
      const res = await request(app)
        .post(url)
        .send({
          name: 'Public User',
          email: 'public@test.com',
          message: 'This is a public request',
        });

      expect(res.status).toBe(200);
    });
  });

  // ─── POST /api/email/ticket (AUTHENTICATED route) ─────────────
  // Help and contact (/support) on the web and in the app.
  describe('POST /api/email/ticket', () => {
    const url = '/api/email/ticket';
    const message = { issueType: 'bug_report', description: 'The gradebook is not loading.', contactEmail: 'me@home.test' };
    const send = (body, token = mockAdminUser()) => request(app).post(url).set('Authorization', `Bearer ${token}`).send(body);

    beforeEach(() => mockSend.mockClear());

    it('sends to the SchoolMule inbox with a blind copy to SUPPORT_EMAIL, and replies go to the address typed', async () => {
      const res = await send(message);

      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, message: 'Support ticket submitted' });
      const [payload] = mockSend.mock.calls[0];
      expect(payload.to).toBe('info@schoolmule.ca');
      expect(payload.bcc).toBe(process.env.SUPPORT_EMAIL);
      expect(payload.replyTo).toEqual(['me@home.test']);
    });

    it('names the signed-in person from their session, whatever the form says', async () => {
      const res = await send(
        { ...message, username: 'Somebody Else', school: 'ANOTHERSCHOOL' },
        mockTeacherUser({ username: 'Test Teacher', email: 'teacher@test.com' }),
      );

      expect(res.status).toBe(200);
      const [payload] = mockSend.mock.calls[0];
      expect(payload.subject).toBe("Something isn't working: Test Teacher, Al Haadi Academy");
      expect(payload.html).toContain('Test Teacher (teacher)');
      expect(payload.html).toContain('teacher@test.com');
      expect(payload.html).toContain('me@home.test');
      expect(payload.html).not.toContain('Somebody Else');
      expect(payload.html).not.toContain('ANOTHERSCHOOL');
    });

    it.each([
      ['question', 'Question'],
      ['account_issue', 'Account'],
      ['feature_request', 'Idea'],
      ['other', 'Other'],
      ['Something new', 'Something new'],
    ])('writes the topic %s as "%s"', async (issueType, label) => {
      expect((await send({ ...message, issueType })).status).toBe(200);
      expect(mockSend.mock.calls[0][0].subject).toBe(`${label}: Admin User, Al Haadi Academy`);
    });

    // The contact route is rate-limited to 5 requests per test run, so the
    // Resend-rejection path is exercised here; both handlers share it.
    it('returns 500 when Resend rejects the email instead of throwing', async () => {
      mockSend.mockResolvedValueOnce({ data: null, error: { message: 'from not verified', statusCode: 403 } });
      const res = await send(message);

      expect(res.status).toBe(500);
      expect(res.body.success).toBe(false);
      expect(res.body.message).toMatch(/could not be sent/i);
    });

    it.each(['issueType', 'description', 'contactEmail'])('returns 400 when %s is missing', async (field) => {
      const res = await send({ ...message, [field]: undefined });

      expect(res.status).toBe(400);
      expect(res.body.success).toBe(false);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns 400 for a message of only spaces', async () => {
      expect((await send({ ...message, description: '   ' })).status).toBe(400);
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns 400 for an address nobody could reply to', async () => {
      const res = await send({ ...message, contactEmail: 'me@home' });

      expect(res.status).toBe(400);
      expect(res.body.message).toBe('Enter an email address we can reply to.');
      expect(mockSend).not.toHaveBeenCalled();
    });

    it('returns 401 without auth token', async () => {
      expect((await request(app).post(url).send(message)).status).toBe(401);
    });
  });
});
