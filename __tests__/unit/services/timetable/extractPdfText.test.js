// Unit: reading the text of an uploaded PDF on the server (unpdf, in a child
// process with a memory cap, so a heavy or hostile file can't hold up or
// exhaust the server).

const { extractPdfText, PdfReadError, PdfTooBigError } = require('../../../../services/timetable/files/extractPdfText');
const { textPdf, pagesPdf, scannedPdf, corruptPdf, bombPdf } = require('./fileFixtures');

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
});
