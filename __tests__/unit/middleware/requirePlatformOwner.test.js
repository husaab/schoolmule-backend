const requirePlatformOwner = require('../../../middleware/requirePlatformOwner');
const db = require('../../__mocks__/config/database');
const { isPlatformOwner, ownerEmails } = requirePlatformOwner;

const OWNER_ID = '550e8400-e29b-41d4-a716-446655440020';
const FORGER_ID = '550e8400-e29b-41d4-a716-446655440021';
const ownerLookups = () => db.query.mock.calls.filter(([sql]) => sql.includes('/* access:owner */'));

const res = () => { const r = { status: jest.fn(() => r), json: jest.fn(() => r) }; return r; };

describe('requirePlatformOwner', () => {
  beforeEach(() => {
    process.env.PLATFORM_OWNER_EMAILS = ' Owner@Example.com, second@example.com ';
    requirePlatformOwner.forgetOwners?.();
  });
  afterEach(() => { delete process.env.PLATFORM_OWNER_EMAILS; });

  it('parses, trims and lowercases the allowlist', () => {
    expect(ownerEmails()).toEqual(['owner@example.com', 'second@example.com']);
  });
  it('matches case-insensitively', () => {
    expect(isPlatformOwner('OWNER@example.COM')).toBe(true);
    expect(isPlatformOwner('nobody@example.com')).toBe(false);
    expect(isPlatformOwner(null)).toBe(false);
  });
  it('is closed when the env var is empty', () => {
    process.env.PLATFORM_OWNER_EMAILS = '';
    expect(isPlatformOwner('owner@example.com')).toBe(false);
  });
  it('passes an owner', async () => {
    const next = jest.fn(); const r = res();
    await requirePlatformOwner({ user: { userId: OWNER_ID, email: 'owner@example.com', role: 'ADMIN' } }, r, next);
    expect(next).toHaveBeenCalled();
    expect(r.status).not.toHaveBeenCalled();
  });
  it('refuses a school admin with 403 and a bare message', async () => {
    const next = jest.fn(); const r = res();
    await requirePlatformOwner({ user: { userId: FORGER_ID, email: 'admin@school.com', role: 'ADMIN' } }, r, next);
    expect(next).not.toHaveBeenCalled();
    expect(r.status).toHaveBeenCalledWith(403);
    expect(r.json).toHaveBeenCalledWith({ status: 'failed', message: 'Forbidden' });
    expect(ownerLookups()).toHaveLength(0);
  });
  it('refuses an impersonation token even for the owner', async () => {
    const next = jest.fn(); const r = res();
    await requirePlatformOwner({ user: { userId: OWNER_ID, email: 'owner@example.com', impersonator: { userId: 'x' } } }, r, next);
    expect(r.status).toHaveBeenCalledWith(403);
  });
  it('refuses a missing user', async () => {
    const next = jest.fn(); const r = res();
    await requirePlatformOwner({}, r, next);
    expect(r.status).toHaveBeenCalledWith(403);
  });

  // users.email is unique only as typed, so two accounts can hold the owner's
  // address in different capitals. Only the one that had it first is the owner.
  describe('when another account holds the owner address in other capitals', () => {
    const forged = { userId: FORGER_ID, email: 'OWNER@example.com', role: 'TEACHER' };

    it('refuses the later account, whatever its token says, with the same bare 403', async () => {
      db.query.mockOwnerAccountResponseOnce({ rows: [{ holds: false }] });
      const next = jest.fn(); const r = res();
      await requirePlatformOwner({ user: forged }, r, next);
      expect(next).not.toHaveBeenCalled();
      expect(r.status).toHaveBeenCalledWith(403);
      expect(r.json).toHaveBeenCalledWith({ status: 'failed', message: 'Forbidden' });
      expect(ownerLookups()[0][1]).toEqual(['owner@example.com', FORGER_ID]);
    });

    it('refuses an address no account holds (the lookup answers null) and a token with no account', async () => {
      db.query.mockOwnerAccountResponseOnce({ rows: [{ holds: null }] });
      const next = jest.fn();
      await requirePlatformOwner({ user: forged }, res(), next);
      await requirePlatformOwner({ user: { email: 'owner@example.com', role: 'ADMIN' } }, res(), next);
      expect(next).not.toHaveBeenCalled();
    });

    it('asks once for a burst of requests, and never remembers a refusal', async () => {
      const next = jest.fn();
      const owner = { userId: OWNER_ID, email: 'owner@example.com', role: 'ADMIN' };
      await requirePlatformOwner({ user: owner }, res(), next);
      await requirePlatformOwner({ user: owner }, res(), next);
      expect(next).toHaveBeenCalledTimes(2);
      expect(ownerLookups()).toHaveLength(1);

      db.query.mockOwnerAccountResponseOnce({ rows: [{ holds: false }] });
      db.query.mockOwnerAccountResponseOnce({ rows: [{ holds: false }] });
      await requirePlatformOwner({ user: forged }, res(), next);
      await requirePlatformOwner({ user: forged }, res(), next);
      expect(next).toHaveBeenCalledTimes(2);
      expect(ownerLookups()).toHaveLength(3);
    });

    it('asks again after a few seconds', async () => {
      const now = jest.spyOn(Date, 'now').mockReturnValue(1_000_000);
      const next = jest.fn();
      const owner = { userId: OWNER_ID, email: 'owner@example.com', role: 'ADMIN' };
      await requirePlatformOwner({ user: owner }, res(), next);
      now.mockReturnValue(1_000_000 + 10_001);
      await requirePlatformOwner({ user: owner }, res(), next);
      now.mockRestore();
      expect(ownerLookups()).toHaveLength(2);
    });
  });
});
