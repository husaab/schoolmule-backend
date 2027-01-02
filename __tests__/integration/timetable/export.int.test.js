// Integration: downloading a free timetable as PDF or Excel, and sharing a
// read-only link with staff, against the real test database and a real
// headless Chromium. Resend is mocked; every name is made up. A stand-in HTTP
// server on 127.0.0.1 counts any request the PDF renderer makes (it must make none).

const mockSend = jest.fn();
jest.mock('../../../utils/emailUtils', () => ({
  ...jest.requireActual('../../../utils/emailUtils'),
  getResend: () => ({ emails: { send: mockSend } }),
}));

const crypto = require('crypto');
const http = require('http');
const request = require('supertest');
const ExcelJS = require('exceljs');
const { PDFDocument } = require('pdf-lib');
const { getApp } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const { createPDFBuffer } = require('../../../utils/pdfGenerator');
const { birchSetup, birchWeek } = require('../../unit/services/timetable/setupFixtures');

jest.setTimeout(90000);

const PEPPER = 'integration-test-pepper-not-a-real-secret';
const WEB = 'https://web.example.test';
const GONE = "This link doesn't work any more. Ask for a new one.";
const TOKEN_IN_URL = new RegExp(`^${WEB.replace(/[.]/g, '\\.')}/timetable/([A-Za-z0-9_-]{32})$`);

let ipCounter = 0;
const nextIp = () => {
  ipCounter += 1;
  return `203.0.113.${(ipCounter % 250) + 1}`;
};
const app = () => getApp();
const q = (sql, params) => getTestPool().query(sql, params);
const binary = (req) => req.buffer(true).parse((r, cb) => {
  const chunks = [];
  r.on('data', (c) => chunks.push(c));
  r.on('end', () => cb(null, Buffer.concat(chunks)));
});
const call = (method, url, { token, ip = nextIp() } = {}) => {
  const req = request(app())[method](url).set('X-Real-IP', ip);
  return token ? req.set('X-Workspace-Token', token) : req;
};
const download = (url, opts) => binary(call('get', url, opts));
const sentTo = (email) => mockSend.mock.calls.map(([m]) => m).filter((m) => [].concat(m.to).includes(email));
const lastCode = (email) => /\b(\d{6})\b/.exec(sentTo(email).at(-1)?.text || '')?.[1];

let emailCounter = 0;
async function makeWorkspace() {
  emailCounter += 1;
  const email = `sharer.${emailCounter}@example.test`;
  const ip = nextIp();
  expect((await request(app()).post('/api/timetable/auth/request-code').set('X-Real-IP', ip).send({ email })).status).toBe(200);
  const res = await request(app()).post('/api/timetable/auth/verify').set('X-Real-IP', ip).send({
    email, code: lastCode(email), schoolName: 'Birch Lane School', personName: 'Test Teacher', role: 'Principal',
    marketingConsent: false, template: 'school', setup: birchSetup(),
  });
  expect(res.status).toBe(200);
  return { token: res.body.token, id: res.body.workspace.id, email };
}

/** A counted build's timetable, as the build saves it. */
async function addSchedule(workspaceId, { title = 'Option 1: Fewest gaps', setup = birchSetup(), sessions = birchWeek() } = {}) {
  const run = await q(
    `INSERT INTO timetable_runs (workspace_id, status, counted, setup_snapshot, options)
     VALUES ($1, 'ok', true, $2::jsonb, '[]'::jsonb) RETURNING id`,
    [workspaceId, JSON.stringify(setup)],
  );
  const { rows } = await q(
    `INSERT INTO timetable_schedules (workspace_id, run_id, option_index, title, sessions)
     VALUES ($1, $2, 0, $3, $4::jsonb) RETURNING id`,
    [workspaceId, run.rows[0].id, title, JSON.stringify(sessions)],
  );
  return rows[0].id;
}

const useAllFreeRuns = (workspaceId) => q('UPDATE timetable_workspaces SET runs_used = 3 WHERE id = $1', [workspaceId]);
const seedThisHour = (key, count) => q(
  `INSERT INTO timetable_limit_counters (key, window_start, count)
   VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 3600) * 3600), $2)`,
  [key, count],
);
const seedToday = (key, count) => q(
  `INSERT INTO timetable_limit_counters (key, window_start, count)
   VALUES ($1, to_timestamp(floor(extract(epoch FROM now()) / 86400) * 86400), $2)`,
  [key, count],
);
const exportPath = (id, qs = 'format=pdf&view=class') => `/api/timetable/workspace/schedules/${id}/export?${qs}`;
const shareExportPath = (t, qs = 'format=pdf&view=class') => `/api/timetable/share/${t}/export?${qs}`;

async function shareLink(token, scheduleId) {
  const res = await call('post', `/api/timetable/workspace/schedules/${scheduleId}/share`, { token });
  expect(res.status).toBe(200);
  const [, shareToken] = TOKEN_IN_URL.exec(res.body.url) || [];
  expect(shareToken).toBeDefined();
  return { url: res.body.url, shareToken };
}

async function pdfPages(buffer) {
  return (await PDFDocument.load(buffer)).getPageCount();
}
async function sheets(buffer) {
  const book = new ExcelJS.Workbook();
  await book.xlsx.load(buffer);
  return book;
}

// ── A stand-in for anything a hostile name might make the browser fetch ─────
const probe = { hits: [] };
let probeServer;
beforeAll(async () => {
  getApp();
  probeServer = http.createServer((req, res) => {
    probe.hits.push(req.url);
    res.writeHead(200, { 'Content-Type': 'image/gif' });
    res.end();
  });
  await new Promise((r) => probeServer.listen(0, '127.0.0.1', r));
});
afterAll(async () => {
  await new Promise((r) => probeServer.close(r));
});

const saved = {};
beforeEach(() => {
  for (const k of ['TIMETABLE_CODE_PEPPER', 'TIMETABLE_SHARE_KEY', 'FRONTEND_URL', 'SUPABASE_URL']) saved[k] = process.env[k];
  process.env.TIMETABLE_CODE_PEPPER = PEPPER;
  delete process.env.TIMETABLE_SHARE_KEY;
  process.env.FRONTEND_URL = `${WEB}/`;
  mockSend.mockReset();
  mockSend.mockResolvedValue({ data: { id: 'email-1' }, error: null });
  probe.hits = [];
});
afterEach(() => {
  for (const [k, v] of Object.entries(saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

// ── Downloads from the workspace ────────────────────────────────────────────
describe('GET /api/timetable/workspace/schedules/:id/export', () => {
  it('downloads a PDF, one page per class, named from the title', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const res = await download(exportPath(scheduleId), { token });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/pdf');
    expect(res.headers['content-disposition']).toBe('attachment; filename="option-1-fewest-gaps-class.pdf"');
    expect(await pdfPages(res.body)).toBe(1);
    const byTeacher = await download(exportPath(scheduleId, 'format=pdf&view=teacher'), { token });
    expect(byTeacher.status).toBe(200);
    expect(byTeacher.headers['content-disposition']).toBe('attachment; filename="option-1-fewest-gaps-teacher.pdf"');
    expect(await pdfPages(byTeacher.body)).toBe(2);
  });

  it('downloads an Excel file with "All" and a sheet per teacher', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const res = await download(exportPath(scheduleId, 'format=xlsx&view=teacher'), { token });
    expect(res.status).toBe(200);
    expect(res.headers['content-type']).toBe('application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    expect(res.headers['content-disposition']).toBe('attachment; filename="option-1-fewest-gaps-teacher.xlsx"');
    const book = await sheets(res.body);
    expect(book.worksheets.map((s) => s.name)).toEqual(['All', 'Mr. Patel', 'Test Teacher']);
    expect(book.getWorksheet('Mr. Patel').getCell('A2').text).toBe('Teacher: Mr. Patel');
  });

  it('keeps working after the 3 free timetables are used', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    await useAllFreeRuns(id);
    expect((await download(exportPath(scheduleId, 'format=xlsx&view=room'), { token })).status).toBe(200);
    expect((await download(exportPath(scheduleId), { token })).status).toBe(200);
  });

  it('says plainly when the format or view is not one it makes', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const format = await call('get', exportPath(scheduleId, 'format=docx&view=class'), { token });
    expect(format.status).toBe(400);
    expect(format.body).toEqual({ ok: false, message: 'We make PDF and Excel files. Pick one of those.' });
    const view = await call('get', exportPath(scheduleId, 'format=pdf&view=day'), { token });
    expect(view.status).toBe(400);
    expect(view.body).toEqual({ ok: false, message: 'Pick a view by class, teacher or room.' });
  });

  it('needs the workspace token, and the workspace\'s own timetable', async () => {
    const mine = await makeWorkspace();
    const theirs = await makeWorkspace();
    const scheduleId = await addSchedule(theirs.id);
    expect((await call('get', exportPath(scheduleId))).status).toBe(401);
    const other = await call('get', exportPath(scheduleId), { token: mine.token });
    expect(other.status).toBe(404);
    expect(other.body).toEqual({ ok: false, message: "We couldn't find that timetable." });
    expect((await call('get', exportPath('not-a-uuid'), { token: mine.token })).status).toBe(404);
  });

  it('allows 60 downloads an hour per workspace', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    await seedThisHour(`export:workspace:${id}`, 60);
    const res = await call('get', exportPath(scheduleId), { token });
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'RATE_LIMITED', message: expect.stringMatching(/try again/i) });
  });

  it('allows 2000 downloads a day for everyone, from workspaces and links alike', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const { shareToken } = await shareLink(token, scheduleId);
    await seedToday('export:global:all', 2000);
    const own = await call('get', exportPath(scheduleId, 'format=xlsx&view=class'), { token });
    expect(own.status).toBe(429);
    expect(own.body).toMatchObject({ error: 'RATE_LIMITED', retryAfterSeconds: expect.any(Number) });
    const linked = await call('get', shareExportPath(shareToken, 'format=xlsx&view=class'));
    expect(linked.status).toBe(429);
    expect(linked.body).toMatchObject({ error: 'RATE_LIMITED' });
    // A refused download is given back to the workspace's own count.
    const { rows } = await q('SELECT count FROM timetable_limit_counters WHERE key = $1', [`export:workspace:${id}`]);
    expect(rows.map((r) => r.count)).toEqual([0]);
  });

  it('counts a download against the everyone-cap', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const { shareToken } = await shareLink(token, scheduleId);
    expect((await download(exportPath(scheduleId, 'format=xlsx&view=class'), { token })).status).toBe(200);
    expect((await download(shareExportPath(shareToken, 'format=xlsx&view=class'))).status).toBe(200);
    const { rows } = await q("SELECT count FROM timetable_limit_counters WHERE key = 'export:global:all'");
    expect(rows[0].count).toBe(2);
  });
});

// ── Share links ─────────────────────────────────────────────────────────────
describe('share links', () => {
  it('gives the same link every time, and stores only its hash', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const first = await shareLink(token, scheduleId);
    const again = await shareLink(token, scheduleId);
    expect(again.url).toBe(first.url);
    const { rows } = await q('SELECT * FROM timetable_schedules WHERE id = $1', [scheduleId]);
    expect(rows[0].share_token_hash).toBe(crypto.createHash('sha256').update(first.shareToken).digest('hex'));
    expect(JSON.stringify(rows[0])).not.toContain(first.shareToken);
  });

  it('shows the timetable without a workspace token: names, days and lessons only', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const { shareToken } = await shareLink(token, scheduleId);
    const res = await call('get', `/api/timetable/share/${shareToken}`);
    expect(res.status).toBe(200);
    expect(Object.keys(res.body).sort()).toEqual(['days', 'schoolName', 'sessions', 'setupNames', 'template', 'title']);
    expect(res.body).toMatchObject({ title: 'Option 1: Fewest gaps', schoolName: 'Birch Lane School', template: 'school' });
    expect(res.body.setupNames.groups).toEqual([{ id: 'g4', name: 'Grade 4' }]);
    expect(res.body.days.map((d) => d.label)).toEqual(['Monday', 'Tuesday', 'Wednesday']);
    expect(res.body.sessions).toHaveLength(8);
    const text = JSON.stringify(res.body);
    // No rules, counts or who teaches what; nothing of the workspace but its school's name.
    for (const leak of ['rules', 'perWeek', 'peopleIds', '@example.test', 'Principal', "doesn't teach", 'runsUsed', 'workspace']) {
      expect(text).not.toContain(leak);
    }
    expect(res.headers['cache-control']).toMatch(/no-store/);
  });

  it('downloads from the link without a workspace token, after the free timetables are used too', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const { shareToken } = await shareLink(token, scheduleId);
    await useAllFreeRuns(id);
    const pdf = await download(shareExportPath(shareToken));
    expect(pdf.status).toBe(200);
    expect(pdf.headers['content-type']).toBe('application/pdf');
    expect(pdf.headers['content-disposition']).toBe('attachment; filename="option-1-fewest-gaps-class.pdf"');
    expect(await pdfPages(pdf.body)).toBe(1);
    const xlsx = await download(shareExportPath(shareToken, 'format=xlsx&view=room'));
    expect(xlsx.status).toBe(200);
    expect((await sheets(xlsx.body)).worksheets.map((s) => s.name)).toEqual(['All', 'Gym']);
    const bad = await call('get', shareExportPath(shareToken, 'format=pdf&view=everything'));
    expect(bad.status).toBe(400);
  });

  it('gives 404 for a wrong or malformed token', async () => {
    const wrong = crypto.randomBytes(24).toString('base64url');
    for (const path of [`/api/timetable/share/${wrong}`, shareExportPath(wrong), '/api/timetable/share/short', '/api/timetable/share/x/y/z']) {
      const res = await call('get', path);
      expect(res.status).toBe(404);
      expect(res.body).toEqual({ ok: false, message: GONE });
    }
  });

  it('ends a link when it is turned off; sharing again makes a new one', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const old = await shareLink(token, scheduleId);
    const off = await call('delete', `/api/timetable/workspace/schedules/${scheduleId}/share`, { token });
    expect(off.status).toBe(200);
    expect(off.body).toEqual({ ok: true });
    expect((await call('get', `/api/timetable/share/${old.shareToken}`)).status).toBe(404);
    expect((await call('get', shareExportPath(old.shareToken))).status).toBe(404);
    const { rows } = await q('SELECT share_token_hash, share_version FROM timetable_schedules WHERE id = $1', [scheduleId]);
    expect(rows[0]).toEqual({ share_token_hash: null, share_version: 1 });
    const fresh = await shareLink(token, scheduleId);
    expect(fresh.url).not.toBe(old.url);
    expect((await call('get', `/api/timetable/share/${fresh.shareToken}`)).status).toBe(200);
    expect((await call('get', `/api/timetable/share/${old.shareToken}`)).status).toBe(404);
  });

  it('only shares, or stops sharing, the workspace\'s own timetables', async () => {
    const mine = await makeWorkspace();
    const theirs = await makeWorkspace();
    const scheduleId = await addSchedule(theirs.id);
    expect((await call('post', `/api/timetable/workspace/schedules/${scheduleId}/share`)).status).toBe(401);
    const share = await call('post', `/api/timetable/workspace/schedules/${scheduleId}/share`, { token: mine.token });
    expect(share.status).toBe(404);
    const off = await call('delete', `/api/timetable/workspace/schedules/${scheduleId}/share`, { token: mine.token });
    expect(off.status).toBe(404);
    const { rows } = await q('SELECT share_token_hash FROM timetable_schedules WHERE id = $1', [scheduleId]);
    expect(rows[0].share_token_hash).toBeNull();
  });

  it('dies with the timetable, and with the workspace', async () => {
    const { token, id } = await makeWorkspace();
    const one = await addSchedule(id);
    const two = await addSchedule(id, { title: 'Option 2' });
    const a = await shareLink(token, one);
    const b = await shareLink(token, two);
    expect((await call('delete', `/api/timetable/workspace/schedules/${one}`, { token })).status).toBe(200);
    expect((await call('get', `/api/timetable/share/${a.shareToken}`)).status).toBe(404);
    expect((await call('get', `/api/timetable/share/${b.shareToken}`)).status).toBe(200);
    expect((await call('delete', '/api/timetable/workspace', { token })).status).toBe(200);
    expect((await call('get', `/api/timetable/share/${b.shareToken}`)).status).toBe(404);
  });

  it('gives a working link when the address has the timetable\'s id in upper case', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const upper = await shareLink(token, scheduleId.toUpperCase());
    const opened = await call('get', `/api/timetable/share/${upper.shareToken}`);
    expect(opened.status).toBe(200);
    expect(opened.body.title).toBe('Option 1: Fewest gaps');
    expect((await shareLink(token, scheduleId)).url).toBe(upper.url);
  });

  it('allows 300 views an hour per address', async () => {
    const { token, id } = await makeWorkspace();
    const { shareToken } = await shareLink(token, await addSchedule(id));
    const ip = nextIp();
    await seedThisHour(`shareView:ip:${ip}`, 300);
    const res = await call('get', `/api/timetable/share/${shareToken}`, { ip });
    expect(res.status).toBe(429);
    expect(res.body).toMatchObject({ error: 'RATE_LIMITED', message: expect.any(String) });
  });

  it('allows 30 downloads an hour per address from a link', async () => {
    const { token, id } = await makeWorkspace();
    const { shareToken } = await shareLink(token, await addSchedule(id));
    const ip = nextIp();
    await seedThisHour(`shareExport:ip:${ip}`, 30);
    expect((await call('get', shareExportPath(shareToken), { ip })).status).toBe(429);
  });

  it('counts a link\'s downloads against the owning workspace\'s own limit', async () => {
    const { token, id } = await makeWorkspace();
    const scheduleId = await addSchedule(id);
    const { shareToken } = await shareLink(token, scheduleId);
    const first = await download(shareExportPath(shareToken, 'format=xlsx&view=class'));
    expect(first.status).toBe(200);
    const { rows } = await q("SELECT count FROM timetable_limit_counters WHERE key = $1", [`export:workspace:${id}`]);
    expect(rows[0].count).toBe(1);
    await q("UPDATE timetable_limit_counters SET count = 60 WHERE key = $1", [`export:workspace:${id}`]);
    const res = await call('get', shareExportPath(shareToken, 'format=xlsx&view=class'));
    expect(res.status).toBe(429);
    // The workspace's own download hits the same limit.
    expect((await call('get', exportPath(scheduleId), { token })).status).toBe(429);
  });
});

// ── The PDF renderer fetches nothing ────────────────────────────────────────
describe('the PDF renderer', () => {
  const probeUrl = (path) => `http://127.0.0.1:${probeServer.address().port}/${path}`;
  const hostileHtml = () => `<!DOCTYPE html><html><head><link rel="stylesheet" href="${probeUrl('css')}"></head><body>
    <img src="${probeUrl('img')}"><iframe src="${probeUrl('frame')}"></iframe>
    <p style="background:url(${probeUrl('bg')})">x</p><script>fetch('${probeUrl('js')}')</script></body></html>`;

  // Every print is locked down (utils/pdfGenerator openPage), but an ordinary
  // one may still load a school's images from our storage. Here "our storage"
  // is the probe, so an ordinary print proves the probe hears a fetch.
  const storageImage = () => `<img src="${probeUrl('storage/v1/object/sign/logo.png')}">`;
  const probeIsStorage = () => {
    process.env.SUPABASE_URL = `http://127.0.0.1:${probeServer.address().port}`;
  };

  it('would fetch our storage\'s images in an ordinary print (the probe works)', async () => {
    probeIsStorage();
    await createPDFBuffer(`<!DOCTYPE html><html><body>${storageImage()}</body></html>`);
    expect(probe.hits).toContain('/storage/v1/object/sign/logo.png');
  });

  it('fetches nothing, not even our storage, and runs no script, when locked', async () => {
    probeIsStorage();
    const pdf = await createPDFBuffer(hostileHtml().replace('<body>', `<body>${storageImage()}`), { lockDown: true });
    expect(probe.hits).toEqual([]);
    expect(await pdfPages(pdf)).toBe(1);
  });

  it('prints hostile names as text, fetching nothing, through the free tool', async () => {
    const { token, id } = await makeWorkspace();
    const setup = birchSetup();
    setup.groups[0].name = `<img src="${probeUrl('group')}">`;
    setup.people[0].name = `<script>fetch('${probeUrl('person')}')</script>`;
    setup.places[0].name = `<link rel="stylesheet" href="${probeUrl('place')}">`;
    const scheduleId = await addSchedule(id, { setup, title: `<iframe src="${probeUrl('title')}"></iframe>` });
    for (const view of ['class', 'teacher', 'room']) {
      const res = await download(exportPath(scheduleId, `format=pdf&view=${view}`), { token });
      expect(res.status).toBe(200);
    }
    expect(probe.hits).toEqual([]);
  });
});
