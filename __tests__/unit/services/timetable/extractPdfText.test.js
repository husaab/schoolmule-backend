// Unit: reading the text of an uploaded PDF on the server (unpdf, in a worker
// thread so a heavy or hostile file can't hold up the server).

const { extractPdfText, PdfReadError } = require('../../../../services/timetable/files/extractPdfText');
const { textPdf, pagesPdf, scannedPdf, corruptPdf } = require('./fileFixtures');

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
});
