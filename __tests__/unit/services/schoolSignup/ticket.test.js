const jwt = require('jsonwebtoken');
const { signTicket, readTicket } = require('../../../../services/schoolSignup/ticket');
const { hashCode } = require('../../../../services/schoolSignup/signups');
const { verifyEmailLoginToken } = require('../../../../utils/emailLoginLink');
const verifyUser = require('../../../../middleware/verifyUserMiddleware');

const SID = '7d9f1c1e-0000-4000-8000-000000000001';
const claims = { sid: SID, email: 'founder@example.test' };

/** What verifyUser does with a bearer token: the status it refuses with, or 'next'. */
const asBearer = (token, guard = verifyUser) => {
  let outcome = null;
  const res = { status: (code) => ({ json: () => { outcome = code; } }) };
  guard({ headers: { authorization: `Bearer ${token}` }, method: 'GET', originalUrl: '/api/classes', url: '/api/classes' }, res, () => { outcome = 'next'; });
  return outcome;
};

describe('sign-up ticket', () => {
  const secret = process.env.JWT_SECRET;
  beforeEach(() => { process.env.JWT_SECRET = 'test-secret'; });
  afterAll(() => { process.env.JWT_SECRET = secret; });

  it('carries the sign-up and its proved address, and nothing else', () => {
    const ticket = signTicket(claims);
    expect(readTicket(ticket)).toEqual(claims);
    expect(Object.keys(jwt.decode(ticket)).sort()).toEqual(['email', 'exp', 'iat', 'sid']);
  });

  it('lasts an hour', () => {
    const ticket = signTicket(claims);
    const { iat, exp } = jwt.decode(ticket);
    expect(exp - iat).toBe(60 * 60);
    const clock = jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61 * 60 * 1000);
    try {
      expect(readTicket(ticket)).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('is never a session: verifyUser refuses it, on both its guards', () => {
    const ticket = signTicket(claims);
    expect(asBearer(ticket)).toBe(401);
    expect(asBearer(ticket, verifyUser.tokenOnly)).toBe(401);
  });

  it('a session token is never a ticket, nor is any other token of ours', () => {
    const session = jwt.sign({ ...claims, userId: 'u1', role: 'ADMIN', isVerified: true, isVerifiedSchool: true }, 'test-secret');
    expect(asBearer(session)).toBe('next');
    expect(readTicket(session)).toBeNull();
    expect(() => verifyEmailLoginToken(signTicket(claims))).toThrow();
  });

  it('reads nothing from a forged, unsigned or malformed one', () => {
    const none = jwt.sign(claims, '', { algorithm: 'none' });
    const [head, , signature] = signTicket(claims).split('.');
    const altered = [head, Buffer.from(JSON.stringify({ ...claims, email: 'other@example.test' })).toString('base64url'), signature].join('.');
    for (const bad of [none, altered, 'x', '', null, undefined, 42, {}, ['a']]) expect(readTicket(bad)).toBeNull();
  });

  it('neither a ticket nor a code hash is made without the server secret', () => {
    delete process.env.JWT_SECRET;
    expect(() => signTicket(claims)).toThrow('JWT_SECRET');
    expect(() => hashCode(SID, '123456')).toThrow('JWT_SECRET');
  });
});

describe('hashCode', () => {
  it('is the same for the same code, and tied to the sign-up and the server secret', () => {
    const secret = process.env.JWT_SECRET;
    const hash = hashCode(SID, '048213');
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
    expect(hashCode(SID, '048213')).toBe(hash);
    expect(hashCode(SID, '048214')).not.toBe(hash);
    expect(hashCode('7d9f1c1e-0000-4000-8000-000000000002', '048213')).not.toBe(hash);
    process.env.JWT_SECRET = 'another-secret';
    try {
      expect(hashCode(SID, '048213')).not.toBe(hash);
    } finally {
      process.env.JWT_SECRET = secret;
    }
  });
});
