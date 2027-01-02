// The PDFs are web pages printed by a real Chrome on the API server, and some
// templates print what people typed as it is. So the page may not run scripts,
// and may load nothing but the school's own images from our storage. Printed
// here with the real browser, against two servers of the test's own: one stands
// in for the storage, the other for anywhere else.
const http = require('http');
const fs = require('fs');
const path = require('path');
const puppeteer = require('puppeteer');
const sharp = require('sharp');
const { PDFDocument } = require('pdf-lib');
const { getReportCardHTML } = require('../../../templates/reportCardTemplate');
const { getAlHaadiReportCardJKHTML } = require('../../../templates/alHaadiReportCardJKTemplate');
const { createPDFBuffer, createPDFBuffers, createPNGBuffer, launchPDFBrowser } = require('../../../utils/pdfGenerator');

jest.setTimeout(60000);

const listen = (handler) => new Promise((resolve) => {
  const server = http.createServer(handler).listen(0, '127.0.0.1', () => resolve(server));
});

describe('printing a page', () => {
  const before = process.env.SUPABASE_URL;
  let storage, elsewhere, STORAGE, ELSEWHERE, logo, font;
  const served = [];
  const reached = [];

  beforeAll(async () => {
    logo = await sharp({ create: { width: 60, height: 40, channels: 3, background: '#0a783c' } }).png().toBuffer();
    font = fs.readFileSync(path.join(__dirname, '../../../templates/assets/fonts/mulish-latin-400.woff2'));
    storage = await listen((req, res) => {
      served.push(req.url);
      res.setHeader('Access-Control-Allow-Origin', '*');
      const isFont = req.url.includes('.woff2');
      res.setHeader('Content-Type', isFont ? 'font/woff2' : 'image/png');
      res.end(isFont ? font : logo);
    });
    elsewhere = await listen((req, res) => { reached.push(req.url); res.setHeader('Content-Type', 'text/html'); res.end('<p>elsewhere</p>'); });
    STORAGE = `http://localhost:${storage.address().port}`;
    ELSEWHERE = `http://127.0.0.1:${elsewhere.address().port}`;
    process.env.SUPABASE_URL = STORAGE;
  });
  afterAll(() => {
    storage.close();
    elsewhere.close();
    if (before === undefined) delete process.env.SUPABASE_URL; else process.env.SUPABASE_URL = before;
  });
  beforeEach(() => { served.length = 0; reached.length = 0; });

  const pageCount = async (pdf) => (await PDFDocument.load(pdf)).getPageCount();

  it("prints a report card with the school's logo from storage and its web fonts", async () => {
    const signed = '/storage/v1/object/sign/school-assets/MAPLE/logo.png?token=abc';
    const html = getReportCardHTML({
      schoolInfo: { name: 'Maple Grove Academy' }, schoolAssets: { logoUrl: `${STORAGE}${signed}` },
      student: { name: 'Adam Test', grade: '5', oen: '', homeroomTeacher: 'Ms. Rivera', daysOfAbsence: 0 },
      feedbacks: [], subjects: [{ subject: 'Mathematics', grade: 86 }], term: 'Term 1', generatedDate: 'Nov 6, 2026',
    }).replace('<style>', `<style>
      @font-face { font-family: 'FromStorage'; src: url(${STORAGE}/storage/v1/object/public/fonts/mulish.woff2) format('woff2'); }
      @font-face { font-family: 'Inlined'; src: url(data:font/woff2;base64,${font.toString('base64')}) format('woff2'); }
      .school-name { font-family: 'FromStorage' !important; } .report-title { font-family: 'Inlined' !important; }`);
    const pdf = await createPDFBuffer(html);
    expect(served.sort()).toEqual(['/storage/v1/object/public/fonts/mulish.woff2', signed]);
    const text = Buffer.from(pdf).toString('latin1');
    expect(text).toMatch(/\/Subtype\s*\/Image/); // the logo is on the page
    expect(text).toMatch(/Mulish/); // and so is the lettering
  });

  describe('with a page of its own typed into a name', () => {
    // Every way a name can make the browser ask for something, and a script that shows it ran.
    const typed = () => `Counting
      <script>for (let i = 0; i < 4; i += 1) document.body.insertAdjacentHTML('beforeend', '<div style="break-before:page">ran</div>'); fetch('${ELSEWHERE}/script');</script>
      <img src="${ELSEWHERE}/img" onerror="document.body.insertAdjacentHTML('beforeend', '<div style=&quot;break-before:page&quot;>ran</div>')">
      <iframe src="${ELSEWHERE}/iframe"></iframe>
      <iframe srcdoc="<script>new Image().src='${ELSEWHERE}/srcdoc'</script>"></iframe>
      <iframe sandbox="allow-scripts" src="data:text/html,<script>new Image().src='${ELSEWHERE}/data-frame'</script><img src='${ELSEWHERE}/data-frame-img'>"></iframe>
      <object data="${ELSEWHERE}/object"></object><embed src="${ELSEWHERE}/embed"><video src="${ELSEWHERE}/video"></video>
      <link rel="stylesheet" href="${ELSEWHERE}/css"><link rel="prefetch" href="${ELSEWHERE}/prefetch"><link rel="preload" as="image" href="${ELSEWHERE}/preload">
      <style>@import url(${ELSEWHERE}/import); .learning-goal { background-image: url(${ELSEWHERE}/background); }</style>
      <img src="file:///etc/hosts"><img src="${STORAGE}/rest/v1/users">`;
    const report = (name) => getAlHaadiReportCardJKHTML({
      schoolInfo: { name: 'Maple Grove Academy' }, schoolAssets: {}, student: { name: 'Adam Test', grade: 'JK' }, term: 'Term 1',
      domains: [{ domainId: 'd1', name: 'Mathematics', skills: [{ skillId: 's1', name }] }],
      ratingMapTerm1: {}, ratingMapTerm2: {}, commentMap: {}, learningSkills: [], generatedDate: 'Nov 6, 2026',
    });

    it('does run and reach out in an ordinary browser page, so the tests below mean something', async () => {
      const browser = await puppeteer.launch({ headless: 'new', args: ['--no-sandbox'] });
      try {
        const page = await browser.newPage();
        await page.setContent(report(typed()), { waitUntil: 'networkidle0' });
        expect(await pageCount(await page.pdf({ format: 'A4' }))).toBeGreaterThan(await pageCount(await createPDFBuffer(report('Counting'))) + 3);
        expect(reached).toEqual(expect.arrayContaining(['/script', '/img', '/iframe', '/srcdoc', '/data-frame', '/css', '/prefetch', '/background']));
      } finally {
        await browser.close();
      }
    });

    it.each([
      ['one PDF', async (html) => createPDFBuffer(html)],
      ['several PDFs', async (html) => (await createPDFBuffers([html, html]))[1]],
      ['a PDF in a browser that prints many', async (html) => {
        const browser = await launchPDFBrowser();
        try { return await createPDFBuffer(html, { browser }); } finally { await browser.close(); }
      }],
    ])('%s: no script runs and nothing is asked for', async (_way, print) => {
      const plain = await pageCount(await print(report('Counting')));
      const pages = await pageCount(await print(report(typed())));
      expect(pages).toBeLessThanOrEqual(plain + 1); // the empty frames take some room
      await new Promise((resolve) => setTimeout(resolve, 300)); // a prefetch goes last
      expect(reached).toEqual([]);
      expect(served).toEqual([]);
    });

    it('a picture of the page: the same', async () => {
      const png = await createPNGBuffer(report(typed()), { width: 600, height: 800 });
      expect((await sharp(png).metadata()).width).toBe(600);
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect([...reached, ...served]).toEqual([]);
    });
  });

  it('is the only way a page is opened on the server', () => {
    const files = (dir) => fs.readdirSync(dir, { withFileTypes: true })
      .flatMap((f) => (f.isDirectory() ? files(path.join(dir, f.name)) : f.name.endsWith('.js') ? [path.join(dir, f.name)] : []));
    const root = path.join(__dirname, '../../..');
    const opening = ['controllers', 'services', 'utils', 'workers', 'templates'].flatMap((dir) => files(path.join(root, dir)))
      .filter((file) => /\.newPage\(|puppeteer\.launch\(/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(root, file));
    // The report engine runs our own script in its page and has a lock-down of its own.
    expect(opening.sort()).toEqual(['services/reportEngine/render.js', 'utils/pdfGenerator.js']);
  });

  it('prints with no storage configured, and then allows no host at all', async () => {
    delete process.env.SUPABASE_URL;
    try {
      expect(await pageCount(await createPDFBuffer(`<p>Hello</p><img src="${STORAGE}/storage/v1/object/public/logo.png">`))).toBe(1);
      expect(served).toEqual([]);
    } finally {
      process.env.SUPABASE_URL = STORAGE;
    }
  });
});
