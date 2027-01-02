// Integration: the free timetable generator's read, revise, check and
// templates routes (no sign-in), and their in-app twins on the Schedule
// Planner, against the real test database (rate limits, AI usage). OpenAI is
// never called: global.fetch is stubbed with canned model replies.

const fs = require('fs');
const request = require('supertest');
const { getApp, authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const supabase = require('../../../config/supabaseClient');
const logger = require('../../../logger');
const { validateSetup } = require('../../../services/timetable/setupSchema');
const { K8_TEXT, GRADE4_TEXT, k8Reply, grade4Reply, failure, stubModel, sentBodies } = require('../../unit/services/timetable/readFixtures');
const { textPdf, pagesPdf, scannedPdf, png, corruptPdf, bombPdf } = require('../../unit/services/timetable/fileFixtures');
const { k8Setup } = require('../../unit/services/timetable/setupFixtures');

const UNAVAILABLE = "The reader isn't available right now. Try again in a minute, or start from a blank form.";

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `203.0.113.${ipCounter}`;
};

const post = (url, ip = nextIp()) => request(getApp()).post(url).set('X-Real-IP', ip);
const readForm = (ip) => post('/api/timetable/read', ip).field('template', 'school');

const userParts = (body) => {
  const content = body.messages.find((m) => m.role === 'user').content;
  return typeof content === 'string' ? [{ type: 'text', text: content }] : content;
};

const realFetch = global.fetch;
const realKey = process.env.OPENAI_API_KEY;
beforeEach(() => {
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
});
afterEach(() => {
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = realKey;
  jest.restoreAllMocks();
});

describe('POST /api/timetable/read', () => {
  it('reads the K-8 paragraph into a setup with 10 classes, questions and a quick check', async () => {
    stubModel(k8Reply());
    const res = await readForm().field('text', K8_TEXT);
    expect(res.status).toBe(200);
    expect(res.body.setup.groups).toHaveLength(10);
    expect(validateSetup(res.body.setup).ok).toBe(true);
    expect(Object.keys(res.body).sort()).toEqual(['assumptions', 'questions', 'quickCheck', 'setup', 'summary', 'unhandled']);
    expect(res.body.questions.length).toBeGreaterThan(0);
    expect(res.body.quickCheck).toHaveProperty('fits');
  });

  it('also takes a JSON body', async () => {
    stubModel(grade4Reply());
    const res = await post('/api/timetable/read').send({ text: GRADE4_TEXT, template: 'school' });
    expect(res.status).toBe(200);
    expect(res.body.setup.groups).toEqual([{ id: 'grade-4', name: 'Grade 4' }]);
  });

  it('logs one line per model call with the tokens, never the text', async () => {
    stubModel(grade4Reply());
    const info = jest.spyOn(logger, 'info');
    await readForm().field('text', GRADE4_TEXT);
    const lines = info.mock.calls.filter(([obj]) => obj && obj.event === 'timetable_ai');
    expect(lines).toHaveLength(1);
    expect(lines[0][0]).toEqual({ event: 'timetable_ai', route: 'read', inputTokens: 1200, outputTokens: 300, cachedInputTokens: 100 });
    expect(JSON.stringify(info.mock.calls)).not.toContain('Ms. Lee teaches Quran');
  });

  it('refuses 8,001 characters with 413', async () => {
    global.fetch = jest.fn();
    const res = await readForm().field('text', 'a'.repeat(8001));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ ok: false, message: 'Paste up to 8,000 characters.' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('takes exactly 8,000 characters', async () => {
    stubModel(grade4Reply());
    const res = await readForm().field('text', GRADE4_TEXT.padEnd(8000, ' x'));
    expect(res.status).toBe(200);
  });

  it('refuses a fourth file', async () => {
    const pdf = await textPdf(['One page']);
    let req = readForm().field('text', '');
    for (const n of [1, 2, 3, 4]) req = req.attach('files', pdf, { filename: `f${n}.pdf`, contentType: 'application/pdf' });
    const res = await req;
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'Add up to 3 files.' });
  });

  it('refuses a PDF of 11 pages', async () => {
    const res = await readForm().attach('files', await pagesPdf(11), { filename: 'long.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'Up to 10 pages per PDF.' });
  });

  it.each([
    ['an empty file', () => Buffer.alloc(0)],
    ['a corrupt PDF', () => corruptPdf()],
  ])('refuses %s', async (_name, make) => {
    const res = await readForm().attach('files', make(), { filename: 'broken.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: "This file is empty or can't be read." });
  });

  it('refuses a file over 10 MB', async () => {
    const big = Buffer.concat([Buffer.from('%PDF-1.7\n'), Buffer.alloc(10 * 1024 * 1024)]);
    const res = await readForm().attach('files', big, { filename: 'big.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'Each file can be up to 10 MB.' });
  });

  it('reads a text PDF on the server and sends the model no file', async () => {
    stubModel(grade4Reply());
    const pdf = await textPdf([`${GRADE4_TEXT}\nThat is the whole week for Grade 4.`]);
    const res = await readForm().attach('files', pdf, { filename: 'week.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(200);
    const parts = userParts(sentBodies()[0]);
    expect(parts.some((p) => p.type === 'file' || p.type === 'image_url')).toBe(false);
  });

  it('sends a scanned PDF as a file part and a PNG as an image part', async () => {
    stubModel(grade4Reply());
    const res = await readForm()
      .attach('files', await scannedPdf(), { filename: 'scan.pdf', contentType: 'application/pdf' })
      .attach('files', await png(), { filename: 'board.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    const parts = userParts(sentBodies()[0]);
    // Labelled by order; the person's file names never reach the model.
    expect(parts.filter((p) => p.type === 'file').map((p) => p.file.filename)).toEqual(['file-1.pdf']);
    expect(parts.filter((p) => p.type === 'text').map((p) => p.text)).toEqual(expect.arrayContaining(['file-1 (a scanned PDF):', 'file-2 (a photo):']));
    expect(parts.filter((p) => p.type === 'image_url')).toHaveLength(1);
    expect(JSON.stringify(sentBodies()[0])).not.toMatch(/scan\.pdf|board\.png/);
  });

  it('refuses a PDF that opens up past 50 MB, without calling the model', async () => {
    global.fetch = jest.fn();
    const bomb = await bombPdf(60);
    const res = await readForm().field('text', GRADE4_TEXT).attach('files', bomb, { filename: 'small.pdf', contentType: 'application/pdf' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'This PDF is too big to read once opened. Try a smaller PDF or a photo of the page.' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('never writes an upload to disk or storage', async () => {
    stubModel(grade4Reply());
    const spies = [
      jest.spyOn(fs, 'writeFile'),
      jest.spyOn(fs, 'writeFileSync'),
      jest.spyOn(fs, 'createWriteStream'),
      jest.spyOn(fs.promises, 'writeFile'),
    ];
    supabase.storage.from.mockClear();
    const res = await readForm()
      .attach('files', await scannedPdf(), { filename: 'scan.pdf', contentType: 'application/pdf' })
      .attach('files', await png(), { filename: 'board.png', contentType: 'image/png' });
    expect(res.status).toBe(200);
    for (const spy of spies) expect(spy).not.toHaveBeenCalled();
    expect(supabase.storage.from).not.toHaveBeenCalled();
  });

  it('answers 502 when the model fails twice', async () => {
    stubModel(failure(500), failure(500));
    const res = await readForm().field('text', GRADE4_TEXT);
    expect(res.status).toBe(502);
    expect(res.body).toEqual({ ok: false, message: UNAVAILABLE });
    expect(global.fetch).toHaveBeenCalledTimes(2);
  });

  it('refuses a template it does not know, and a setup it cannot read', async () => {
    let res = await post('/api/timetable/read').field('text', GRADE4_TEXT).field('template', 'zoo');
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    res = await readForm().field('text', GRADE4_TEXT).field('setup', '{not json');
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: "That setup can't be read." });
  });

  it('refuses a setup nested too deeply to read with 400, never a 500, on read and revise', async () => {
    global.fetch = jest.fn();
    const deep = `{"groups":[{"name":"Grade 4","x":${'{"a":'.repeat(40000)}1${'}'.repeat(40000)}}]}`;
    const want = { ok: false, message: 'This setup is too complicated to read.' };
    let res = await readForm().field('text', GRADE4_TEXT).field('setup', deep);
    expect([res.status, res.body]).toEqual([400, want]);
    res = await post('/api/timetable/read').set('Content-Type', 'application/json').send(`{"text":"Grade 4","setup":${deep}}`);
    expect([res.status, res.body]).toEqual([400, want]);
    res = await post('/api/timetable/revise').set('Content-Type', 'application/json').send(`{"instruction":"More math","setup":${deep}}`);
    expect([res.status, res.body]).toEqual([400, want]);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('takes a half-edited current setup for its names, and refuses one that is too big with 413', async () => {
    stubModel(grade4Reply());
    const broken = k8Setup();
    broken.activities[0].groupIds = ['nowhere'];
    let res = await post('/api/timetable/read').send({ text: GRADE4_TEXT, setup: broken });
    expect(res.status).toBe(200);
    expect(JSON.stringify(sentBodies()[0])).toContain('Sr. Maryam');
    global.fetch = jest.fn();
    const list = Array.from({ length: 300 }, (_, i) => ({ id: `x${i}`, name: `${'n'.repeat(800)}${i}` }));
    res = await readForm().field('text', GRADE4_TEXT).field('setup', JSON.stringify({ groups: list, people: list, places: list }));
    expect(res.status).toBe(413);
    expect(res.body).toEqual({ ok: false, message: 'This setup is too big to work with here.' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('refuses the 11th read from one address in an hour', async () => {
    global.fetch = jest.fn();
    const ip = nextIp();
    for (let i = 0; i < 10; i += 1) {
      const ok = await readForm(ip).field('text', 'hi');
      expect(ok.status).toBe(200);
    }
    const res = await readForm(ip).field('text', 'hi');
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(res.body.retryAfterSeconds).toBeGreaterThan(0);
    expect(res.body.message).toMatch(/^You've hit the limit for now\. Try again in/);
    // Another address still gets in.
    expect((await readForm().field('text', 'hi')).status).toBe(200);
  });
});

describe('POST /api/timetable/revise', () => {
  const maryam = {
    patch: [{
      op: 'add',
      path: '/rules/-',
      value: {
        kind: 'availability', strength: 'must', target: { peopleIds: ['sr-maryam'] },
        params: { mode: 'only', windows: [{ startMin: '08:30', endMin: '12:05' }] }, text: 'Sr. Maryam only teaches before lunch',
      },
    }],
    summary: 'Added a rule',
  };

  it('returns the patch, the new setup and a summary', async () => {
    stubModel(maryam);
    const res = await post('/api/timetable/revise').send({ setup: k8Setup(), instruction: 'Sr. Maryam only works mornings' });
    expect(res.status).toBe(200);
    expect(res.body.summary).toBe('Added a rule: Sr. Maryam only teaches before lunch');
    expect(res.body.patch[0].value.kind).toBe('availability');
    expect(res.body.setup.rules).toHaveLength(k8Setup().rules.length + 1);
  });

  it('refuses a setup that is not valid, with plain errors, and an empty instruction', async () => {
    global.fetch = jest.fn();
    const setup = k8Setup();
    setup.activities[0].groupIds = ['nowhere'];
    let res = await post('/api/timetable/revise').send({ setup, instruction: 'Anything' });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.errors).toContain("Play-based names a class that isn't in your list.");
    res = await post('/api/timetable/revise').send({ setup: k8Setup(), instruction: '   ' });
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ ok: false, message: 'Type the change you want.' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('answers 422 with a plain message when no reply works', async () => {
    const bad = { patch: [{ op: 'replace', path: '/people/99/name', value: 'X' }], summary: 'x' };
    stubModel(bad, bad);
    const res = await post('/api/timetable/revise').send({ setup: k8Setup(), instruction: 'Rename someone' });
    expect(res.status).toBe(422);
    expect(res.body).toEqual({ ok: false, message: "We couldn't make that change. Try saying it another way." });
  });

  it('takes a large setup', async () => {
    stubModel({ patch: [], summary: '' });
    const setup = k8Setup();
    setup.people.forEach((p) => { p.role = 'r'.repeat(200); });
    setup.activities.forEach((a) => { a.name = `${a.name} ${'n'.repeat(1800)}`; });
    // Over the 100 KB default body limit, under the reader's own cap.
    expect(JSON.stringify(setup).length).toBeGreaterThan(100 * 1024);
    expect(JSON.stringify(setup).length).toBeLessThan(200000);
    const res = await post('/api/timetable/revise').send({ setup, instruction: 'Nothing really' });
    expect(res.status).toBe(200);
  });
});

describe('POST /api/timetable/check', () => {
  it('gives the quick check of a setup', async () => {
    const res = await post('/api/timetable/check').send({ setup: k8Setup() });
    expect(res.status).toBe(200);
    expect(res.body.fits).toBe(true);
    expect(res.body.items[0]).toEqual({ ok: true, text: 'Every class: 37 lessons for 37 periods' });
  });

  it('refuses a setup that is not valid, with the plain errors', async () => {
    const res = await post('/api/timetable/check').send({ setup: { version: 1 } });
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(res.body.errors.length).toBeGreaterThan(0);
    expect(res.body.message).toBe(res.body.errors[0]);
  });

  it('has its own limit: checking never uses up changes, and the 121st check in an hour is refused', async () => {
    global.fetch = jest.fn();
    const ip = nextIp();
    // 30 changes (an empty one is refused, but counted).
    for (let i = 0; i < 30; i += 1) {
      expect((await post('/api/timetable/revise', ip).send({ setup: k8Setup(), instruction: ' ' })).status).toBe(400);
    }
    expect((await post('/api/timetable/check', ip).send({ setup: k8Setup() })).status).toBe(200);
    expect((await post('/api/timetable/revise', ip).send({ setup: k8Setup(), instruction: ' ' })).status).toBe(429);
    for (let i = 1; i < 120; i += 1) {
      expect((await post('/api/timetable/check', ip).send({ setup: { version: 1 } })).status).toBe(400);
    }
    const res = await post('/api/timetable/check', ip).send({ setup: k8Setup() });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect((await post('/api/timetable/check').send({ setup: k8Setup() })).status).toBe(200);
  });
});

describe('POST /api/timetable/revise: the cap for everyone', () => {
  it('refuses a change from anyone once 3,000 were made today, before calling the model', async () => {
    global.fetch = jest.fn();
    await getTestPool().query(
      `INSERT INTO timetable_limit_counters (key, window_start, count)
       VALUES ('revise:global:all', to_timestamp(floor(extract(epoch FROM now()) / 86400) * 86400), 3000)`,
    );
    const res = await post('/api/timetable/revise').send({ setup: k8Setup(), instruction: 'More math' });
    expect(res.status).toBe(429);
    expect(res.body.error).toBe('RATE_LIMITED');
    expect(global.fetch).not.toHaveBeenCalled();
    // The quick check isn't held up by it.
    expect((await post('/api/timetable/check').send({ setup: k8Setup() })).status).toBe(200);
  });
});

describe('GET /api/timetable/templates', () => {
  it('lists the four templates with their words, an example and their question copy', async () => {
    const res = await request(getApp()).get('/api/timetable/templates');
    expect(res.status).toBe(200);
    expect(res.body.templates.map((t) => t.id)).toEqual(['school', 'camp', 'event', 'league']);
    const school = res.body.templates[0];
    expect(school.labels).toEqual({ groups: 'Classes', people: 'Teachers', activities: 'Subjects', places: 'Rooms', days: 'Days' });
    expect(school.description).toBe('Classes, teachers, subjects');
    expect(school.example).toContain('JK to Grade 8');
    expect(school.questions.leftover).toBe('{group} has {count} periods left. How should they split?');
    expect(res.body.templates.every((t) => typeof t.example === 'string' && t.example.length > 50)).toBe(true);
    expect(JSON.stringify(res.body)).not.toMatch(/—/);
  });
});

describe('In-app twins: POST /api/schedule-planner/read and /revise', () => {
  const STAFF = { userId: '550e8400-e29b-41d4-a716-446655440077', email: 'planner@example.test', role: 'ADMIN' };
  const usage = async () =>
    (await getTestPool().query('SELECT feature, requests, input_tokens::int, output_tokens::int FROM ai_usage_daily ORDER BY feature')).rows;

  it('reads for staff, uses the planner names as context, counts the AI use, and writes nothing to the planner', async () => {
    const made = await authenticatedRequest('post', '/api/schedule-planner/class-groups', STAFF).send({ name: 'Grade 4 Maple', grade: '4', sortOrder: 1 });
    expect(made.status).toBe(201);
    const before = (await getTestPool().query('SELECT count(*)::int AS n FROM planner_class_groups')).rows[0].n;

    stubModel(grade4Reply());
    const res = await authenticatedRequest('post', '/api/schedule-planner/read', STAFF).field('text', GRADE4_TEXT).field('template', 'school');
    expect(res.status).toBe(200);
    expect(res.body.status).toBe('success');
    expect(res.body.data.setup.groups).toEqual([{ id: 'grade-4', name: 'Grade 4' }]);
    const sent = userParts(sentBodies()[0]).filter((p) => p.type === 'text').map((p) => p.text).join('\n');
    expect(sent).toContain('Grade 4 Maple');

    expect(await usage()).toEqual([{ feature: 'timetable_read', requests: 1, input_tokens: 1200, output_tokens: 300 }]);
    const after = (await getTestPool().query('SELECT count(*)::int AS n FROM planner_class_groups')).rows[0].n;
    expect(after).toBe(before);
  });

  it('revises for staff and counts it', async () => {
    stubModel({ patch: [{ op: 'remove', path: '/rules/2' }], summary: 'x' });
    const res = await authenticatedRequest('post', '/api/schedule-planner/revise', STAFF).send({ setup: k8Setup(), instruction: 'Math can be after lunch' });
    expect(res.status).toBe(200);
    expect(res.body.data.summary).toBe("Removed a rule: Math isn't right after lunch");
    expect(await usage()).toEqual([{ feature: 'timetable_revise', requests: 1, input_tokens: 1200, output_tokens: 300 }]);
  });

  it('refuses the in-app read once the person is over the AI limit, before calling the model', async () => {
    process.env.AI_USER_DAILY_REQUESTS = '1';
    try {
      stubModel(grade4Reply());
      const first = await authenticatedRequest('post', '/api/schedule-planner/read', STAFF).field('text', GRADE4_TEXT);
      expect(first.status).toBe(200);
      global.fetch = jest.fn();
      const second = await authenticatedRequest('post', '/api/schedule-planner/read', STAFF).field('text', GRADE4_TEXT);
      expect(second.status).toBe(429);
      expect(second.body).toMatchObject({ status: 'failed', code: 'AI_LIMIT_USER_DAILY' });
      expect(global.fetch).not.toHaveBeenCalled();
    } finally {
      delete process.env.AI_USER_DAILY_REQUESTS;
    }
  });

  it('refuses a 4th file in-app with the same plain message', async () => {
    const pdf = await textPdf(['One page']);
    let req = authenticatedRequest('post', '/api/schedule-planner/read', STAFF).field('text', '');
    for (const n of [1, 2, 3, 4]) req = req.attach('files', pdf, { filename: `f${n}.pdf`, contentType: 'application/pdf' });
    const res = await req;
    expect(res.status).toBe(400);
    expect(res.body).toEqual({ status: 'failed', message: 'Add up to 3 files.' });
  });

  it('is not open to a signed-out caller', async () => {
    const res = await request(getApp()).post('/api/schedule-planner/read').field('text', GRADE4_TEXT);
    expect(res.status).toBe(401);
  });
});
