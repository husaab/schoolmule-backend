// services/media/fileRules.js
//
// What the Media Library takes: photos, videos, PDFs and Office files. Names are read
// as forms read them (services/forms/fileTypes.js); the list here is shorter
// and a photo's first bytes must be a photo's. Pure.

const { TYPES, readFileName, contentsMatch } = require('../forms/fileTypes');

const KINDS = {
  jpg: 'photo', jpeg: 'photo', png: 'photo', webp: 'photo', gif: 'photo', heic: 'photo', heif: 'photo',
  mp4: 'video', m4v: 'video', mov: 'video', webm: 'video',
  pdf: 'pdf',
  doc: 'document', docx: 'document', xls: 'document', xlsx: 'document', ppt: 'document', pptx: 'document',
  odt: 'document', ods: 'document', odp: 'document', pages: 'document', numbers: 'document', key: 'document',
};
// Forms don't take videos, so their endings and types are ours.
const VIDEO_TYPES = { mp4: 'video/mp4', m4v: 'video/x-m4v', mov: 'video/quicktime', webm: 'video/webm' };
const ACCEPT = Object.keys(KINDS).map((ext) => `.${ext}`);
const WRONG_KIND = 'The library takes photos (JPEG, PNG, WebP, GIF, HEIC), videos (MP4, MOV, M4V, WebM), PDFs and Office files.';

/** The copies a device makes of a photo, always JPEG, and the most each may weigh. */
const COPY_LIMITS = { view: 8 * 1024 * 1024, thumb: 512 * 1024 };

const MB = 1024 * 1024;
const envMb = (name, most) => {
  const mb = Number(process.env[name]);
  return Math.round((Number.isFinite(mb) && mb > 0 ? Math.min(mb, most) : most) * MB);
};
/**
 * The most a file of a kind may weigh: ours, or what storage really takes when
 * that is less (`stored`, from store.largest(): the project's own limit).
 */
const maxBytes = (kind, stored = Infinity) => Math.min(stored, kind === 'video' ? envMb('MEDIA_LIBRARY_MAX_VIDEO_MB', 2048) : envMb('MEDIA_LIBRARY_MAX_MB', 100));

/** A video's name, cleaned the way every other name is. Null when it isn't one. */
function readVideoName(rawName, mimeType) {
  const raw = String(rawName ?? '');
  const typed = /\.([a-z0-9]+)\s*$/i.exec(raw)?.[1].toLowerCase();
  const ext = typed ?? Object.keys(VIDEO_TYPES).find((e) => VIDEO_TYPES[e] === mimeType);
  if (!ext || !Object.hasOwn(VIDEO_TYPES, ext)) return null;
  const stem = readFileName(`${typed ? raw.trim().slice(0, -typed.length - 1) : raw || 'video'}.pdf`).name.slice(0, -4).trim() || 'video';
  return { name: `${stem}.${ext}`, ext, mime: VIDEO_TYPES[ext], kind: 'video' };
}

/** { name, ext, mime, kind } or { error }. */
function readFile(rawName, mimeType) {
  const video = readVideoName(rawName, mimeType);
  if (video) return video;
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

/** An MP4 or QuickTime file, or a WebM one. The worker looks inside; this keeps everything else out. */
function isVideo(ext, buf) {
  if (ext === 'webm') return buf.length > 4 && buf.readUInt32BE(0) === 0x1a45dfa3;
  const box = ascii(buf, 4, 8);
  if (box === 'ftyp') return !PICTURE_BRANDS.test(ascii(buf, 8, 12));
  // Older QuickTime files start without one.
  return ext === 'mov' && ['moov', 'mdat', 'wide', 'free', 'skip', 'pnot'].includes(box);
}

/** Whether a stored file's first bytes fit what its name says it is. */
function looksRight(ext, buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  if (KINDS[ext] === 'video') return isVideo(ext, buf);
  return KINDS[ext] === 'photo' ? photoFormat(buf) !== null : contentsMatch(ext, buf);
}

module.exports = { ACCEPT, KINDS, TYPES, COPY_LIMITS, WRONG_KIND, maxBytes, readFile, renameFile, photoFormat, looksRight };
