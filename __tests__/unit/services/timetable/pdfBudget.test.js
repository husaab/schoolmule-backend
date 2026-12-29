// Unit: the count of what a PDF's compressed streams open up to, made
// before any PDF reader sees the file.

const zlib = require('zlib');
const { decodedSize } = require('../../../../services/timetable/files/pdfBudget');

const MB = 1024 * 1024;
const pdfOf = (bodies) => Buffer.concat([
  Buffer.from('%PDF-1.4\n', 'latin1'),
  ...bodies.flatMap((body, i) => [
    Buffer.from(`${i + 1} 0 obj <</Length ${body.length}/Filter/FlateDecode>> stream\n`, 'latin1'),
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

  it('skips streams that are not zlib data', async () => {
    expect(await decodedSize(pdfOf([Buffer.from('BT (plain text) Tj ET')]), 50 * MB)).toBe(0);
  });

  it('refuses more streams than any 10-page PDF has', async () => {
    const one = zlib.deflateSync(Buffer.from('x'));
    expect(await decodedSize(pdfOf(Array.from({ length: 5000 }, () => one)), 50 * MB)).toBe(5000);
    expect(await decodedSize(pdfOf(Array.from({ length: 5001 }, () => one)), 50 * MB)).toBe(Infinity);
  });
});
