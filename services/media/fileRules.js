// services/media/fileRules.js
//
// What the Media Library takes: photos, PDFs and Office files. Names are read
// as forms read them (services/forms/fileTypes.js); the list here is shorter
// and a photo's first bytes must be a photo's. Pure.

const { TYPES, readFileName, contentsMatch } = require('../forms/fileTypes');

const KINDS = {
  jpg: 'photo', jpeg: 'photo', png: 'photo', webp: 'photo', gif: 'photo', heic: 'photo', heif: 'photo',
  pdf: 'pdf',
  doc: 'document', docx: 'document', xls: 'document', xlsx: 'document', ppt: 'document', pptx: 'document',
  odt: 'document', ods: 'document', odp: 'document', pages: 'document', numbers: 'document', key: 'document',
};
const ACCEPT = Object.keys(KINDS).map((ext) => `.${ext}`);
const WRONG_KIND = 'The library takes photos (JPEG, PNG, WebP, GIF, HEIC), PDFs and Office files.';

/** The copies a device makes of a photo, always JPEG, and the most each may weigh. */
const COPY_LIMITS = { view: 8 * 1024 * 1024, thumb: 512 * 1024 };

/** The most one file may weigh. The bucket allows 100 MB; the Supabase project's own limit applies as well (50 MB at most on Free). */
const maxFileBytes = () => {
  const mb = Number(process.env.MEDIA_LIBRARY_MAX_MB);
  return Math.round((Number.isFinite(mb) && mb > 0 ? Math.min(mb, 100) : 50) * 1024 * 1024);
};

/** { name, ext, mime, kind } or { error }. */
function readFile(rawName, mimeType) {
  const named = readFileName(rawName, mimeType);
  if (named.error || !KINDS[named.ext]) return { error: WRONG_KIND };
  return { ...named, kind: KINDS[named.ext] };
}

/** A new name for a file, its ending kept whatever is typed. Null when nothing is left of it. */
function renameFile(current, typed) {
  const ext = /\.[a-z0-9]+$/i.exec(current)?.[0] ?? '';
  let stem = String(typed ?? '').trim();
  if (ext && stem.toLowerCase().endsWith(ext.toLowerCase())) stem = stem.slice(0, -ext.length);
  // Read with a harmless ending, so the same cleaning applies as on upload.
  const clean = readFileName(`${stem}.pdf`).name?.slice(0, -4).trim();
  return clean ? `${clean}${ext}` : null;
}

const ascii = (buf, from, to) => buf.subarray(from, to).toString('latin1');
// Brands of the ISO media box that are still pictures. A video (isom, mp42, qt) has the same box.
const PICTURE_BRANDS = /^(heic|heix|heim|heis|hevc|hevx|hevm|hevs|mif1|mif2|msf1|avif|MiHE|MiPr)$/;

/** jpeg, png, gif, webp, heif, or null. */
function photoFormat(buf) {
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'jpeg';
  if (buf.length > 8 && buf.readUInt32BE(0) === 0x89504e47) return 'png';
  if (ascii(buf, 0, 4) === 'GIF8') return 'gif';
  if (ascii(buf, 0, 4) === 'RIFF' && ascii(buf, 8, 12) === 'WEBP') return 'webp';
  if (ascii(buf, 4, 8) === 'ftyp' && PICTURE_BRANDS.test(ascii(buf, 8, 12))) return 'heif';
  return null;
}

/** Whether a stored file's first bytes fit what its name says it is. */
function looksRight(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  return KINDS[ext] === 'photo' ? photoFormat(buf) !== null : contentsMatch(ext, buf);
}

module.exports = { ACCEPT, KINDS, TYPES, COPY_LIMITS, WRONG_KIND, maxFileBytes, readFile, renameFile, photoFormat, looksRight };
