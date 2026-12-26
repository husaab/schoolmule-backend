// Videos in the Media Library against the real schema: what is taken, the
// worker's jobs, playing, and who may. ffmpeg is stood in for; it has its own check.
jest.mock('../../../services/media/convert', () => ({ ...jest.requireActual('../../../services/media/convert'), convertVideo: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const supabase = require('../../../config/supabaseClient');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const store = require('../../../services/media/store');
const worker = require('../../../services/media/worker');
const { convertVideo, ConvertError } = require('../../../services/media/convert');

const SCHOOL = 'PLAYGROUND';
const person = (n, over) => ({ userId: `550e8400-e29b-41d4-a716-4466554402${String(n).padStart(2, '0')}`, username: `v${n}`, email: `v${n}@playground.test`, school: SCHOOL, role: 'TEACHER', ...over });
const ADMIN = person(1, { role: 'ADMIN' });
const ANN = person(2);
const OUTSIDER = person(3, { role: 'ADMIN', school: 'ALHAADIACADEMY' });
const PARENT = person(4, { role: 'PARENT' });
const STUDENT = person(5, { role: 'STUDENT' });

const box = (brand, n = 64) => Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from(`ftyp${brand}`), Buffer.alloc(n - 12, 1)]);
const MB = 1024 * 1024;
const db = () => getTestPool();
const stored = new Map();
const realFetch = global.fetch;
let limit = 50 * MB;

const call = (who, method, route, body) => {
  const r = authenticatedRequest(method, `/api/media-library${route}`, who);
  return body === undefined ? r : r.send(body);
};

beforeEach(async () => {
  stored.clear();
  limit = 50 * MB;
  supabase._reset();
  store.forgetReady();
  store.forgetLargest();
  const bucket = supabase._mockStorage;
  bucket.createSignedUploadUrl.mockImplementation(async (p) => ({ data: { path: p, token: 't', signedUrl: `https://put.test/${p}` }, error: null }));
  bucket.createSignedUrl.mockImplementation(async (p) => ({ data: { signedUrl: `https://files.test/${p}` }, error: null }));
  let n = 0;
  bucket.createSignedUrls.mockImplementation(async (paths, seconds) => ({ data: paths.map((p) => ({ path: p, signedUrl: `https://files.test/${p}?for=${seconds}&n=${(n += 1)}`, error: null })), error: null }));
  bucket.remove.mockImplementation(async (paths) => { paths.forEach((p) => stored.delete(p)); return { data: [], error: null }; });
  global.fetch = jest.fn(async (url, options = {}) => {
    const address = String(url);
    if (address.includes('/upload/resumable')) {
      if (options.method === 'DELETE') return new Response(null, { status: 204 });
      return new Response('', { status: Number(options.headers['Upload-Length']) <= limit ? 201 : 413, headers: { location: 'https://x.test/storage/v1/upload/resumable/sign/abc' } });
    }
    if (options.method === 'PUT') {
      stored.set(address.replace('https://put.test/', ''), Buffer.from(await new Response(options.body).arrayBuffer()));
      return new Response('{}', { status: 200 });
    }
    const body = stored.get(address.replace('https://files.test/', ''));
    return body ? new Response(body, { status: 200, headers: { 'content-range': `bytes 0-${body.length - 1}/${body.length}` } }) : new Response('', { status: 400 });
  });
  convertVideo.mockReset().mockImplementation(async (file, ext, dir) => {
    const out = { play: 'play.mp4', view: 'view.jpg', thumb: 'thumb.jpg' };
    for (const [k, name] of Object.entries(out)) { out[k] = path.join(dir, name); fs.writeFileSync(out[k], Buffer.alloc({ play: 500, view: 50, thumb: 20 }[k], 1)); }
    return { ...out, width: 1080, height: 1920, durationMs: 65_000, when: { takenAt: '2026-05-14T18:20:00', offset: -240 } };
  });
  await db().query(`INSERT INTO schools (school_code, name, timezone) VALUES ($1, 'Playground', 'EST'), ('ALHAADIACADEMY', 'Other', 'EST') ON CONFLICT (school_code) DO NOTHING`, [SCHOOL]);
  for (const p of [ADMIN, ANN, OUTSIDER, PARENT, STUDENT]) {
    await db().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', $4, 'Test', $5, $6, true, true) ON CONFLICT DO NOTHING`, [p.userId, p.email, p.username, p.username, p.school, p.role]);
  }
  await db().query(
    `INSERT INTO media_library_settings (school, enabled, limit_bytes) VALUES ($1, true, 100000), ('ALHAADIACADEMY', true, 100000)
     ON CONFLICT (school) DO UPDATE SET enabled = true, limit_bytes = 100000`, [SCHOOL]);
});
afterEach(() => { global.fetch = realFetch; });

const start = (who, fields = {}, body = box('qt  ')) => call(who, 'post', '/items', { clientKey: randomUUID(), fileName: 'IMG_2.MOV', sizeBytes: body.length, folderId: null, ...fields });
async function add(who = ADMIN, fields = {}, body = box('qt  ')) {
  const res = await start(who, fields, body);
  expect(res.body).toMatchObject({ status: 'success' });
  const { itemId, uploads } = res.body.data;
  expect(Object.keys(uploads)).toEqual(['original']);
  stored.set(uploads.original.resumable.metadata.objectName, body);
  return call(who, 'post', `/items/${itemId}/finish`);
}
const item = async (id, who = ADMIN) => (await call(who, 'get', '/items')).body.data.items.find((i) => i.itemId === id);
const used = async () => Number((await db().query('SELECT used_bytes FROM media_library_settings WHERE school = $1', [SCHOOL])).rows[0].used_bytes);
const jobOf = async (id) => (await db().query('SELECT * FROM media_library_jobs WHERE item_id = $1', [id])).rows[0];

describe('what is taken', () => {
  it.each([['a.mp4', 'isom'], ['a.M4V', 'M4V '], ['a.mov', 'qt  ']])('%s', async (fileName, brand) => {
    const res = await add(ADMIN, { fileName }, box(brand));
    expect(res.body.data).toMatchObject({ kind: 'video', video: { state: 'preparing', durationMs: null }, hasPreview: false });
  });
  it('WebM, and a video with no ending', async () => {
    expect((await add(ADMIN, { fileName: 'a.webm' }, Buffer.concat([Buffer.from([0x1a, 0x45, 0xdf, 0xa3]), Buffer.alloc(60)]))).body.data.kind).toBe('video');
    expect((await add(ADMIN, { fileName: 'clip', mimeType: 'video/quicktime' })).body.data).toMatchObject({ kind: 'video', name: 'clip.mov' });
  });
  it.each([
    ['a photo called a video', box('heic')], ['text', Buffer.from('ffconcat version 1.0\nfile /etc/passwd')], ['a program', Buffer.concat([Buffer.from([0x4d, 0x5a]), Buffer.alloc(60)])], ['a PDF', Buffer.from('%PDF-1.7 and more of it')],
  ])('not %s', async (_, body) => {
    const res = await add(ADMIN, { fileName: 'a.mp4' }, body);
    expect([res.status, res.body.code]).toEqual([422, 'FILE_CONTENTS']);
    expect(await used()).toBe(0);
  });
  it('not other kinds of video', async () => expect((await start(ADMIN, { fileName: 'a.avi' })).body.code).toBe('FILE_TYPE'));

  it('only as large as storage takes, and more once its limit is raised', async () => {
    const status = async () => (await call(ADMIN, 'get', '/status')).body.data;
    expect(await status()).toMatchObject({ maxVideoBytes: 50 * MB, maxFileBytes: 50 * MB });
    const big = await start(ADMIN, { sizeBytes: 60 * MB });
    expect([big.status, big.body.code]).toEqual([413, 'FILE_TOO_LARGE']);
    limit = 2048 * MB;
    store.forgetLargest();
    expect(await status()).toMatchObject({ maxVideoBytes: 2048 * MB, maxFileBytes: 100 * MB });
    // Too big for the school's library: refused before a byte is sent.
    expect((await start(ADMIN, { sizeBytes: 1900 * MB })).body.code).toBe('STORAGE_FULL');
    expect((await start(ADMIN, { sizeBytes: 2049 * MB })).body.code).toBe('FILE_TOO_LARGE');
  });
});

describe('the playing copy', () => {
  it('is made by the worker; the original stays as it was and can be downloaded all along', async () => {
    const { itemId } = (await add()).body.data;
    const before = await call(ADMIN, 'get', `/items/${itemId}/link`);
    expect([before.status, before.body.code]).toEqual([409, 'NOT_READY']);
    const original = (await call(ADMIN, 'get', `/items/${itemId}/link?of=original`)).body.data.url;
    expect(original).toContain('.mov');

    expect(await worker.once()).toBe(true);
    expect(await worker.once()).toBe(false);
    const ready = await item(itemId);
    expect(ready).toMatchObject({ video: { state: 'ready', durationMs: 65_000 }, width: 1080, height: 1920, hasPreview: true, takenAt: '2026-05-14T18:20:00', takenOffset: -240, takenDay: '2026-05-14' });
    expect(ready.thumbUrl).toContain('.jpg');
    const { url } = (await call(ADMIN, 'get', `/items/${itemId}/link`)).body.data;
    expect(url).toContain('.mp4');
    expect(url).not.toBe(original);
    // Counted: the original and all three copies.
    expect(await used()).toBe(64 + 500 + 50 + 20);
    expect((await db().query('SELECT count(*)::int AS n FROM media_library_deletions')).rows[0].n).toBe(0);
  });

  it('lasts for the whole video, however long, and is handed out again while it does', async () => {
    const { itemId } = (await add()).body.data;
    convertVideo.mockImplementationOnce(async (...args) => ({ ...await convertVideo.getMockImplementation()(...args), durationMs: 80 * 60_000 }));
    await worker.once();
    const url = async () => (await call(ADMIN, 'get', `/items/${itemId}/link`)).body.data.url;
    const first = await url();
    expect(first).toContain(`for=${4 * 60 * 60}`);
    expect(await url()).toBe(first);
    await db().query("UPDATE media_library_items SET view_link_until = NOW() + INTERVAL '100 minutes'");
    expect(await url()).not.toBe(first);
  });

  it('that can’t be made says so, keeps the original, and can be tried again', async () => {
    const { itemId } = (await add()).body.data;
    convertVideo.mockRejectedValueOnce(new ConvertError('NOT_A_VIDEO', true));
    await worker.once();
    expect(await item(itemId)).toMatchObject({ video: { state: 'failed' } });
    expect(await jobOf(itemId)).toMatchObject({ state: 'failed', reason: 'NOT_A_VIDEO', tries: 1 });
    expect((await call(ADMIN, 'get', `/items/${itemId}/link?of=original`)).status).toBe(200);
    expect((await call(ADMIN, 'post', `/items/${itemId}/retry-video`)).body.data.video.state).toBe('preparing');
    await worker.once();
    expect(await item(itemId)).toMatchObject({ video: { state: 'ready' } });
  });

  it('is tried three times when something else went wrong, further apart each time', async () => {
    const { itemId } = (await add()).body.data;
    convertVideo.mockRejectedValue(new ConvertError('PROGRAM_FAILED'));
    for (const state of ['waiting', 'waiting', 'failed']) {
      await db().query('UPDATE media_library_jobs SET not_before = NOW()');
      expect(await worker.once()).toBe(true);
      expect((await jobOf(itemId)).state).toBe(state);
    }
  });

  it('goes back when the worker is restarted, and is taken again when a worker dies', async () => {
    const { itemId } = (await add()).body.data;
    const stop = new AbortController();
    convertVideo.mockImplementationOnce(async () => { stop.abort(); throw new ConvertError('STOPPED'); });
    await worker.once(stop.signal);
    expect(await jobOf(itemId)).toMatchObject({ state: 'waiting', tries: 0 });
    await db().query("UPDATE media_library_jobs SET state = 'working', run_id = gen_random_uuid(), beat_at = NOW()");
    expect(await worker.once()).toBe(false);
    await db().query("UPDATE media_library_jobs SET beat_at = NOW() - INTERVAL '4 minutes'");
    expect(await worker.once()).toBe(true);
    expect((await item(itemId)).video.state).toBe('ready');
  });

  it('of a video deleted meanwhile is not kept', async () => {
    const { itemId } = (await add()).body.data;
    const make = convertVideo.getMockImplementation();
    convertVideo.mockImplementationOnce(async (...args) => {
      await db().query('DELETE FROM media_library_items WHERE item_id = $1', [itemId]);
      return make(...args);
    });
    await worker.once();
    const left = [...stored.keys()].filter((p) => p.startsWith(itemId));
    const { rows } = await db().query('SELECT storage_path FROM media_library_deletions');
    expect(rows.map((r) => r.storage_path)).toEqual(expect.arrayContaining(left));
    expect(await used()).toBe(0);
  });

  it('goes with the video when it is erased', async () => {
    const { itemId } = (await add()).body.data;
    await worker.once();
    const { rows: [row] } = await db().query('SELECT original_path, play_path, view_path, thumb_path FROM media_library_items');
    await db().query('DELETE FROM media_library_items WHERE item_id = $1', [itemId]);
    const { rows } = await db().query('SELECT storage_path FROM media_library_deletions');
    expect(rows.map((r) => r.storage_path).sort()).toEqual(Object.values(row).sort());
  });

  it('a date typed by hand stays', async () => {
    const { itemId } = (await add()).body.data;
    expect((await call(ADMIN, 'patch', `/items/${itemId}`, { takenAt: '2025-01-02T00:00:00' })).status).toBe(200);
    await worker.once();
    expect(await item(itemId)).toMatchObject({ takenAt: '2025-01-02T00:00:00', takenSource: 'manual' });
  });
});

describe('who may', () => {
  it('play and try again: as for every other file', async () => {
    const { itemId } = (await add()).body.data;
    await worker.once();
    for (const who of [PARENT, STUDENT, OUTSIDER, ANN]) {
      expect((await call(who, 'get', `/items/${itemId}/link`)).status).toBeGreaterThanOrEqual(403);
      expect((await call(who, 'post', `/items/${itemId}/retry-video`)).status).toBeGreaterThanOrEqual(403);
      expect((await call(who, 'get', `/items/look?ids=${itemId}`)).body.data ?? []).toEqual([]);
    }
    await call(ADMIN, 'post', '/sharing/add', { itemIds: [itemId], folderIds: [], userIds: [ANN.userId], everyone: false, level: 'view' });
    expect((await call(ANN, 'get', `/items/${itemId}/link`)).body.data.url).toContain('.mp4');
    expect((await call(ANN, 'get', `/items/look?ids=${itemId}`)).body.data).toMatchObject([{ itemId, video: { state: 'ready' } }]);
    expect((await call(ANN, 'post', `/items/${itemId}/retry-video`)).status).toBe(403);
  });
  it('the filter finds videos, and the same video again is noticed', async () => {
    const size = box('qt  ').length;
    await add();
    await worker.once();
    expect((await call(ADMIN, 'get', '/items?type=video')).body.data.items).toHaveLength(1);
    expect((await call(ADMIN, 'get', '/items?type=photo')).body.data.items).toHaveLength(0);
    const same = await call(ADMIN, 'post', '/duplicates', { folderId: null, files: [{ key: 'k', name: 'IMG_2.MOV', sizeBytes: size, takenAt: null }] });
    expect(same.body.data).toEqual(['k']);
  });
});
