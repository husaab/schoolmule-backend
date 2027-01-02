// Integration: the Schedule Planner at a school that stopped paying
// (middleware/readOnlySchool.js, BILLING on). What the timetable work added to
// the planner is held to the same rules as the rest of it: setups, rules and
// builds are refused with the read-only answer, the reader asks the AI nothing
// and says so in the words every AI feature uses there, and reading, printing
// and checking a swap (which saves nothing) go on. The free tool at /api/timetable has no school,
// so none of this touches it. Made-up schools and people only.

const mockSend = jest.fn();
jest.mock('resend', () => ({ Resend: jest.fn(() => ({ emails: { send: mockSend } })) }));
const request = require('supertest');
const { getApp } = require('../setup/integrationApp');
const { billingSetup, SCHOOL, inDays } = require('../../helpers/billingSetup');
const { k8Setup } = require('../../unit/services/timetable/setupFixtures');
const { GRADE4_TEXT } = require('../../unit/services/timetable/readFixtures');

const BASE = '/api/schedule-planner';
const SOME_ID = '550e8400-e29b-41d4-a716-446655449999';
const REFUSED = {
  success: false, status: 'failed', code: 'SCHOOL_READ_ONLY',
  message: "SchoolMule is read-only for your school right now, so this wasn't saved.",
};
const PAUSED = {
  success: false, status: 'failed', code: 'AI_LIMIT_SCHOOL_PAUSED',
  message: "AI features aren't available at your school right now.",
};

describe('Integration: the Schedule Planner at a read-only school', () => {
  const t = billingSetup();
  const realKey = process.env.OPENAI_API_KEY;

  beforeEach(async () => {
    mockSend.mockReset().mockResolvedValue({ data: { id: 'sent' }, error: null });
    // A key, so a refusal here is never the reader being switched off.
    process.env.OPENAI_API_KEY = 'sk-test-not-real';
    await t.setSchool(SCHOOL, { trial_ends_at: inDays(-30) });
  });
  afterEach(() => {
    if (realKey === undefined) delete process.env.OPENAI_API_KEY;
    else process.env.OPENAI_API_KEY = realKey;
  });

  const count = async (table) => (await t.pool().query(`SELECT count(*)::int AS n FROM ${table} WHERE school = $1`, [SCHOOL])).rows[0].n;
  const modelCalls = () => globalThis.fetch.mock.calls.filter(([url]) => String(url).includes('openai.com'));
  const answer = (res) => [res.status, res.body];

  it('saves no setup, and saves it once the school is paying again', async () => {
    expect(answer(await t.as('admin', 'post', `${BASE}/apply-setup`).send({ setup: k8Setup() }))).toEqual([402, REFUSED]);
    expect(await count('planner_class_groups')).toBe(0);
    expect(await count('planner_setup_backups')).toBe(0);

    await t.setSchool(SCHOOL, { trial_ends_at: inDays(20) });
    const saved = await t.as('admin', 'post', `${BASE}/apply-setup`).send({ setup: k8Setup() });
    expect(saved.status).toBe(200);
    expect(await count('planner_class_groups')).toBeGreaterThan(0);
  });

  it('adds, edits and removes no rule, and still lists them', async () => {
    const rule = {
      kind: 'availability', strength: 'must', target: { teacherIds: [SOME_ID] },
      params: { mode: 'never', windows: [{ day: 3, startMin: 510, endMin: 900 }] },
    };
    for (const [method, path] of [['post', '/rules'], ['patch', `/rules/${SOME_ID}`], ['delete', `/rules/${SOME_ID}`]]) {
      expect([method, path, ...answer(await t.as('admin', method, `${BASE}${path}`).send(rule))]).toEqual([method, path, 402, REFUSED]);
    }
    expect(await count('planner_rules')).toBe(0);
    const list = await t.as('admin', 'get', `${BASE}/rules`);
    expect([list.status, list.body.data]).toEqual([200, []]);
  });

  it('asks the AI nothing, in the words every AI feature uses there', async () => {
    const read = await t.as('admin', 'post', `${BASE}/read`).field('text', GRADE4_TEXT).field('template', 'school');
    expect(answer(read)).toEqual([429, PAUSED]);
    const revise = await t.as('admin', 'post', `${BASE}/revise`).send({ setup: k8Setup(), instruction: 'Math can be after lunch' });
    expect(answer(revise)).toEqual([429, PAUSED]);
    expect(modelCalls()).toEqual([]);
    expect((await t.pool().query('SELECT * FROM ai_usage_daily')).rows).toEqual([]);
  });

  it('builds and saves no timetable, and still reads, checks a swap and prints', async () => {
    for (const [method, path, body] of [
      ['post', '/generate', {}],
      ['post', '/schedules', { name: 'Week A', sessions: [] }],
      ['patch', `/courses/${SOME_ID}`, { name: 'Math' }],
      ['put', '/day-templates', { days: [] }],
    ]) {
      expect([method, path, ...answer(await t.as('admin', method, `${BASE}${path}`).send(body))]).toEqual([method, path, 402, REFUSED]);
    }
    for (const path of ['/setup', '/config', '/rules']) {
      expect([path, (await t.as('admin', 'get', `${BASE}${path}`)).status]).toEqual([path, 200]);
    }
    // Checking a swap only reads (config/readOnlyAllowed.js): it gets the
    // check's own answer, here for lessons it doesn't know, not the refusal.
    const swap = await t.as('admin', 'post', `${BASE}/check-swap`).send({ sessions: [], a: 0, b: 1 });
    expect(swap.status).not.toBe(402);
    expect(swap.body.code).not.toBe('SCHOOL_READ_ONLY');
    // No timetable is published here: not found, and not refused.
    const pdf = await t.as('teacher', 'get', `${BASE}/my-schedule/pdf`);
    expect(pdf.status).not.toBe(402);
  });

  it('changes nothing for a school that was here before', async () => {
    const res = await t.as('founderAdmin', 'post', `${BASE}/rules`).send({});
    expect(res.status).toBe(400);
    expect(res.body.code).toBeUndefined();
  });

  it('leaves the free tool alone: it has no school', async () => {
    const res = await request(getApp()).post('/api/timetable/check').set('X-Real-IP', '203.0.113.240').send({ setup: k8Setup() });
    expect(res.status).toBe(200);
    expect(res.body.fits).toBe(true);
  });
});
