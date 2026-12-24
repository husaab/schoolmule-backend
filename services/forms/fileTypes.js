// services/forms/fileTypes.js
//
// What a family may attach to a form: documents and photos, never anything
// that runs. The name decides the type we store and serve; the first bytes
// must not contradict it. Pure.

const IMAGE = 'image';
const OFFICE = 'application/vnd.openxmlformats-officedocument';

/** Extension → { mime, family }. An extension not listed is refused. */
const TYPES = {
  pdf: { mime: 'application/pdf', family: 'pdf' },
  jpg: { mime: 'image/jpeg', family: IMAGE },
  jpeg: { mime: 'image/jpeg', family: IMAGE },
  png: { mime: 'image/png', family: IMAGE },
  gif: { mime: 'image/gif', family: IMAGE },
  webp: { mime: 'image/webp', family: IMAGE },
  heic: { mime: 'image/heic', family: IMAGE },
  heif: { mime: 'image/heif', family: IMAGE },
  bmp: { mime: 'image/bmp', family: IMAGE },
  tif: { mime: 'image/tiff', family: IMAGE },
  tiff: { mime: 'image/tiff', family: IMAGE },
  doc: { mime: 'application/msword', family: 'office' },
  docx: { mime: `${OFFICE}.wordprocessingml.document`, family: 'office' },
  xls: { mime: 'application/vnd.ms-excel', family: 'office' },
  xlsx: { mime: `${OFFICE}.spreadsheetml.sheet`, family: 'office' },
  ppt: { mime: 'application/vnd.ms-powerpoint', family: 'office' },
  pptx: { mime: `${OFFICE}.presentationml.presentation`, family: 'office' },
  odt: { mime: 'application/vnd.oasis.opendocument.text', family: 'office' },
  ods: { mime: 'application/vnd.oasis.opendocument.spreadsheet', family: 'office' },
  odp: { mime: 'application/vnd.oasis.opendocument.presentation', family: 'office' },
  pages: { mime: 'application/vnd.apple.pages', family: 'office' },
  numbers: { mime: 'application/vnd.apple.numbers', family: 'office' },
  key: { mime: 'application/vnd.apple.keynote', family: 'office' },
  rtf: { mime: 'application/rtf', family: 'text' },
  txt: { mime: 'text/plain', family: 'text' },
  csv: { mime: 'text/csv', family: 'text' },
};

const ACCEPT = Object.keys(TYPES).map((ext) => `.${ext}`);
const MAX_NAME = 200;

/** A phone sometimes hands over a photo with no extension: its type says which. */
const EXT_BY_MIME = {
  'application/pdf': 'pdf', 'image/jpeg': 'jpg', 'image/png': 'png', 'image/heic': 'heic', 'image/heif': 'heif', 'image/webp': 'webp', 'image/gif': 'gif',
};

/**
 * A file's name as we keep it, its extension and type, or { error }.
 * Folders, control characters and the marks that flip text direction (used
 * to disguise "exe.pdf") are taken out.
 */
function readFileName(rawName, mimeType) {
  let name = String(rawName ?? '')
    .split(/[\\/]/).pop()
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069<>]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  let ext = /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase();
  if (!ext && EXT_BY_MIME[mimeType]) {
    ext = EXT_BY_MIME[mimeType];
    name = `${name || 'file'}.${ext}`;
  }
  if (!ext || !Object.prototype.hasOwnProperty.call(TYPES, ext)) {
    return { error: 'This kind of file can’t be sent. Use a PDF, a photo, or a Word, Excel or similar document.' };
  }
  if (name.length > MAX_NAME) name = `${name.slice(0, MAX_NAME - ext.length - 1)}.${ext}`;
  return { name, ext, mime: TYPES[ext].mime };
}

const starts = (buf, ...bytes) => bytes.every((b, i) => buf[i] === b);

function isImage(buf) {
  return starts(buf, 0xff, 0xd8, 0xff)
    || starts(buf, 0x89, 0x50, 0x4e, 0x47)
    || buf.subarray(0, 4).toString('latin1') === 'GIF8'
    || (buf.subarray(0, 4).toString('latin1') === 'RIFF' && buf.subarray(8, 12).toString('latin1') === 'WEBP')
    || starts(buf, 0x42, 0x4d)
    || starts(buf, 0x49, 0x49, 0x2a, 0x00)
    || starts(buf, 0x4d, 0x4d, 0x00, 0x2a)
    // HEIC and HEIF: an ISO media box.
    || buf.subarray(4, 8).toString('latin1') === 'ftyp';
}

/** Programs and scripts, whatever they are called. */
function isProgram(buf) {
  if (starts(buf, 0x4d, 0x5a) || starts(buf, 0x7f, 0x45, 0x4c, 0x46) || starts(buf, 0x23, 0x21)) return true;
  const magic = buf.length >= 4 ? buf.readUInt32BE(0) : 0;
  if ([0xfeedface, 0xfeedfacf, 0xcefaedfe, 0xcffaedfe, 0xcafebabe].includes(magic)) return true;
  const text = buf.subarray(0, 1024).toString('latin1').replace(/^\u00ef\u00bb\u00bf/, '').trimStart().toLowerCase();
  return /^(<!doctype html|<html|<script|<svg|<\?php|<\?xml[^>]*>\s*(<!--[\s\S]*?-->\s*)?(<!doctype svg|<svg|<html))/.test(text);
}

/** Whether a stored file's first bytes fit what its name says it is. */
function contentsMatch(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || isProgram(buf)) return false;
  const family = TYPES[ext]?.family;
  if (family === 'pdf') return buf.subarray(0, 1024).includes('%PDF-');
  if (family === IMAGE) return isImage(buf);
  if (family === 'office') {
    // A zip (docx, xlsx, pages …), an old Office file, or RTF / Excel XML saved as .doc or .xls.
    return starts(buf, 0x50, 0x4b) || starts(buf, 0xd0, 0xcf, 0x11, 0xe0)
      || buf.subarray(0, 5).toString('latin1') === '{\\rtf' || buf.subarray(0, 5).toString('latin1') === '<?xml';
  }
  return family === 'text';
}

module.exports = { TYPES, ACCEPT, readFileName, contentsMatch };
