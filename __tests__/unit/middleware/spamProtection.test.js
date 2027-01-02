jest.mock('../../../logger', () => ({
  info: jest.fn(),
  error: jest.fn(),
  warn: jest.fn(),
}));

const {
  signupLimiter,
  verificationEmailLimiter,
  passwordResetLimiter,
  contactFormLimiter,
  loginLimiter,
  loginAccountLimiter,
  qrCardLimiter,
  honeypotValidation,
  validateInput,
} = require('../../../middleware/spamProtection');

describe('spamProtection middleware', () => {
  describe('rate limiters are exported correctly', () => {
    it('exports signupLimiter as a function', () => {
      expect(typeof signupLimiter).toBe('function');
    });

    it('exports verificationEmailLimiter as a function', () => {
      expect(typeof verificationEmailLimiter).toBe('function');
    });

    it('exports passwordResetLimiter as a function', () => {
      expect(typeof passwordResetLimiter).toBe('function');
    });

    it('exports contactFormLimiter as a function', () => {
      expect(typeof contactFormLimiter).toBe('function');
    });

    it('exports loginLimiter as a function', () => {
      expect(typeof loginLimiter).toBe('function');
    });

    it('exports the per-account sign-in limiters as functions', () => {
      expect(typeof loginAccountLimiter).toBe('function');
      expect(typeof qrCardLimiter).toBe('function');
    });
  });

  describe('honeypotValidation', () => {
    let req, res, next;

    beforeEach(() => {
      req = { body: {}, ip: '127.0.0.1' };
      res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      next = jest.fn();
    });

    it('calls next() when honeypot fields are empty', () => {
      req.body = { name: 'John', message: 'Hello' };

      honeypotValidation(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns 200 (silent) when website honeypot is filled', () => {
      req.body = { name: 'Bot', message: 'Spam', website: 'http://spam.com' };

      honeypotValidation(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(res.json).toHaveBeenCalledWith({
        success: true,
        message: 'Request processed successfully',
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 200 (silent) when url honeypot is filled', () => {
      req.body = { name: 'Bot', url: 'http://spam.com' };

      honeypotValidation(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 200 (silent) when homepage honeypot is filled', () => {
      req.body = { name: 'Bot', homepage: 'http://spam.com' };

      honeypotValidation(req, res, next);

      expect(res.status).toHaveBeenCalledWith(200);
      expect(next).not.toHaveBeenCalled();
    });
  });

  describe('validateInput', () => {
    let req, res, next;

    beforeEach(() => {
      req = { body: {}, ip: '127.0.0.1' };
      res = {
        status: jest.fn().mockReturnThis(),
        json: jest.fn().mockReturnThis(),
      };
      next = jest.fn();
    });

    it('calls next() for clean input', () => {
      req.body = { name: 'John Doe', message: 'Hello, I need help.' };

      validateInput(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('returns 400 when name contains URL shortener', () => {
      req.body = { name: 'Check bit.ly/spam', message: 'Normal message' };

      validateInput(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(res.json).toHaveBeenCalledWith({
        success: false,
        message: 'Invalid content detected',
      });
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 400 when message contains URL shortener', () => {
      req.body = { name: 'John', message: 'Visit tinyurl.com/malware' };

      validateInput(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('returns 400 for excessive emojis in message', () => {
      req.body = { name: 'John', message: '😀😀😀😀😀😀' };

      validateInput(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('allows normal emoji usage (less than 5)', () => {
      req.body = { name: 'John', message: 'Great job! 👍🎉' };

      validateInput(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
    });

    // Unicode counts 0 to 9 as emoji, so a phone number once read as ten of them.
    it.each([
      'We have 120 students. Please call 416-555-0123.',
      'Grades 1, 2, 3, 4, 5 and 6, opening September 2027',
      'Our address is 1234 King St, M5V 1A1 #5',
    ])('allows numbers: %s', (message) => {
      req.body = { name: 'John', message };

      validateInput(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
      expect(res.status).not.toHaveBeenCalled();
    });

    it('allows a website whose name only ends like a URL shortener', () => {
      req.body = { name: 'John', message: 'Our site is www.schoolonthemount.com' };

      validateInput(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
    });

    it('still refuses t.co', () => {
      req.body = { name: 'John', message: 'Look: https://t.co/abc' };

      validateInput(req, res, next);

      expect(res.status).toHaveBeenCalledWith(400);
      expect(next).not.toHaveBeenCalled();
    });

    it('handles missing name and message gracefully', () => {
      req.body = {};

      validateInput(req, res, next);

      expect(next).toHaveBeenCalledTimes(1);
    });
  });
});
