jest.mock('resend', () => ({
  Resend: jest.fn(() => ({ emails: { send: jest.fn().mockResolvedValue({}) } })),
}));

process.env.ASSISTANT_TURNS_PER_MINUTE = '10000';

const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { fakeProvider, text } = require('../../helpers/fakeProvider');
const provider = require('../../../services/assistant/provider');
const settings = require('../../../services/assistant/settings');
const notice = require('../../../services/assistant/notice');
const { eraseAccount } = require('../../../services/account/eraseAccount');

const TEACHER = { userId: '550e8400-e29b-41d4-a716-4466554400a1', role: 'TEACHER', email: 'notice-a@test.com' };
const CLIENT = { 'X-Muley-Client': '2' };

// Before anyone sends Muley a question, they see what goes to OpenAI and press
// Continue (Apple 5.1.2(i)). The server holds the line: a client that can't
// show the notice never sees Muley, and nothing reaches OpenAI until the
// person has accepted the text their own view shows.
describe('Muley: the AI notice', () => {
  let pool;

  beforeAll(() => {
    getApp();
    pool = getTestPool();
  });
  afterAll(() => provider.__setAdapterForTests(null));

  beforeEach(async () => {
    process.env.OPENAI_API_KEY = 'sk-test';
    settings.invalidateAll();
    await settings.save('ALHAADIACADEMY', { enabled: true, roleTeacher: true, roleAdmin: true, allowWrites: false }, null);
    await pool.query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', 'Nadia', 'Notice', 'ALHAADIACADEMY', 'TEACHER', true, true)`, [TEACHER.userId, TEACHER.email, TEACHER.email]);
  });

  const settingsOf = (headers = CLIENT) => authenticatedRequest('get', '/api/assistant/settings', TEACHER).set(headers);
  const accept = (body) => authenticatedRequest('post', '/api/assistant/notice', TEACHER).set(CLIENT).send(body);

  it('hides Muley from a client that cannot show the notice (an older app build)', async () => {
    const res = await settingsOf({});
    expect(res.status).toBe(200);
    expect(res.body.data).toMatchObject({ enabled: false, reason: 'CLIENT_TOO_OLD' });
  });

  it('says the notice is waiting, and refuses questions, voice and images until it is accepted', async () => {
    expect((await settingsOf()).body.data).toMatchObject({ enabled: true, notice: { version: notice.NOTICE_VERSIONS.STAFF, accepted: false } });

    const turn = await authenticatedRequest('post', '/api/assistant/turns', TEACHER).set(CLIENT).send({ message: 'hello' });
    expect(turn.status).toBe(403);
    expect(turn.body.code).toBe('NOTICE_REQUIRED');
    const voice = await authenticatedRequest('post', '/api/assistant/transcribe', TEACHER).set(CLIENT).attach('audio', Buffer.from('abc'), { filename: 'clip', contentType: 'audio/webm' });
    expect(voice.body.code).toBe('NOTICE_REQUIRED');
    const image = await authenticatedRequest('post', '/api/assistant/attachments', TEACHER).set(CLIENT).attach('file', Buffer.from('png'), { filename: 'stamp.png', contentType: 'image/png' });
    expect(image.body.code).toBe('NOTICE_REQUIRED');
  });

  it('records the version the person was shown, and then answers', async () => {
    const res = await accept({ version: notice.NOTICE_VERSIONS.STAFF });
    expect(res.status).toBe(200);
    expect(res.body.data).toEqual({ notice: { version: notice.NOTICE_VERSIONS.STAFF, accepted: true } });
    expect((await settingsOf()).body.data.notice.accepted).toBe(true);

    provider.__setAdapterForTests(fakeProvider([[text('Hello.')]]));
    const turn = await authenticatedRequest('post', '/api/assistant/turns', TEACHER).set(CLIENT).send({ message: 'hello' });
    expect(turn.status).toBe(200);
    expect(turn.text).toContain('"t":"done"');
  });

  it('refuses a version the person was never shown', async () => {
    for (const body of [{ version: 0 }, { version: notice.NOTICE_VERSIONS.STAFF + 1 }, {}, { version: '1' }]) {
      const res = await accept(body);
      expect(res.status).toBe(409);
      expect(res.body.code).toBe('NOTICE_OUTDATED');
    }
    expect((await settingsOf()).body.data.notice.accepted).toBe(false);
  });

  it('keeps the staff and the parent notice apart for someone who has both views', async () => {
    await notice.accept(TEACHER.userId, 'TEACHER', notice.NOTICE_VERSIONS.STAFF);
    expect(await notice.accepted(TEACHER.userId, 'ADMIN')).toBe(true); // the same staff text
    expect(await notice.accepted(TEACHER.userId, 'PARENT')).toBe(false);
  });

  it('lets a browser send the header', async () => {
    const res = await request(getApp())
      .options('/api/assistant/settings')
      .set('Origin', process.env.CROSS_ORIGIN_URL)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'authorization,x-muley-client');
    expect(res.status).toBe(204);
    expect(res.headers['access-control-allow-headers'].toLowerCase()).toContain('x-muley-client');
  });

  it('forgets the acceptance when the account is erased', async () => {
    await accept({ version: notice.NOTICE_VERSIONS.STAFF });
    await eraseAccount(TEACHER.userId, '$2b$10$unusableunusableunusableunusableunusableunusableunusa');
    const { rows } = await pool.query('SELECT 1 FROM assistant_notice_acceptances WHERE user_id = $1', [TEACHER.userId]);
    expect(rows).toHaveLength(0);
  });
});
