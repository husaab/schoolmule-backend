// Uploaded files, made ready for the reader (design 7, shared context:
// uploads). Files arrive in memory (multer memory storage) and are never
// written to disk or storage: only what is read from them is kept.
//
//   prepareUploads(files) -> { texts: [{ file, page, text }], parts: [contentPart], truncated }
//
// - At most MAX_FILES files of MAX_FILE_BYTES each, and PDFs of at most
//   MAX_PDF_PAGES pages. What a file is comes from its first bytes.
// - A text PDF is read here, page by page (texts). All file text together is
//   capped at MAX_FILE_TEXT_CHARS; `truncated` says when the cap cut it.
// - A scanned PDF (under SCANNED_PDF_MAX_CHARS of text) goes to the model as
//   a file part, and a photo as an image part (re-encoded as a JPEG at most
//   2048 px on its longest side, upright, without its EXIF or GPS).
// Anything it won't take throws UploadError with the plain message.

const LIMITS = require('../../../config/timetableLimits');
const logger = require('../../../logger');
const { textPart, imagePart, filePart } = require('../../openaiChat');
const { UploadError, UPLOAD_MESSAGES } = require('../ai/errors');
const { sniffKind } = require('./sniff');
const { extractPdfText } = require('./extractPdfText');

const MAX_EDGE = 2048;
const MAX_INPUT_PIXELS = 50_000_000;
const JPEG_QUALITY = 85;
const SAME_AS_SENT = { png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp' };

// sharp is a native module; if it can't load, photos go as they came (HEIC can't).
let sharp = null;
try {
  sharp = require('sharp'); // eslint-disable-line global-require
} catch (err) {
  logger.error({ err: err && err.message }, 'sharp could not be loaded; timetable photos are sent as they came');
}

const fileName = (f, i) => {
  const name = String((f && f.originalname) || '').replace(/[\r\n\t]/g, ' ').trim().slice(0, 120);
  return name || `file-${i + 1}`;
};
const textLength = (text) => text.replace(/\s+/g, ' ').trim().length;

async function photoPart(buffer, kind) {
  if (!sharp) {
    if (kind === 'heic') throw new UploadError(UPLOAD_MESSAGES.heic);
    return imagePart(`data:${SAME_AS_SENT[kind]};base64,${buffer.toString('base64')}`);
  }
  try {
    const jpeg = await sharp(buffer, { limitInputPixels: MAX_INPUT_PIXELS, failOn: 'error' })
      .rotate()
      .resize({ width: MAX_EDGE, height: MAX_EDGE, fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: JPEG_QUALITY })
      .toBuffer();
    return imagePart(`data:image/jpeg;base64,${jpeg.toString('base64')}`);
  } catch (err) {
    // The bundled sharp has no HEIC decoder, so a real HEIC photo ends here too.
    throw new UploadError(kind === 'heic' ? UPLOAD_MESSAGES.heic : UPLOAD_MESSAGES.unreadable);
  }
}

async function readPdf(buffer, name) {
  let out;
  try {
    out = await extractPdfText(buffer, { maxPages: LIMITS.MAX_PDF_PAGES });
  } catch {
    throw new UploadError(UPLOAD_MESSAGES.unreadable);
  }
  if (out.pages > LIMITS.MAX_PDF_PAGES) throw new UploadError(UPLOAD_MESSAGES.tooLong);
  const total = out.pageTexts.reduce((n, t) => n + textLength(t), 0);
  if (total < LIMITS.SCANNED_PDF_MAX_CHARS) {
    return { texts: [], part: filePart(name, `data:application/pdf;base64,${buffer.toString('base64')}`) };
  }
  const texts = out.pageTexts
    .map((text, i) => ({ file: name, page: i + 1, text: text.trim() }))
    .filter((t) => t.text);
  return { texts, part: null };
}

async function prepareUploads(files) {
  const list = Array.isArray(files) ? files : [];
  if (list.length > LIMITS.MAX_FILES) throw new UploadError(UPLOAD_MESSAGES.tooMany);

  // Sizes and types first, so nothing is read when any file is refused.
  const checked = list.map((f, i) => {
    const buffer = f && Buffer.isBuffer(f.buffer) ? f.buffer : Buffer.alloc(0);
    if (buffer.length === 0) throw new UploadError(UPLOAD_MESSAGES.unreadable);
    if (buffer.length > LIMITS.MAX_FILE_BYTES) throw new UploadError(UPLOAD_MESSAGES.tooBig);
    const kind = sniffKind(buffer);
    if (!kind) throw new UploadError(UPLOAD_MESSAGES.wrongType);
    return { name: fileName(f, i), buffer, kind };
  });

  const texts = [];
  const parts = [];
  for (const { name, buffer, kind } of checked) {
    if (kind === 'pdf') {
      const pdf = await readPdf(buffer, name);
      texts.push(...pdf.texts);
      if (pdf.part) parts.push(textPart(`The file "${name}" (a scanned PDF):`), pdf.part);
    } else {
      const part = await photoPart(buffer, kind);
      parts.push(textPart(`The file "${name}" (a photo):`), part);
    }
  }

  // The cap on file text: keep whole pages while they fit, then cut the next one.
  let room = LIMITS.MAX_FILE_TEXT_CHARS;
  let truncated = false;
  const kept = [];
  for (const t of texts) {
    if (room <= 0) {
      truncated = true;
      break;
    }
    if (t.text.length > room) {
      kept.push({ ...t, text: t.text.slice(0, room) });
      truncated = true;
      room = 0;
      continue;
    }
    kept.push(t);
    room -= t.text.length;
  }
  return { texts: kept, parts, truncated };
}

module.exports = { prepareUploads };
