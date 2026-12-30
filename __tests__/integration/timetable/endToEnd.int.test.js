// End to end: the free timetable generator walked through its real routes,
// against the real test database and a real local CP-SAT solver. The K-8
// paragraph is read, its questions take their first answers (as the web does
// on build), the email code is checked, the week is built, two lessons are
// swapped and saved, it is downloaded and shared, the 3 free timetables are
// used up, a 4th is refused, and downloads still work.
//
// It runs only when a solver answers on PUBLIC_SOLVER_URL; otherwise it is
// skipped, so CI without a solver stays green. To run it (4 workers):
//
//   cd schedule-solver && SOLVER_WORKERS=4 SOLVER_TOKEN=test .venv/bin/uvicorn app:app --port 8099
//   PUBLIC_SOLVER_URL=http://localhost:8099 SOLVER_URL=http://localhost:8099 SOLVER_TOKEN=test \
//     PG_DATABASE=schoolmule_test_tt npm run test:integration -- __tests__/integration/timetable/endToEnd.int.test.js
//
// OpenAI is never called: requests to it get the canned K-8 reply (the read
// tests' fixture); every other request goes out as normal, to the local
// solver. Resend is mocked. Every name is made up (the mockup's sample school).

const mockSend = jest.fn();
jest.mock('../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));

const { spawnSync } = require('child_process');
const request = require('supertest');
const ExcelJS = require('exceljs');
const { PDFDocument } = require('pdf-lib');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { K8_TEXT, K8_CLASSES, k8Reply, chatResponse } = require('../../unit/services/timetable/readFixtures');
const { applyPatch, rebasePatch } = require('../../../services/timetable/patch');
const { validateSetup } = require('../../../services/timetable/setupSchema');
const { compileSetup } = require('../../../services/timetable/compile');
const { validateCandidate } = require('../../../services/scheduleSolver/validator');

const SOLVER = (process.env.PUBLIC_SOLVER_URL || '').replace(/\/+$/, '');

/** Whether a solver answers /health at `url`: asked once, before the tests are listed. */
function solverAnswers(url) {
  if (!url) return false;
  const ask = `fetch(${JSON.stringify(`${url}/health`)}, { signal: AbortSignal.timeout(3000) })` +
    '.then((r) => process.exit(r.ok ? 0 : 1), () => process.exit(1))';
  return spawnSync(process.execPath, ['-e', ask], { timeout: 5000, stdio: 'ignore' }).status === 0;
}

const OPENAI = 'https://api.openai.com/';
const OWNER = 'owner@example.test';
const EMAIL = 'principal.e2e@example.test';
const PEPPER = 'integration-test-pepper-not-a-real-secret';
const WEB = 'https://web.example.test';
const GONE = "This link doesn't work any more. Ask for a new one.";
const LIMIT = { ok: false, reason: 'limit', message: "You've used your 3 free timetables.", runsLeft: 0 };
const XLSX = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const SHARE_URL = new RegExp(`^${WEB.replace(/[.]/g, '\\.')}/timetable/([A-Za-z0-9_-]{32})$`);

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `192.0.2.${(ipCounter % 250) + 1}`;
};
const call = (method, url, token) => {
  const req = request(getApp())[method](url).set('X-Real-IP', nextIp());
  return token ? req.set('X-Workspace-Token', token) : req;
};
const binary = (req) => req.buffer(true).parse((r, cb) => {
  const chunks = [];
  r.on('data', (c) => chunks.push(c));
  r.on('end', () => cb(null, Buffer.concat(chunks)));
});
const q = (sql, params) => getTestPool().query(sql, params);
const sentTo = (email) => mockSend.mock.calls.map(([m]) => m).filter((m) => [].concat(m.to).includes(email));
const lastCode = (email) => /\b(\d{6})\b/.exec(sentTo(email).at(-1)?.text || '')?.[1];
const waitFor = async (check, ms = 3000) => {
  const until = Date.now() + ms;
  while (!check() && Date.now() < until) await new Promise((r) => setTimeout(r, 20));
};
const key = (s) => `${s.courseId}:${s.sessionIndex}`;
const lengthOf = (s) => s.endMin - s.startMin;
const isCombined = (s) => Array.isArray(s.classGroupIds) && s.classGroupIds.length > 1;

/** The web's swap (src/lib/timetable/sessions.ts): the two lessons trade day and start, each keeps its length. */
function swapped(week, aKey, bKey) {
  const a = week.find((s) => key(s) === aKey);
  const b = week.find((s) => key(s) === bKey);
  return week.map((s) => {
    if (s === a) return { ...s, day: b.day, startMin: b.startMin, endMin: b.startMin + lengthOf(a) };
    if (s === b) return { ...s, day: a.day, startMin: a.startMin, endMin: a.startMin + lengthOf(b) };
    return s;
  });
}

/** A failure names the step it happened in. */
async function step(name, run) {
  try {
    return await run();
  } catch (err) {
    err.message = `Step "${name}" failed:\n${err.message}`;
    throw err;
  }
}

// OpenAI gets the canned K-8 reading; everything else (the solver) goes out for real.
const realFetch = global.fetch;
const traffic = { openai: 0, solver: [] };
const saved = {};
const ENV = ['PUBLIC_SOLVER_URL', 'OPENAI_API_KEY', 'TIMETABLE_CODE_PEPPER', 'TIMETABLE_SHARE_KEY', 'FRONTEND_URL', 'PLATFORM_OWNER_EMAILS'];

beforeEach(() => {
  for (const k of ENV) saved[k] = process.env[k];
  process.env.PUBLIC_SOLVER_URL = SOLVER;
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
  process.env.TIMETABLE_CODE_PEPPER = PEPPER;
  delete process.env.TIMETABLE_SHARE_KEY;
  process.env.FRONTEND_URL = `${WEB}/`;
  process.env.PLATFORM_OWNER_EMAILS = OWNER;
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  traffic.openai = 0;
  traffic.solver = [];
  global.fetch = async (url, init) => {
    const href = String(url);
    if (href.startsWith(OPENAI)) {
      traffic.openai += 1;
      return chatResponse(k8Reply());
    }
    if (href.startsWith(SOLVER)) traffic.solver.push(href.slice(SOLVER.length));
    return realFetch(url, init);
  };
});
afterEach(() => {
  global.fetch = realFetch;
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

(solverAnswers(SOLVER) ? describe : describe.skip)('the free timetable generator, end to end, on the local solver', () => {
  it('reads, verifies, builds, swaps, exports, shares, uses up 3 runs, is refused a 4th, and still exports', async () => {
    // 1. Read the paragraph (no sign-in).
    const read = await step('1. read the K-8 paragraph', async () => {
      const res = await call('post', '/api/timetable/read').send({ text: K8_TEXT, template: 'school' });
      expect(res.status).toBe(200);
      expect(Object.keys(res.body).sort()).toEqual(['assumptions', 'questions', 'quickCheck', 'setup', 'summary', 'unhandled']);
      expect(res.body.setup.groups.map((g) => g.name)).toEqual(K8_CLASSES);
      expect(res.body.setup.people).toHaveLength(14);
      expect(res.body.summary).toMatch(/^We found 10 classes, 14 teachers and 4 rules from your words/);
      expect(res.body.unhandled).toEqual([]);
      expect(res.body.quickCheck.fits).toBe(true);
      // The homerooms' periods left over: one question per class, three at most.
      expect(res.body.questions).toHaveLength(3);
      for (const question of res.body.questions) {
        expect(question.text).toMatch(/has \d+ periods left\. How should they split\?$/);
        expect(question.options.length).toBeGreaterThanOrEqual(2);
      }
      expect(validateSetup(res.body.setup).ok).toBe(true);
      expect(traffic.openai).toBe(1);
      return res.body;
    });

    // Unanswered questions take their first answer on build, each moved onto the setup the ones before it leave.
    const setup = await step('1b. answer the questions and quick-check', async () => {
      let now = read.setup;
      for (const question of read.questions) now = applyPatch(now, rebasePatch(question.options[0].patch, read.setup, now));
      expect(validateSetup(now).ok).toBe(true);
      const check = await call('post', '/api/timetable/check').send({ setup: now });
      expect(check.status).toBe(200);
      expect(check.body.fits).toBe(true);
      expect(check.body.items.every((i) => i.ok)).toBe(true);
      return now;
    });
    const { input } = compileSetup(setup);
    const lessonsAWeek = input.courses.reduce((n, c) => n + c.sessionsPerWeek, 0);
    expect(lessonsAWeek).toBeGreaterThan(150);

    // 2. Ask for the code (the mocked sender keeps it), then check it: the workspace is made.
    const { token, workspaceId } = await step('2. request and verify the email code', async () => {
      const sent = await call('post', '/api/timetable/auth/request-code').send({ email: EMAIL });
      expect(sent.status).toBe(200);
      expect(sent.body).toEqual({ sent: true });
      const mail = sentTo(EMAIL).at(-1);
      expect(mail.subject).toBe('Your SchoolMule timetable code');
      const code = lastCode(EMAIL);
      expect(code).toMatch(/^\d{6}$/);
      const res = await call('post', '/api/timetable/auth/verify').send({
        email: EMAIL, code, schoolName: 'Maple Grove Academy', personName: 'Test Teacher', role: 'Principal',
        marketingConsent: false, template: 'school', setup,
      });
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('setupError');
      expect(res.body.token).toEqual(expect.any(String));
      expect(res.body.workspace).toMatchObject({
        email: EMAIL, schoolName: 'Maple Grove Academy', role: 'Principal', template: 'school',
        runsUsed: 0, runsLeft: 3, marketingConsent: false, setup,
      });
      // The code works once only.
      const again = await call('post', '/api/timetable/auth/verify').send({ email: EMAIL, code });
      expect(again.status).toBe(401);
      // The owner hears about the new lead.
      await waitFor(() => sentTo(OWNER).length > 0);
      expect(sentTo(OWNER).map((m) => m.subject)).toEqual(['New free timetable workspace: Maple Grove Academy']);
      return { token: res.body.token, workspaceId: res.body.workspace.id };
    });

    // 3. Build: the first of the 3 free timetables, every option solved for real and checked again here.
    const build = () => call('post', '/api/timetable/workspace/build', token).send({});
    const expectBuilt = (res, runsLeft) => {
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: true, runsLeft });
      const { options } = res.body.run;
      expect(options.length).toBeGreaterThanOrEqual(1);
      expect(options.length).toBeLessThanOrEqual(3);
      expect(new Set(options.map((o) => o.title)).size).toBe(options.length);
      for (const o of options) {
        expect(o.scheduleId).toEqual(expect.any(String));
        expect(o.sessions).toHaveLength(lessonsAWeek);
        expect(validateCandidate(input, { sessions: o.sessions })).toEqual([]);
        // 'mr-patel' is Mr. Patel from the K-8 fixture (readFixtures.js): "doesn't work Wednesdays".
        expect(o.sessions.some((s) => s.teacherId === 'mr-patel' && s.day === 3)).toBe(false);
      }
      return res.body.run;
    };
    const first = await step('3. build', async () => {
      const run = expectBuilt(await build(), 2);
      expect(traffic.solver.filter((p) => p === '/solve')).toHaveLength(1);
      return run;
    });
    const option = first.options[0];
    const scheduleUrl = `/api/timetable/workspace/schedules/${option.scheduleId}`;

    // 4. Swap by hand: a refused swap names the Must it breaks; a clean one is checked, then saved.
    const week = await step('4. swap (check-swap, then save)', async () => {
      const checkSwap = (sessions, a, b) => call('post', '/api/timetable/workspace/check-swap', token)
        .send({ runId: first.id, optionIndex: 0, sessions, a, b });
      const lessons = option.sessions.filter((s) => !isCombined(s));

      // Gym onto a Wednesday lesson of the same class: Mr. Patel doesn't teach on Wednesdays.
      // 'Gym' and 'mr-patel' are the K-8 fixture's Gym lessons and teacher (readFixtures.js).
      const onWednesday = (gym) => lessons.find((s) => s.classGroupId === gym.classGroupId && s.day === 3 && s.teacherId !== gym.teacherId && lengthOf(s) === lengthOf(gym));
      const gyms = lessons.filter((s) => s.courseName === 'Gym' && s.teacherId === 'mr-patel' && onWednesday(s));
      expect(gyms.length).toBeGreaterThan(0);
      const gym = gyms[0];
      const wednesday = onWednesday(gym);
      const refused = await checkSwap(swapped(option.sessions, key(gym), key(wednesday)), key(gym), key(wednesday));
      expect(refused.status).toBe(200);
      expect(refused.body.tone).toBe('error');
      expect(refused.body.message).toMatch(/^Can't move Gym to Wednesday: .*Mr\. Patel/);
      expect(refused.body.sessions.find((s) => key(s) === key(gym))).toMatchObject({ day: gym.day, startMin: gym.startMin });

      // Two lessons of one class with its own teacher, on one day: nothing else moves, so everything still fits.
      // Math is left out: the K-8 fixture (readFixtures.js) has "Math isn't right after lunch".
      const pairs = [];
      for (const a of lessons) {
        for (const b of lessons) {
          if (key(a) < key(b) && a.classGroupId === b.classGroupId && a.teacherId === b.teacherId && a.day === b.day &&
            a.courseId !== b.courseId && lengthOf(a) === lengthOf(b) && a.courseName !== 'Math' && b.courseName !== 'Math') pairs.push([a, b]);
        }
      }
      expect(pairs.length).toBeGreaterThan(0);
      const [a, b] = pairs[0];
      const ok = await checkSwap(swapped(option.sessions, key(a), key(b)), key(a), key(b));
      expect(ok.status).toBe(200);
      expect(ok.body).toMatchObject({ tone: 'ok', message: 'Swapped. Everything still fits.' });
      expect(ok.body.sessions).toHaveLength(lessonsAWeek);
      expect(ok.body.sessions.find((s) => key(s) === key(a))).toMatchObject({ day: b.day, startMin: b.startMin });

      const save = await call('put', scheduleUrl, token).send({ sessions: ok.body.sessions });
      expect(save.status).toBe(200);
      expect(save.body.ok).toBe(true);
      const got = await call('get', scheduleUrl, token);
      expect(got.status).toBe(200);
      expect(got.body.schedule.sessions).toEqual(ok.body.sessions);
      expect(validateCandidate(input, { sessions: got.body.schedule.sessions })).toEqual([]);
      return got.body.schedule;
    });

    // 5. Download it as a PDF (a page per class) and as Excel ("All" and a sheet per class).
    const exportBoth = async () => {
      const pdf = await binary(call('get', `${scheduleUrl}/export?format=pdf&view=class`, token));
      expect(pdf.status).toBe(200);
      expect(pdf.headers['content-type']).toBe('application/pdf');
      expect(pdf.headers['content-disposition']).toMatch(/^attachment; filename="[a-z0-9-]+-class\.pdf"$/);
      expect((await PDFDocument.load(pdf.body)).getPageCount()).toBe(K8_CLASSES.length);
      const xlsx = await binary(call('get', `${scheduleUrl}/export?format=xlsx&view=class`, token));
      expect(xlsx.status).toBe(200);
      expect(xlsx.headers['content-type']).toBe(XLSX);
      const book = new ExcelJS.Workbook();
      await book.xlsx.load(xlsx.body);
      expect(book.worksheets.map((s) => s.name)).toEqual(['All', ...K8_CLASSES]);
    };
    await step('5. export a PDF and an xlsx', exportBoth);

    // 6. Share a read-only link, open it with no token, then stop sharing: the link is gone.
    await step('6. share, open the link, stop sharing', async () => {
      const shared = await call('post', `${scheduleUrl}/share`, token);
      expect(shared.status).toBe(200);
      const [, shareToken] = SHARE_URL.exec(shared.body.url) || [];
      expect(shareToken).toBeDefined();
      const opened = await call('get', `/api/timetable/share/${shareToken}`);
      expect(opened.status).toBe(200);
      expect(opened.body).toMatchObject({ title: week.title, schoolName: 'Maple Grove Academy', template: 'school' });
      expect(opened.body.sessions).toHaveLength(lessonsAWeek);
      expect(opened.body.setupNames.groups.map((g) => g.name)).toEqual(K8_CLASSES);
      expect(JSON.stringify(opened.body)).not.toContain(EMAIL);
      const off = await call('delete', `${scheduleUrl}/share`, token);
      expect(off.status).toBe(200);
      expect(off.body).toEqual({ ok: true });
      for (const path of [`/api/timetable/share/${shareToken}`, `/api/timetable/share/${shareToken}/export?format=pdf&view=class`]) {
        const gone = await call('get', path);
        expect(gone.status).toBe(404);
        expect(gone.body).toEqual({ ok: false, message: GONE });
      }
    });

    // 7. Use up the other two free timetables.
    const runs = await step('7. use up the 3 free runs', async () => [expectBuilt(await build(), 1), expectBuilt(await build(), 0)]);

    // 8. A 4th build is refused in plain words, before the solver is asked.
    await step('8. refused a 4th run', async () => {
      const solves = traffic.solver.length;
      const fourth = await build();
      expect(fourth.status).toBe(200);
      expect(fourth.body).toEqual(LIMIT);
      expect(traffic.solver).toHaveLength(solves);
      const ws = await call('get', '/api/timetable/workspace', token);
      expect(ws.body.workspace).toMatchObject({ runsUsed: 3, runsLeft: 0 });
      const rows = (await q('SELECT status, counted FROM timetable_runs WHERE workspace_id = $1 ORDER BY created_at', [workspaceId])).rows;
      expect(rows).toEqual([
        { status: 'ok', counted: true }, { status: 'ok', counted: true }, { status: 'ok', counted: true }, { status: 'limit', counted: false },
      ]);
      const list = await call('get', '/api/timetable/workspace/schedules', token);
      expect(list.body).toHaveLength([first, ...runs].reduce((n, r) => n + r.options.length, 0));
    });

    // 9. What was made stays downloadable after the free timetables are used up.
    await step('9. export again after the limit', exportBoth);

    // The model was asked once, for the read; no build asked it.
    expect(traffic.openai).toBe(1);
  }, 300000);
});
