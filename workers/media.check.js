// workers/media.check.js: do the copies families get hold any details?
//
// Run in the media worker's own image, where the real programs are:
//   docker build -f workers/media.Dockerfile -t sm-media-worker .
//   docker run --rm -v "$PWD/__tests__:/app/__tests__:ro" sm-media-worker npm run check:media
// Makes a JPEG, PNG, WebP, HEIC and video that say where they were taken and
// with what, puts each through the same code the worker uses, and looks for any
// of it in the result, by tag and byte by byte.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const os = require('os');
const path = require('path');
const { run, convertVideo } = require('../services/media/convert');
const { familyPhoto, screenCopies, bare, tells } = require('../services/media/familyCopy');

const HEIC = path.join(__dirname, '..', '__tests__', 'fixtures', 'media', 'photo.heic');
const SECRET = 'QZSECRETQZ';
const DETAILS = ['-GPSLatitude=43.6532', '-GPSLatitudeRef=N', '-GPSLongitude=79.3832', '-GPSLongitudeRef=W', '-Make=Apple', `-Model=${SECRET}`, `-Artist=${SECRET}`,
  '-DateTimeOriginal=2026:12:05 09:30:00', `-XMP:Creator=${SECRET}`, '-XMP:City=Toronto', `-ImageDescription=${SECRET}`, '-XMP-exif:GPSLatitude=43.6532'];
const ffmpeg = (...args) => run('ffmpeg', ['-v', 'error', '-y', '-nostdin', ...args]);
const pixels = async (file) => run('ffmpeg', ['-v', 'error', '-noautorotate', '-i', file, '-f', 'md5', '-']);
const tag = async (file, name) => (await run('exiftool', ['-s3', '-n', `-${name}`, file])).trim();

const inFolder = (work) => async () => {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'check-'));
  try { await work(dir); } finally { await fs.rm(dir, { recursive: true, force: true }); }
};
const clean = async (file) => {
  assert.deepEqual(await tells(file), []);
  const data = (await fs.readFile(file)).toString('latin1');
  for (const word of [SECRET, 'Toronto', 'GPSLat']) assert.ok(!data.includes(word), `${word} is still in ${path.basename(file)}`);
  for (const name of ['GPSLatitude', 'GPSPosition', 'Make', 'Model', 'DateTimeOriginal']) assert.equal(await tag(file, name), '');
};

for (const [ext, args] of [['jpg', ['-q:v', '2']], ['png', []], ['webp', ['-lossless', '1']]]) {
  test(`${ext}: no details, every pixel as it was, the right way up`, inFolder(async (dir) => {
    const file = path.join(dir, `in.${ext}`);
    await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', ...args, file);
    await run('exiftool', ['-q', '-m', '-overwrite_original', ...DETAILS, ...(ext === 'jpg' ? ['-Orientation#=6'] : []), file]);
    assert.notDeepEqual(await tells(file), []);
    // What some phones hang behind a photo: a clip, with its own location.
    if (ext === 'jpg') await fs.appendFile(file, Buffer.from(`\0\0\0\x18ftypmp42${SECRET}+43.65-079.38/`));
    const before = await pixels(file);
    const original = path.join(dir, 'original');
    await fs.rename(file, original);
    const made = await familyPhoto(original, dir);
    assert.equal(made.ext, ext);
    await clean(made.file);
    assert.equal(await pixels(made.file), before);
    if (ext === 'jpg') assert.equal(await tag(made.file, 'Orientation'), '6');
  }));
}

test('heic: becomes a jpeg of the same size, with its colours and no details', inFolder(async (dir) => {
  const file = path.join(dir, 'in.heic');
  await fs.copyFile(HEIC, file);
  await run('exiftool', ['-q', '-m', '-overwrite_original', ...DETAILS, file]);
  assert.notEqual(await tag(file, 'GPSLatitude'), '');
  const size = [await tag(file, 'ImageWidth'), await tag(file, 'ImageHeight')];
  await fs.rename(file, path.join(dir, 'original'));
  const made = await familyPhoto(path.join(dir, 'original'), dir);
  assert.deepEqual([made.ext, made.type], ['jpg', 'image/jpeg']);
  await clean(made.file);
  assert.deepEqual([await tag(made.file, 'ImageWidth'), await tag(made.file, 'ImageHeight')], size);
  assert.notEqual(await tag(made.file, 'ICC_Profile:ProfileDescription'), '');
  const screen = await screenCopies(made.file, dir);
  await clean(screen.view);
  await clean(screen.thumb);
}));

test('a screen copy made by a device is cleaned too', inFolder(async (dir) => {
  const file = path.join(dir, 'view.jpg');
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', '-flags:v', '+bitexact', file);
  assert.deepEqual(await tells(file), []); // one that says nothing is left alone
  await run('exiftool', ['-q', '-m', '-overwrite_original', ...DETAILS, file]);
  await bare(file, path.join(dir, 'out.jpg'));
  await clean(path.join(dir, 'out.jpg'));
}));

test('a sideways photo without a preview gets one the right way up', inFolder(async (dir) => {
  const file = path.join(dir, 'in.jpg');
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x480', '-frames:v', '1', file);
  await run('exiftool', ['-q', '-overwrite_original', '-Orientation#=6', file]);
  const { view } = await screenCopies(file, dir);
  assert.deepEqual([await tag(view, 'ImageWidth'), await tag(view, 'ImageHeight')], ['480', '640']);
}));

test('video: the playing copy has no location, phone or date', inFolder(async (dir) => {
  const file = path.join(dir, 'in.mov');
  await ffmpeg('-f', 'lavfi', '-i', 'testsrc2=size=640x480:duration=2', '-f', 'lavfi', '-i', 'sine=duration=2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac',
    '-movflags', 'use_metadata_tags', '-metadata', 'com.apple.quicktime.location.ISO6709=+43.6532-079.3832/', '-metadata', `com.apple.quicktime.model=${SECRET}`,
    '-metadata', 'location=+43.6532-079.3832/', '-metadata', 'creation_time=2026-12-05T09:30:00Z', file);
  assert.match(await run('exiftool', ['-ee', '-G1', '-a', file]), /43/);
  const made = await convertVideo(file, 'mov', dir);
  for (const f of [made.play, made.view, made.thumb]) {
    const data = (await fs.readFile(f)).toString('latin1');
    for (const word of [SECRET, '43.6532', '079.3832']) assert.ok(!data.includes(word), `${word} is still in ${path.basename(f)}`);
    assert.doesNotMatch(await run('exiftool', ['-ee', '-G1', '-a', f]), /GPS|Location|Model|2026:12:05/);
  }
}));
