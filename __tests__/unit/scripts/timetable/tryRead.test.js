// scripts/timetable/tryRead.js: the owner's live prompt-tuning script. The
// model is never called: global.fetch answers with the read tests' canned
// replies, and the child process below has no network at all.

const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { main, NO_KEY } = require('../../../../scripts/timetable/tryRead');
const { K8_TEXT, GRADE4_TEXT, k8Reply, grade4Reply, stubModel, sentBodies } = require('../../services/timetable/readFixtures');
const { textPdf, png, heic } = require('../../services/timetable/fileFixtures');
const { UPLOAD_MESSAGES } = require('../../../../services/timetable/ai/errors');

const SCRIPT = path.resolve(__dirname, '../../../../scripts/timetable/tryRead.js');

let dir;
const realFetch = global.fetch;
const realKey = process.env.OPENAI_API_KEY;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'try-read-'));
  process.env.OPENAI_API_KEY = 'sk-test-not-real';
});
afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  global.fetch = realFetch;
  if (realKey === undefined) delete process.env.OPENAI_API_KEY;
  else process.env.OPENAI_API_KEY = realKey;
});

const write = (name, content) => {
  const file = path.join(dir, name);
  fs.writeFileSync(file, content);
  return file;
};

/** Runs main and keeps what it printed. */
async function run(argv) {
  const printed = { out: [], err: [] };
  const code = await main(argv, { out: (s) => printed.out.push(s), err: (s) => printed.err.push(s) });
  return { code, out: printed.out.join('\n'), err: printed.err.join('\n') };
}

const userText = (body) => {
  const { content } = body.messages.find((m) => m.role === 'user');
  return typeof content === 'string' ? content : content.filter((p) => p.type === 'text').map((p) => p.text).join('\n');
};

describe('tryRead.js', () => {
  it('reads a text file and prints the setup, the questions and the quick check', async () => {
    stubModel(k8Reply());
    const res = await run([write('k8.txt', K8_TEXT)]);
    expect(res.code).toBe(0);
    expect(res.err).toBe('');
    expect(res.out).toMatch(/^Read k8\.txt \(text\) with \S+, template school\./);
    expect(res.out).toContain('Summary: We found 10 classes, 14 teachers and 4 rules from your words');
    expect(res.out).toContain('  Monday: 8:30-15:00; breaks: Recess 9:50-10:05, Lunch 12:05-12:45, Dhuhr 12:45-13:00');
    expect(res.out).toContain('Groups (10): JK, SK, Grade 1, Grade 2');
    expect(res.out).toContain('  Gym: 2 a week; Grade 7, Grade 8; Mr. Patel; in Gym');
    expect(res.out).toContain("  [Must] Mr. Patel doesn't teach on Wednesdays (availability)");
    expect(res.out).toContain('      from: "Mr. Patel doesn\'t work Wednesdays."');
    expect(res.out).toContain('Questions (3):\n  1. JK has 25 periods left. How should they split?\n     a) Spread them over the core subjects');
    expect(res.out).toContain('Quick check: it fits\n  ok  Every class:');
    expect(res.out).toContain('Model calls: 1. Tokens: 1200 in (100 cached), 300 out.');
    // The real read path: one model call, with the words of the file in it.
    expect(global.fetch).toHaveBeenCalledTimes(1);
    expect(global.fetch.mock.calls[0][0]).toBe('https://api.openai.com/v1/chat/completions');
    expect(userText(sentBodies()[0])).toContain('Mr. Patel doesn');
  });

  it('reads a PDF on this machine and sends the model its text, not the file', async () => {
    stubModel(grade4Reply());
    const res = await run([write('week.pdf', await textPdf([`${GRADE4_TEXT}\nThat is the whole week for Grade 4.`]))]);
    expect(res.code).toBe(0);
    expect(res.out).toMatch(/^Read week\.pdf \(pdf\)/);
    expect(res.out).toContain('Groups (1): Grade 4');
    const { content } = sentBodies()[0].messages.find((m) => m.role === 'user');
    expect(JSON.stringify(content)).not.toMatch(/"type":"(file|image_url)"/);
    expect(userText(sentBodies()[0])).toContain('Ms. Lee teaches Quran');
  });

  it('sends a photo as an image, and refuses HEIC as the site does', async () => {
    stubModel(grade4Reply());
    const photo = await run([write('board.png', await png()), '--template', 'school']);
    expect(photo.code).toBe(0);
    expect(photo.out).toMatch(/^Read board\.png \(png\)/);
    const { content } = sentBodies()[0].messages.find((m) => m.role === 'user');
    expect(content.filter((p) => p.type === 'image_url')).toHaveLength(1);

    global.fetch = jest.fn();
    const refused = await run([write('board.heic', heic())]);
    expect(refused.code).toBe(1);
    expect(refused.err).toBe(UPLOAD_MESSAGES.heic);
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('prints the whole ReadResult with --json', async () => {
    stubModel(k8Reply());
    const res = await run([write('k8.txt', K8_TEXT), '--json']);
    expect(res.code).toBe(0);
    const result = JSON.parse(res.out);
    expect(Object.keys(result).sort()).toEqual(['assumptions', 'questions', 'quickCheck', 'setup', 'summary', 'unhandled']);
    expect(result.setup.groups).toHaveLength(10);
  });

  it('passes the template on', async () => {
    stubModel(grade4Reply());
    const res = await run([write('camp.txt', GRADE4_TEXT), '--template=camp']);
    expect(res.code).toBe(0);
    expect(res.out).toContain('template camp.');
    expect(res.out).toMatch(/The week \(camp, /);
  });

  it('says what is wrong with how it was asked', async () => {
    global.fetch = jest.fn();
    expect(await run([])).toMatchObject({ code: 2, err: expect.stringMatching(/^Give a file to read\.\nUsage: /) });
    expect(await run(['a.txt', '--template', 'zoo'])).toMatchObject({ code: 2, err: expect.stringMatching(/^Pick a template: school, camp, event or league\./) });
    expect(await run(['a.txt', 'b.txt'])).toMatchObject({ code: 2, err: expect.stringMatching(/^Give one file\./) });
    expect(await run(['--help'])).toMatchObject({ code: 0, out: expect.stringMatching(/^Usage: /) });
    expect(await run([path.join(dir, 'missing.txt')])).toMatchObject({ code: 1, err: `Can't open ${path.join(dir, 'missing.txt')}.` });
    expect(await run([write('long.txt', 'a'.repeat(8001))])).toMatchObject({ code: 1, err: 'Paste up to 8,000 characters. This file has 8,001.' });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('stops with a plain message when OPENAI_API_KEY is not set', async () => {
    delete process.env.OPENAI_API_KEY;
    global.fetch = jest.fn();
    const res = await run([write('k8.txt', K8_TEXT)]);
    expect(res).toEqual({ code: 1, out: '', err: NO_KEY });
    expect(global.fetch).not.toHaveBeenCalled();
  });

  it('never reads a .env file: run with one beside it and no key, it still stops', () => {
    // A .env in the folder it runs from, holding a made-up key, and no network at all.
    write('.env', 'OPENAI_API_KEY=sk-from-a-dotenv-file-not-real\n');
    const noNetwork = write('no-network.js', "global.fetch = () => { throw new Error('No network in this test'); };\n");
    const env = { ...process.env };
    delete env.OPENAI_API_KEY;
    const child = spawnSync(process.execPath, ['--require', noNetwork, SCRIPT, write('k8.txt', K8_TEXT)], {
      cwd: dir, env, encoding: 'utf8', timeout: 20000,
    });
    expect(child.status).toBe(1);
    expect(child.stderr.trim()).toBe(NO_KEY);
    expect(child.stdout).toBe('');
  });
});
