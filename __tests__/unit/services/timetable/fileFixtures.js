// Uploads for the timetable reader's tests, made on the fly (no binary files
// in the repo): text PDFs and scanned-looking PDFs with pdf-lib, photos with
// sharp. Shaped like multer's memory-storage files.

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
const upload = (originalname, buffer, mimetype = 'application/octet-stream') => ({
  fieldname: 'files',
  originalname,
  mimetype,
  size: buffer.length,
  buffer,
});

module.exports = { textPdf, pagesPdf, scannedPdf, png, jpeg, heic, corruptPdf, upload };
