// services/media/familyCopy.js
//
// A photo as families may have it: full size, without where it was taken or
// with what. Files in, files out; runs only in the media worker.
//
// JPEG, PNG, WebP and GIF keep every pixel: only what the file says about
// itself is taken out (exiftool), less its colours and which way up it is.
// HEIC doesn't open on many Windows and Android machines, so it becomes a
// JPEG, once, at a quality the eye can't tell apart.

const fs = require('fs/promises');
const path = require('path');
const { photoFormat } = require('./fileRules');
const { ConvertError, run } = require('./convert');

const HEIC_QUALITY = '92';
const VIEW_EDGE = 2048;
const THUMB_EDGE = 400;
const TYPES = { jpeg: ['jpg', 'image/jpeg'], png: ['png', 'image/png'], webp: ['webp', 'image/webp'], gif: ['gif', 'image/gif'] };
/** Anything about the place, the camera or the person. None of these may be left. */
const TELLS = /GPS|Location|Latitude|Longitude|^Make$|Model|Serial|Lens|Software|HostComputer|Artist|Copyright|By-line|Creator$|OwnerName|MakerNote|Comment|Description|Caption|Keywords|Subject$|DateTime|CreateDate|ModifyDate$|City|Country|State$|Region|Face|UserName|Embedded|MotionPhoto|MicroVideo|Trailer/i;
/** What exiftool says of any file, about the file on disk or the pixels, not the photographer. */
const HARMLESS = /^(System|File|ExifTool|Composite|ICC.*|JFIF|PNG(-pHYs|-cHRM)?|RIFF|GIF|Adobe)$/;

async function formatOf(file) {
  const handle = await fs.open(file);
  try {
    const { buffer, bytesRead } = await handle.read(Buffer.alloc(4096), 0, 4096, 0);
    return photoFormat(buffer.subarray(0, bytesRead));
  } finally {
    await handle.close();
  }
}

/** What a file still says that families shouldn't be told: names of tags, for the check and the tests. */
async function tells(file, signal) {
  const [tags] = JSON.parse(await run('exiftool', ['-j', '-a', '-G1', '-ee', file], { signal }));
  return Object.keys(tags).filter((key) => {
    const [group, name] = key.includes(':') ? key.split(':') : ['File', key];
    if (group === 'File' || group === 'PNG' || group === 'GIF' || group === 'RIFF') return /Comment|Text|Author/i.test(name);
    return !HARMLESS.test(group) && TELLS.test(name);
  });
}

/** The same picture without its details. The original on disk stays as it was. */
async function bare(file, to, { turned = true, signal } = {}) {
  // Colours stay (or a photo from a phone turns dull), and which way up, unless the pixels were already turned.
  await fs.copyFile(file, to);
  await run('exiftool', ['-q', '-q', '-m', '-overwrite_original', '-all=', '-trailer:all=', '--icc_profile:all', ...(turned ? ['-tagsfromfile', '@', '-Orientation'] : []), to], { signal });
  if (await formatOf(to) === 'jpeg') await endAtTheEnd(to);
  const left = await tells(to, signal);
  if (left.length) throw new ConvertError('DETAILS_LEFT', false, left.slice(0, 5).join(' '));
}

/** Some phones hang a short video, or a second photo, behind a JPEG's last byte. Cuts it off. */
async function endAtTheEnd(file) {
  const data = await fs.readFile(file);
  let at = 2;
  while (at + 4 <= data.length && data[at] === 0xff) {
    const marker = data[at + 1];
    if (marker === 0xff) { at += 1; continue; }
    if (marker === 0xd9) break;
    if (marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7)) { at += 2; continue; }
    at += 2 + data.readUInt16BE(at + 2);
    if (marker !== 0xda) continue;
    // The picture itself, up to the next real marker.
    while (at + 1 < data.length && !(data[at] === 0xff && data[at + 1] !== 0 && !(data[at + 1] >= 0xd0 && data[at + 1] <= 0xd7) && data[at + 1] !== 0xff)) at += 1;
  }
  if (data[at] === 0xff && data[at + 1] === 0xd9 && at + 2 < data.length) await fs.truncate(file, at + 2);
}

async function heicToJpeg(file, dir, signal) {
  // By its real kind: the program goes by the ending.
  const from = path.join(dir, 'photo.heic');
  await fs.rename(file, from);
  await run('heif-convert', ['-q', HEIC_QUALITY, from, path.join(dir, 'whole.jpg')], { signal, timeoutMs: 5 * 60_000 });
  // A file with several pictures gives several files, the first its main one.
  for (const name of ['whole.jpg', 'whole-1.jpg']) {
    if ((await fs.stat(path.join(dir, name)).catch(() => null))?.size) return path.join(dir, name);
  }
  throw new ConvertError('EMPTY_COPY');
}

const smaller = (from, to, edge, quality, signal) => run('ffmpeg', ['-v', 'error', '-y', '-nostdin', '-i', from, '-frames:v', '1',
  '-vf', `scale='if(gt(iw,ih),min(${edge},iw),-2)':'if(gt(iw,ih),-2,min(${edge},ih))'`, '-map_metadata', '-1', '-flags:v', '+bitexact', '-q:v', quality, to], { signal });

/** @returns {{ file, ext, type }}: what families download. */
async function familyPhoto(file, dir, signal) {
  const format = await formatOf(file);
  if (!format) throw new ConvertError('NOT_A_PHOTO', true);
  const heic = format === 'heif';
  const from = heic ? await heicToJpeg(file, dir, signal) : file;
  const [ext, type] = TYPES[heic ? 'jpeg' : format];
  const to = path.join(dir, `family.${ext}`);
  await bare(from, to, { turned: !heic, signal });
  return { file: to, ext, type };
}

/** A screen copy and a thumbnail, for a photo whose device couldn't make them. */
async function screenCopies(from, dir, signal) {
  const view = path.join(dir, 'made-view.jpg');
  const thumb = path.join(dir, 'made-thumb.jpg');
  await smaller(from, view, VIEW_EDGE, '3', signal);
  await smaller(view, thumb, THUMB_EDGE, '5', signal);
  return { view, thumb };
}

module.exports = { familyPhoto, screenCopies, bare, tells, HEIC_QUALITY };
