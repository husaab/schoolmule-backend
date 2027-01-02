// Unit: reading the text of an uploaded PDF on the server (unpdf, in a child
// process with a memory cap, so a heavy or hostile file can't hold up or
// exhaust the server).

const { extractPdfText, PdfReadError, PdfTooBigError } = require('../../../../services/timetable/files/extractPdfText');
const { decodedSize } = require('../../../../services/timetable/files/pdfBudget');
const crypto = require('crypto');
const path = require('path');
const { fork } = require('child_process');
const { textPdf, pagesPdf, scannedPdf, corruptPdf, bombPdf, nestedPdf } = require('./fileFixtures');

describe('extractPdfText', () => {
  it('reads the text of every page, page by page', async () => {
    const pdf = await textPdf(['Grade 4 has Math 5 times a week.', 'Ms. Lee teaches it.']);
    const out = await extractPdfText(pdf);
    expect(out.pages).toBe(2);
    expect(out.pageTexts).toHaveLength(2);
    expect(out.pageTexts[0]).toContain('Grade 4 has Math 5 times a week.');
    expect(out.pageTexts[1]).toContain('Ms. Lee teaches it.');
    expect(out.text).toContain('Grade 4 has Math 5 times a week.');
    expect(out.text).toContain('Ms. Lee teaches it.');
  });

  it('counts the pages of a long PDF without reading its text', async () => {
    const out = await extractPdfText(await pagesPdf(11), { maxPages: 10 });
    expect(out.pages).toBe(11);
    expect(out.pageTexts).toEqual([]);
    expect(out.text).toBe('');
  });

  it('gives almost no text for a scanned page', async () => {
    const out = await extractPdfText(await scannedPdf());
    expect(out.pages).toBe(1);
    expect(out.text.replace(/\s/g, '').length).toBeLessThan(200);
  });

  it('refuses a file that is not a readable PDF', async () => {
    await expect(extractPdfText(corruptPdf())).rejects.toBeInstanceOf(PdfReadError);
    await expect(extractPdfText(Buffer.alloc(0))).rejects.toBeInstanceOf(PdfReadError);
    await expect(extractPdfText(Buffer.from('not a pdf at all'))).rejects.toBeInstanceOf(PdfReadError);
  });

  it('gives up on a PDF that takes too long', async () => {
    const pdf = await textPdf(['Some text']);
    await expect(extractPdfText(pdf, { timeoutMs: 1 })).rejects.toBeInstanceOf(PdfReadError);
  });

  it('refuses a PDF whose streams open up past 50 MB, before PDF.js reads it, and quickly', async () => {
    const pdf = await bombPdf(60);
    expect(pdf.length).toBeLessThan(200 * 1024);
    const started = Date.now();
    const err = await extractPdfText(pdf, { maxPages: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(PdfTooBigError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('finds the end of a compressed stream from the data itself, not the word "endstream"', async () => {
    const pdf = await bombPdf(60, { hideEnd: true });
    const err = await extractPdfText(pdf, { maxPages: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(PdfTooBigError);
    // Refused by the count before any reader started, not by the reader's memory cap.
    expect(err.message).toBe('The PDF opens up to more than the server will read');
  });

  it.each([
    ['a space before the line end', { eol: ' \n' }],
    ['a line end of CR only', { eol: '\r' }],
    ['CR LF', { eol: '\r\n' }],
    ['a zlib header claiming a window PDF.js ignores (CMF 0x88)', { cmf: 0x88 }],
  ])('counts a bomb with %s', async (_name, form) => {
    const err = await extractPdfText(await bombPdf(60, form), { maxPages: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(PdfTooBigError);
    expect(err.message).toBe('The PDF opens up to more than the server will read');
  });

  it("stops a bomb the count can't open with the reader's memory cap, and this process stays flat", async () => {
    // An empty stored block written LEN=0/NLEN=0 first: zlib refuses it, PDF.js reads past it.
    const pdf = await bombPdf(300, { lenient: true });
    expect(await decodedSize(pdf, 50 * 1024 * 1024)).toBeLessThan(1024);
    const before = process.memoryUsage.rss();
    let peak = before;
    const timer = setInterval(() => {
      peak = Math.max(peak, process.memoryUsage.rss());
    }, 10);
    const err = await extractPdfText(pdf, { maxPages: 10, memoryMb: 200 }).catch((e) => e);
    clearInterval(timer);
    expect(err).toBeInstanceOf(PdfTooBigError);
    expect(err.message).toBe('The PDF needed more memory than its reader may use');
    expect((peak - before) / (1024 * 1024)).toBeLessThan(50);
  });

  it('refuses nested streams that share one tail within a bounded time', async () => {
    const pdf = nestedPdf(200, 1);
    const started = Date.now();
    const err = await extractPdfText(pdf, { maxPages: 10 }).catch((e) => e);
    expect(err).toBeInstanceOf(PdfTooBigError);
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('does none of the work in this process: little CPU here, and its timers and thread pool stay on time', async () => {
    const pdf = nestedPdf(400, 9);
    const cpuBefore = process.cpuUsage();
    let worst = 0;
    let last = Date.now();
    const timer = setInterval(() => {
      const now = Date.now();
      worst = Math.max(worst, now - last - 10);
      last = now;
    }, 10);
    const reading = extractPdfText(pdf, { maxPages: 10 }).catch((e) => e);
    // A 1-iteration hash queued on the thread pool during the read.
    await new Promise((r) => setTimeout(r, 100));
    const queued = Date.now();
    const poolMs = await new Promise((resolve) => crypto.pbkdf2('x', 'y', 1, 32, 'sha256', () => resolve(Date.now() - queued)));
    expect(await reading).toBeInstanceOf(PdfTooBigError);
    clearInterval(timer);
    const cpu = process.cpuUsage(cpuBefore);
    // Counting this file's streams here took about 2.4 s of CPU; the child does it now.
    expect((cpu.user + cpu.system) / 1000).toBeLessThan(400);
    expect(worst).toBeLessThan(200);
    expect(poolMs).toBeLessThan(200);
  });

  it('cuts the text to 30,000 characters in the reader, and says so', async () => {
    const line = 'Grade 4 has Math five times a week with Ms. Lee in Room 12. ';
    const pdf = await textPdf(Array.from({ length: 10 }, () => line.repeat(70)));
    const out = await extractPdfText(pdf, { maxPages: 10 });
    expect(out.text.length).toBeLessThanOrEqual(30000 + 2 * 9);
    expect(out.pageTexts.join('').length).toBeLessThanOrEqual(30000);
    expect(out.truncated).toBe(true);
    const small = await extractPdfText(await textPdf(['Some text']));
    expect(small.truncated).toBe(false);
  });

  it('still reads a PDF whose streams open up to less than the cap', async () => {
    const out = await extractPdfText(await bombPdf(2), { maxPages: 10 });
    expect(out.pages).toBe(1);
  });

  it('stops the reader when it uses more memory than its cap, without harming this process', async () => {
    // A cap below what any Node process uses: the reader's watchdog stops it at once.
    const pdf = await textPdf(['Some text']);
    await expect(extractPdfText(pdf, { memoryMb: 1 })).rejects.toBeInstanceOf(PdfTooBigError);
    // The next PDF is read as usual.
    expect((await extractPdfText(pdf)).pages).toBe(1);
  });

  describe('the reader process on its own', () => {
    const CHILD = path.join(__dirname, '../../../../services/timetable/files/pdfChild.js');
    const start = (deadlineMs) => {
      const child = fork(CHILD, ['384', String(deadlineMs)], {
        serialization: 'advanced',
        stdio: ['ignore', 'ignore', 'ignore', 'ipc'],
        env: { PATH: process.env.PATH || '' },
      });
      const exited = new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
      const ready = new Promise((resolve) => child.once('message', resolve));
      return { child, exited, ready };
    };

    it('ends itself past its deadline, even when nobody stops it', async () => {
      const { exited, ready } = start(300);
      await ready;
      const started = Date.now();
      expect(await exited).toEqual({ code: null, signal: 'SIGTERM' });
      expect(Date.now() - started).toBeLessThan(2000);
    });

    it('ends itself when the API goes away', async () => {
      const { child, exited, ready } = start(60000);
      await ready;
      child.disconnect();
      expect(await exited).toEqual({ code: 1, signal: null });
    });
  });
});
