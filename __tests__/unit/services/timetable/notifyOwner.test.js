// Unit: the owner's emails about the free timetable generator (new workspace,
// move request, wants more, daily cap). Resend is mocked; every name is made up.

const mockSend = jest.fn();
jest.mock('../../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));
jest.mock('../../../../logger', () => ({
  info: jest.fn(), warn: jest.fn(), error: jest.fn(), debug: jest.fn(), fatal: jest.fn(), trace: jest.fn(),
}));

const logger = require('../../../../logger');
const { notifyOwner, KINDS } = require('../../../../services/timetable/notifyOwner');

const WORKSPACE = {
  id: '00000000-0000-4000-8000-0000000000aa',
  email: 'test.teacher@example.test',
  school_name: 'Maple Grove Academy',
  person_name: 'Test Teacher',
  role: 'Principal',
  template: 'school',
  setup: { version: 1, groups: [{ id: 'g1', name: 'Secret Group Name' }] },
  token_hash: 'f'.repeat(64),
  created_ip: '203.0.113.5',
};

let savedOwners;
beforeAll(() => {
  savedOwners = process.env.PLATFORM_OWNER_EMAILS;
});
afterAll(() => {
  if (savedOwners === undefined) delete process.env.PLATFORM_OWNER_EMAILS;
  else process.env.PLATFORM_OWNER_EMAILS = savedOwners;
});
beforeEach(() => {
  process.env.PLATFORM_OWNER_EMAILS = 'owner.one@example.test, owner.two@example.test';
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  logger.error.mockClear();
  logger.warn.mockClear();
});

describe('notifyOwner', () => {
  it('knows the four kinds', () => {
    expect([...KINDS].sort()).toEqual(['daily_cap_reached', 'move_request', 'new_workspace', 'want_more']);
  });

  it('emails every platform owner with the school, person, role, email and template only', async () => {
    expect(await notifyOwner('new_workspace', WORKSPACE)).toBe(true);
    expect(mockSend).toHaveBeenCalledTimes(1);
    const [payload] = mockSend.mock.calls[0];
    expect(payload.to).toEqual(['owner.one@example.test', 'owner.two@example.test']);
    expect(payload.subject).toContain('Maple Grove Academy');
    for (const shown of ['Maple Grove Academy', 'Test Teacher', 'Principal', 'test.teacher@example.test', 'School']) {
      expect(payload.html).toContain(shown);
    }
    for (const hidden of ['Secret Group Name', 'f'.repeat(64), '203.0.113.5', WORKSPACE.id]) {
      expect(payload.html).not.toContain(hidden);
    }
  });

  it('takes the camelCase view too', async () => {
    await notifyOwner('want_more', { schoolName: 'Lakeside Day Camp', personName: 'Test Organizer', role: 'Director', email: 'organizer@example.test', template: 'camp' });
    const [payload] = mockSend.mock.calls[0];
    expect(payload.subject).toContain('Lakeside Day Camp');
    expect(payload.html).toContain('Test Organizer');
    expect(payload.html).toContain('Organization');
  });

  it('has its own subject for each kind', async () => {
    const subjects = [];
    for (const kind of KINDS) {
      mockSend.mockClear();
      await notifyOwner(kind, WORKSPACE);
      subjects.push(mockSend.mock.calls[0][0].subject);
    }
    expect(new Set(subjects).size).toBe(4);
    for (const s of subjects) expect(s).not.toContain('—');
  });

  it('says the daily cap it reached, and nothing else', async () => {
    await notifyOwner('daily_cap_reached', { limit: 1500 });
    const [payload] = mockSend.mock.calls[0];
    expect(payload.text).toContain('Daily cap: 1,500 builds');
    expect(payload.html).toContain('1,500 builds');
    expect(payload.text).not.toMatch(/Person|Email:/);
  });

  it('escapes what people typed', async () => {
    await notifyOwner('move_request', { ...WORKSPACE, school_name: '<script>x</script> Academy' });
    expect(mockSend.mock.calls[0][0].html).not.toContain('<script>x</script>');
  });

  it('logs a failed send and never throws', async () => {
    mockSend.mockRejectedValue(new Error('Resend is down'));
    await expect(notifyOwner('move_request', WORKSPACE)).resolves.toBe(false);
    expect(logger.error).toHaveBeenCalled();
    expect(JSON.stringify(logger.error.mock.calls)).not.toContain('test.teacher@example.test');
  });

  it('sends nothing when no owner is set', async () => {
    process.env.PLATFORM_OWNER_EMAILS = '';
    await expect(notifyOwner('new_workspace', WORKSPACE)).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });

  it('refuses an unknown kind without sending', async () => {
    await expect(notifyOwner('party', WORKSPACE)).resolves.toBe(false);
    expect(mockSend).not.toHaveBeenCalled();
  });
});
