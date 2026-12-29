// Uploads for the timetable reader's tests, made on the fly (no binary files
// in the repo): text PDFs and scanned-looking PDFs with pdf-lib, photos with
// sharp. Shaped like multer's memory-storage files.

const zlib = require('zlib');
const { PDFDocument, StandardFonts } = require('pdf-lib');
const sharp = require('sharp');

// PDF readers drop text that runs off the page, so long lines are wrapped.
const wrap = (line, width = 90) => {
  const out = [];
  let current = '';
  for (const word of line.split(' ')) {
    if (current && `${current} ${word}`.length > width) {
      out.push(current);
      current = word;
    } else current = current ? `${current} ${word}` : word;
  }
  out.push(current);
  return out;
};

/** A PDF with one page per entry of `pages`, each holding that text. */
async function textPdf(pages) {
  const doc = await PDFDocument.create();
  const font = await doc.embedFont(StandardFonts.Helvetica);
  for (const text of pages) {
    const page = doc.addPage([612, 792]);
    const lines = String(text).split('\n').flatMap((l) => wrap(l));
    lines.forEach((line, i) => page.drawText(line, { x: 40, y: 760 - i * 14, size: 10, font }));
  }
  return Buffer.from(await doc.save());
}

/** A PDF of `n` pages with a few words each. */
const pagesPdf = (n) => textPdf(Array.from({ length: n }, (_, i) => `Page ${i + 1}`));

/** A plain PNG photo. */
const png = (width = 64, height = 48) =>
  sharp({ create: { width, height, channels: 3, background: { r: 240, g: 240, b: 230 } } }).png().toBuffer();

const jpeg = () => sharp({ create: { width: 32, height: 32, channels: 3, background: '#cccccc' } }).jpeg().toBuffer();

/** A "scanned" PDF: a picture of a page and no text. */
async function scannedPdf() {
  const doc = await PDFDocument.create();
  const image = await doc.embedPng(await png(200, 260));
  const page = doc.addPage([612, 792]);
  page.drawImage(image, { x: 0, y: 0, width: 612, height: 792 });
  return Buffer.from(await doc.save());
}

/** The first bytes of a HEIC photo (an ftyp box with brand heic) and some filler. */
const heic = () =>
  Buffer.concat([Buffer.from([0, 0, 0, 0x18]), Buffer.from('ftypheic', 'latin1'), Buffer.from('\0\0\0\0mif1heic', 'latin1'), Buffer.alloc(64, 1)]);

const corruptPdf = () => Buffer.from('%PDF-1.7\n1 0 obj << /Type /Catalog >>\nthis is not really a pdf\n', 'latin1');

/** A multer memory-storage file. */
/**
 * A "Flate bomb": a small PDF whose one content stream inflates to `mb` MB of
 * zeros. Deflated a megabyte at a time, so making it never holds the zeros.
 */
// zlib's checksum, for a stream put together by hand.
function adler32(bufs) {
  let a = 1;
  let b = 0;
  for (const buf of bufs) {
    for (let i = 0; i < buf.length; i += 1) {
      a = (a + buf[i]) % 65521;
      b = (b + a) % 65521;
    }
  }
  return ((b << 16) | a) >>> 0;
}

/**
 * A PDF whose one content stream opens up to `mb` MB of zeros. With
 * `hideEnd`, the compressed data starts with a stored block holding the
 * word "endstream", so a scan that stops at that word sees almost nothing.
 */
async function bombPdf(mb, { hideEnd = false } = {}) {
  const chunks = [];
  const deflate = hideEnd ? zlib.createDeflateRaw({ level: 9 }) : zlib.createDeflate({ level: 9 });
  deflate.on('data', (c) => chunks.push(c));
  const zero = Buffer.alloc(1024 * 1024);
  for (let n = 0; n < mb; n += 1) {
    if (!deflate.write(zero)) await new Promise((r) => deflate.once('drain', r));
  }
  await new Promise((r) => deflate.end(r));
  let body = Buffer.concat(chunks);
  if (hideEnd) {
    const word = Buffer.from('\nendstream\n', 'latin1');
    const stored = Buffer.alloc(5);
    stored.writeUInt8(0, 0); // not the last block, stored
    stored.writeUInt16LE(word.length, 1);
    stored.writeUInt16LE(~word.length & 0xffff, 3);
    // The checksum of what it opens to: the word, then the zeros.
    const sum = adler32([word, ...Array.from({ length: mb }, () => zero)]);
    const tail = Buffer.alloc(4);
    tail.writeUInt32BE(sum, 0);
    body = Buffer.concat([Buffer.from([0x78, 0x01]), stored, word, body, tail]);
  }
  const head = [
    '%PDF-1.4\n',
    '1 0 obj <</Type/Catalog/Pages 2 0 R>> endobj\n',
    '2 0 obj <</Type/Pages/Kids[3 0 R]/Count 1>> endobj\n',
    '3 0 obj <</Type/Page/Parent 2 0 R/MediaBox[0 0 612 792]/Contents 4 0 R/Resources<<>>>> endobj\n',
    `4 0 obj <</Length ${body.length}/Filter/FlateDecode>> stream\n`,
  ].join('');
  return Buffer.concat([Buffer.from(head, 'latin1'), body, Buffer.from('\nendstream endobj\ntrailer <</Root 1 0 R>>\n%%EOF\n', 'latin1')]);
}

const upload = (originalname, buffer, mimetype = 'application/octet-stream') => ({
  fieldname: 'files',
  originalname,
  mimetype,
  size: buffer.length,
  buffer,
});

module.exports = { textPdf, pagesPdf, scannedPdf, png, jpeg, heic, corruptPdf, bombPdf, upload };
