// Unit: the count of what a PDF's compressed streams open up to, made
// before any PDF reader sees the file.

const zlib = require('zlib');
const { decodedSize } = require('../../../../services/timetable/files/pdfBudget');
const { nestedPdf } = require('./fileFixtures');

const MB = 1024 * 1024;
const pdfOf = (bodies, eol = '\n') => Buffer.concat([
  Buffer.from('%PDF-1.4\n', 'latin1'),
  ...bodies.flatMap((body, i) => [
    Buffer.from(`${i + 1} 0 obj <</Length ${body.length}/Filter/FlateDecode>> stream${eol}`, 'latin1'),
    body,
    Buffer.from('\nendstream endobj\n', 'latin1'),
  ]),
]);

describe('decodedSize', () => {
  it('adds up what every Flate stream opens up to', async () => {
    const pdf = pdfOf([zlib.deflateSync(Buffer.alloc(1000)), zlib.deflateSync(Buffer.alloc(2500))]);
    expect(await decodedSize(pdf, 50 * MB)).toBe(3500);
  });

  it('stops counting past the limit', async () => {
    const pdf = pdfOf([zlib.deflateSync(Buffer.alloc(3 * MB)), zlib.deflateSync(Buffer.alloc(3 * MB))]);
    expect(await decodedSize(pdf, 5 * MB)).toBe(Infinity);
    expect(await decodedSize(pdf, 7 * MB)).toBe(6 * MB);
  });

  it('finds the data where PDF.js does: after the first CR, LF or CR LF that follows "stream"', async () => {
    const body = zlib.deflateSync(Buffer.alloc(1000));
    for (const eol of ['\n', '\r\n', '\r', ' \n', '  \r\n']) expect(await decodedSize(pdfOf([body], eol), 50 * MB)).toBe(1000);
  });

  it('does not judge the window size in the header, as PDF.js does not', async () => {
    const body = zlib.deflateSync(Buffer.alloc(1000));
    // CMF 0x88 with its matching check byte.
    let flg = 0;
    while (((0x88 << 8) | flg) % 31 !== 0) flg += 1;
    const odd = Buffer.concat([Buffer.from([0x88, flg]), body.subarray(2)]);
    expect(await decodedSize(pdfOf([odd]), 50 * MB)).toBe(1000);
  });

  it('refuses a file that makes it inflate more than 4 times its own size', async () => {
    const pdf = nestedPdf(50, 1);
    expect(await decodedSize(pdf, 50 * MB)).toBe(Infinity);
    // One pass over the same tail is fine.
    expect(await decodedSize(nestedPdf(1, 1), 50 * MB)).toBe(0);
  });

  it('skips streams that are not zlib data', async () => {
    expect(await decodedSize(pdfOf([Buffer.from('BT (plain text) Tj ET')]), 50 * MB)).toBe(0);
  });

  it('refuses more streams than any 10-page PDF has', async () => {
    const one = zlib.deflateSync(Buffer.from('x'));
    expect(await decodedSize(pdfOf(Array.from({ length: 5000 }, () => one)), 50 * MB)).toBe(5000);
    expect(await decodedSize(pdfOf(Array.from({ length: 5001 }, () => one)), 50 * MB)).toBe(Infinity);
  });
});
