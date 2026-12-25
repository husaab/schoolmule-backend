// The Media Library against the real schema: who may do what, uploads and what
// arrives, the limit, folders, the trash, links and cleanup. Storage is a map.
const { randomUUID } = require('crypto');
const supabase = require('../../../config/supabaseClient');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const store = require('../../../services/media/store');
const cleanup = require('../../../services/media/cleanup');

const BASE = '/api/media-library';
const SCHOOL = 'PLAYGROUND';
const OTHER = 'ALHAADIACADEMY';
const person = (n, over) => ({ userId: `550e8400-e29b-41d4-a716-4466554401${String(n).padStart(2, '0')}`, username: `p${n}`, email: `p${n}@playground.test`, school: SCHOOL, role: 'TEACHER', ...over });
const ADMIN = person(1, { role: 'ADMIN' });
const ANN = person(2);
const BEN = person(3);
const PARENT = person(4, { role: 'PARENT' });
const STUDENT = person(5, { role: 'STUDENT' });
const OUTSIDER = person(6, { role: 'ADMIN', school: OTHER });
const PEOPLE = [ADMIN, ANN, BEN, PARENT, STUDENT, OUTSIDER];

const JPEG = (n = 40) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n - 4, 1)]);
const db = () => getTestPool();
const stored = new Map();
const realFetch = global.fetch;

const call = (who, method, path, body) => {
  const r = authenticatedRequest(method, `${BASE}${path}`, who);
  return body === undefined ? r : r.send(body);
};
const settings = (over = {}) => db().query(
  `INSERT INTO media_library_settings (school, enabled, limit_bytes) VALUES ($1, $2, $3)
   ON CONFLICT (school) DO UPDATE SET enabled = EXCLUDED.enabled, limit_bytes = EXCLUDED.limit_bytes`,
  [over.school ?? SCHOOL, over.enabled ?? true, over.limit ?? 1_000_000]);
const used = async () => Number((await db().query('SELECT used_bytes FROM media_library_settings WHERE school = $1', [SCHOOL])).rows[0].used_bytes);

beforeEach(async () => {
  stored.clear();
  supabase._reset();
  store.forgetReady();
  const bucket = supabase._mockStorage;
  bucket.createSignedUploadUrl.mockImplementation(async (path) => (stored.has(path)
    ? { data: null, error: { message: 'The resource already exists', statusCode: '409' } }
    : { data: { path, token: 't', signedUrl: `https://put.test/${path}` }, error: null }));
  bucket.createSignedUrl.mockImplementation(async (path) => ({ data: { signedUrl: `https://files.test/${path}` }, error: null }));
  let n = 0;
  bucket.createSignedUrls.mockImplementation(async (paths, seconds) => ({ data: paths.map((path) => ({ path, signedUrl: `https://files.test/${path}?for=${seconds}&n=${(n += 1)}`, error: null })), error: null }));
  bucket.remove.mockImplementation(async (paths) => { paths.forEach((p) => stored.delete(p)); return { data: [], error: null }; });
  global.fetch = jest.fn(async (url) => {
    const body = stored.get(String(url).replace('https://files.test/', ''));
    return body ? new Response(body.subarray(0, 4096), { status: 206, headers: { 'content-range': `bytes 0-${Math.min(4095, body.length - 1)}/${body.length}` } }) : new Response('', { status: 400 });
  });
  await db().query(`INSERT INTO schools (school_code, name, timezone) VALUES ($1, 'Playground', 'EST'), ($2, 'Other', 'EST') ON CONFLICT (school_code) DO NOTHING`, [SCHOOL, OTHER]);
  for (const p of PEOPLE) {
    await db().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', $4, 'Test', $5, $6, true, true) ON CONFLICT DO NOTHING`, [p.userId, p.email, p.username, p.username, p.school, p.role]);
  }
  await settings();
  await settings({ school: OTHER });
});
afterEach(() => { global.fetch = realFetch; });

const pathOf = (ticket) => ticket.resumable.metadata.objectName;
async function begin(who, over = {}) {
  const body = over.body ?? JPEG();
  const res = await call(who, 'post', '/items', { clientKey: randomUUID(), fileName: 'IMG_1.jpg', sizeBytes: body.length, folderId: null, ...over.fields });
  return { res, body };
}
async function add(who, over = {}) {
  const copies = over.copies ?? { view: JPEG(30), thumb: JPEG(20) };
  const { res, body } = await begin(who, { ...over, fields: { copies: { view: copies.view.length, thumb: copies.thumb.length }, ...over.fields } });
  expect(res.body).toMatchObject({ status: 'success' });
  const { itemId, uploads } = res.body.data;
  stored.set(pathOf(uploads.original), body);
  if (uploads.view) { stored.set(pathOf(uploads.view), copies.view); stored.set(pathOf(uploads.thumb), copies.thumb); }
  const done = await call(who, 'post', `/items/${itemId}/finish`);
  expect(done.status).toBe(200);
  return done.body.data;
}
const folder = async (who, name, parentId = null) => {
  const res = await call(who, 'post', '/folders', { name, parentId });
  expect(res.status).toBe(201);
  return res.body.data;
};
const list = async (who, qs = '') => (await call(who, 'get', `/items${qs}`)).body.data;
const names = async (who, qs) => (await list(who, qs)).items.map((i) => i.name);
const act = (who, action, body) => call(who, 'post', '/actions', { action, ...body });

describe('who may open it', () => {
  const ROUTES = [
    ['get', '/folders'], ['post', '/folders'], ['patch', `/folders/${randomUUID()}`], ['get', '/items'], ['get', '/people'], ['post', '/items'],
    ['post', `/items/${randomUUID()}/finish`], ['delete', `/items/${randomUUID()}/upload`], ['post', `/items/${randomUUID()}/preview`],
    ['post', `/items/${randomUUID()}/preview/finish`], ['patch', `/items/${randomUUID()}`], ['get', `/items/${randomUUID()}/link`],
    ['post', '/links'], ['post', '/duplicates'], ['post', '/actions'], ['get', '/trash'], ['delete', '/trash'],
  ];
  it.each([['a parent', PARENT], ['a student', STUDENT]])('%s is refused everywhere', async (_, who) => {
    for (const [method, path] of [['get', '/status'], ...ROUTES]) expect([path, (await call(who, method, path, method === 'get' ? undefined : {})).status]).toEqual([path, 403]);
  });
  it('is not there at all when the school’s switch is off or the bucket is missing', async () => {
    await settings({ enabled: false });
    expect((await call(ADMIN, 'get', '/status')).body.data).toEqual({ enabled: false });
    for (const [method, path] of ROUTES) expect([path, (await call(ADMIN, method, path, method === 'get' ? undefined : {})).body.code]).toEqual([path, 'MEDIA_LIBRARY_OFF']);
    await settings();
    supabase.storage.getBucket.mockResolvedValue({ data: null, error: { message: 'Bucket not found' } });
    store.forgetReady();
    expect((await call(ADMIN, 'get', '/status')).body.data).toEqual({ enabled: false });
  });
  it('“View as” may look and not change', async () => {
    const asAnn = { ...ANN, impersonator: { userId: ADMIN.userId, username: 'p1' } };
    expect((await call(asAnn, 'get', '/items')).status).toBe(200);
    expect((await call(asAnn, 'post', '/folders', { name: 'X' })).status).toBe(403);
  });
  it('another school’s ids are not found, one by one or in a batch', async () => {
    const item = await add(ANN);
    const f = await folder(ANN, 'Ours');
    const nope = async (method, path, body) => expect([path, (await call(OUTSIDER, method, path, body)).status]).toEqual([path, 404]);
    await nope('get', `/items/${item.itemId}/link`);
    await nope('patch', `/items/${item.itemId}`, { caption: 'x' });
    await nope('post', `/items/${item.itemId}/finish`);
    await nope('get', `/items?folder=${f.folderId}`);
    await nope('patch', `/folders/${f.folderId}`, { name: 'x' });
    await nope('post', '/folders', { name: 'x', parentId: f.folderId });
    for (const action of ['move', 'pin', 'unpin', 'trash', 'restore', 'erase']) {
      expect((await act(OUTSIDER, action, { itemIds: [item.itemId] })).status).toBe(404);
      if (action !== 'pin' && action !== 'unpin') expect((await act(OUTSIDER, action, { folderIds: [f.folderId] })).status).toBe(404);
    }
    expect((await call(OUTSIDER, 'post', '/links', { itemIds: [item.itemId] })).body.data).toEqual([]);
    expect((await call(OUTSIDER, 'post', '/items', { clientKey: randomUUID(), fileName: 'a.jpg', sizeBytes: 9, folderId: f.folderId })).status).toBe(404);
    expect((await list(OUTSIDER, '?q=IMG')).items).toEqual([]);
    expect(await names(ANN, '')).toEqual(['IMG_1.jpg']);
  });
  it('a teacher changes what they added and nothing else; a manager changes anything', async () => {
    const item = await add(ANN);
    expect((await call(BEN, 'patch', `/items/${item.itemId}`, { caption: 'Hi' })).body.code).toBe('NOT_YOURS');
    for (const action of ['move', 'pin', 'trash']) expect((await act(BEN, action, { itemIds: [item.itemId] })).status).toBe(403);
    expect((await call(ANN, 'patch', `/items/${item.itemId}`, { caption: ' Hi ' })).body.data.caption).toBe('Hi');
    expect((await call(ADMIN, 'patch', `/items/${item.itemId}`, { name: 'Fair' })).body.data.name).toBe('Fair.jpg');
    const bens = await add(BEN);
    const mixed = await act(ANN, 'trash', { itemIds: [item.itemId, bens.itemId] });
    expect(mixed.status).toBe(403);
    expect((await list(ANN)).items).toHaveLength(2); // nothing changed
    expect((await call(ANN, 'delete', '/trash')).status).toBe(403);
  });
});

describe('uploading', () => {
  it('goes to an id-only path, stays hidden until it is checked, and finishing twice is harmless', async () => {
    const { res, body } = await begin(ANN, { fields: { fileName: 'Grade 3 Sam.jpg' } });
    const { itemId, uploads } = res.body.data;
    expect(pathOf(uploads.original)).toMatch(/^[0-9a-f-]{36}\/[0-9a-f-]{36}\.jpg$/);
    expect(await names(ANN, '')).toEqual([]);
    expect((await call(ANN, 'post', `/items/${itemId}/finish`)).body.code).toBe('FILE_NOT_ARRIVED');
    stored.set(pathOf(uploads.original), body);
    expect((await call(BEN, 'post', `/items/${itemId}/finish`)).status).toBe(404);
    const [one, two] = [await call(ANN, 'post', `/items/${itemId}/finish`), await call(ANN, 'post', `/items/${itemId}/finish`)];
    expect([one.status, two.status]).toEqual([200, 200]);
    expect(one.body.data).toMatchObject({ name: 'Grade 3 Sam.jpg', hasPreview: false });
    expect(await used()).toBe(body.length);
  });
  it('asked twice with one key, it is one file; what already arrived is not sent again', async () => {
    const clientKey = randomUUID();
    const [a, b] = await Promise.all([begin(ANN, { fields: { clientKey } }), begin(ANN, { fields: { clientKey } })]);
    expect(a.res.body.data.itemId).toBe(b.res.body.data.itemId);
    stored.set(pathOf(a.res.body.data.uploads.original), a.body);
    expect((await begin(ANN, { fields: { clientKey } })).res.body.data.uploads.original).toEqual({ stored: true });
    await call(ANN, 'post', `/items/${a.res.body.data.itemId}/finish`);
    expect((await begin(ANN, { fields: { clientKey } })).res.body.data).toMatchObject({ status: 'ready', uploads: {} });
    expect((await begin(ANN, { body: JPEG(99), fields: { clientKey } })).res.body.code).toBe('FILE_CHANGED');
    expect(await used()).toBe(40);
  });
  it('refuses the wrong kinds and sizes before and after', async () => {
    const refuse = async (fields) => (await begin(ANN, { fields })).res.status;
    expect(await refuse({ fileName: 'a.svg' })).toBe(400);
    expect(await refuse({ fileName: 'a.mp4' })).toBe(400);
    expect(await refuse({ sizeBytes: 0 })).toBe(400);
    expect(await refuse({ sizeBytes: 101 * 1024 * 1024 })).toBe(413);
    for (const [body, code] of [[JPEG(41), 'FILE_SIZE'], [Buffer.alloc(40, 65), 'FILE_CONTENTS']]) {
      const { res } = await begin(ANN);
      const { itemId, uploads } = res.body.data;
      stored.set(pathOf(uploads.original), body);
      expect((await call(ANN, 'post', `/items/${itemId}/finish`)).body.code).toBe(code);
      expect((await call(ANN, 'post', `/items/${itemId}/finish`)).status).toBe(404);
      await cleanup.drainDeletions();
      expect(stored.size).toBe(0);
    }
    expect(await used()).toBe(0);
  });
  it('keeps the photo when its preview is bad, and a preview can be made later', async () => {
    const { res, body } = await begin(ANN, { fields: { copies: { view: 30, thumb: 20 } } });
    const { itemId, uploads } = res.body.data;
    stored.set(pathOf(uploads.original), body);
    stored.set(pathOf(uploads.view), Buffer.alloc(30, 65));
    stored.set(pathOf(uploads.thumb), JPEG(20));
    expect((await call(ANN, 'post', `/items/${itemId}/finish`)).body.data).toMatchObject({ hasPreview: false, thumbUrl: null });
    expect(await used()).toBe(40);
    expect((await call(ANN, 'get', `/items/${itemId}/link`)).body.code).toBe('NO_PREVIEW');

    expect((await call(BEN, 'post', `/items/${itemId}/preview`, { copies: { view: 30, thumb: 20 } })).status).toBe(403);
    const made = (await call(ANN, 'post', `/items/${itemId}/preview`, { copies: { view: 30, thumb: 20 } })).body.data;
    stored.set(made.paths.view, JPEG(30));
    stored.set(made.paths.thumb, JPEG(20));
    const other = await add(BEN);
    const { rows: [o] } = await db().query('SELECT view_path, thumb_path FROM media_library_items WHERE item_id = $1', [other.itemId]);
    expect((await call(ANN, 'post', `/items/${itemId}/preview/finish`, { paths: { view: o.view_path, thumb: o.thumb_path } })).status).toBe(400);
    const done = await call(ANN, 'post', `/items/${itemId}/preview/finish`, { paths: made.paths });
    expect(done.body.data.hasPreview).toBe(true);
    expect(await used()).toBe(90 + 90);
  });
  it('uploads side by side can’t pass the limit together', async () => {
    await settings({ limit: 100 });
    const tries = await Promise.all(Array.from({ length: 6 }, () => begin(ANN)));
    expect(tries.map((t) => t.res.status).sort()).toEqual([201, 201, 409, 409, 409, 409]);
    expect(tries.find((t) => t.res.status === 409).res.body).toMatchObject({ code: 'STORAGE_FULL', data: { usedBytes: 80, limitBytes: 100 } });
    const first = tries.find((t) => t.res.status === 201).res.body.data;
    expect((await call(ANN, 'delete', `/items/${first.itemId}/upload`)).status).toBe(200);
    expect(await used()).toBe(40);
  });
  it('lands at the top level when its folder went to the trash meanwhile', async () => {
    const f = await folder(ANN, 'Trip');
    const { res, body } = await begin(ANN, { fields: { folderId: f.folderId } });
    stored.set(pathOf(res.body.data.uploads.original), body);
    await act(ANN, 'trash', { folderIds: [f.folderId] });
    expect((await call(ANN, 'post', `/items/${res.body.data.itemId}/finish`)).body.data.folderId).toBeNull();
  });
  it('finds what is already in the folder: same name, size and date', async () => {
    await add(ANN, { fields: { takenAt: '2026-05-01T09:30:00' } });
    const files = [
      { key: 'same', name: 'img_1.JPG', sizeBytes: 40, takenAt: '2026-05-01T09:30:00' },
      { key: 'date', name: 'IMG_1.jpg', sizeBytes: 40, takenAt: '2026-05-02T09:30:00' },
      { key: 'size', name: 'IMG_1.jpg', sizeBytes: 41, takenAt: '2026-05-01T09:30:00' },
    ];
    expect((await call(ANN, 'post', '/duplicates', { folderId: null, files })).body.data).toEqual(['same']);
  });
});

describe('looking', () => {
  it('sorts both ways, pinned first, a page at a time without gaps', async () => {
    const days = ['2026-05-03', '2026-05-01', '2026-05-02', '2026-05-05', '2026-05-04'];
    const all = [];
    for (const [i, d] of days.entries()) all.push(await add(ANN, { body: JPEG(50 - i), fields: { fileName: `p${i}.jpg`, takenAt: `${d}T10:00:00`, takenOffset: -240 } }));
    await act(ANN, 'pin', { itemIds: [all[1].itemId, all[2].itemId] });
    expect(await names(ANN, '?sort=taken')).toEqual(['p2.jpg', 'p1.jpg', 'p3.jpg', 'p4.jpg', 'p0.jpg']);
    expect(await names(ANN, '?sort=name&dir=asc')).toEqual(['p1.jpg', 'p2.jpg', 'p0.jpg', 'p3.jpg', 'p4.jpg']);
    for (const sort of ['taken', 'added', 'name', 'size']) {
      for (const dir of ['asc', 'desc']) {
        const whole = await names(ANN, `?sort=${sort}&dir=${dir}`);
        const seen = [];
        let next = '';
        do {
          const page = await list(ANN, `?sort=${sort}&dir=${dir}&limit=2${next && `&cursor=${next}`}`);
          seen.push(...page.items.map((i) => i.name));
          next = page.next;
        } while (next);
        expect(seen).toEqual(whole);
      }
    }
  });
  it('a photo without a date uses the day it was added; a corrected date sticks and can be cleared', async () => {
    const item = await add(ANN);
    expect(item).toMatchObject({ takenAt: null, takenSource: null, takenDay: item.addedDay });
    const fixed = (await call(ANN, 'patch', `/items/${item.itemId}`, { takenAt: '2020-01-02T00:00:00' })).body.data;
    expect(fixed).toMatchObject({ takenAt: '2020-01-02T00:00:00', takenSource: 'manual', takenDay: '2020-01-02' });
    expect((await call(ANN, 'patch', `/items/${item.itemId}`, { takenAt: '2020-02-31T00:00:00' })).status).toBe(400);
    expect((await call(ANN, 'patch', `/items/${item.itemId}`, { takenAt: null })).body.data).toMatchObject({ takenAt: null, takenDay: item.addedDay });
  });
  it('searches names, captions and folder names, and % is just a character', async () => {
    const f = await folder(ANN, 'Science fair');
    await add(ANN, { fields: { fileName: 'a.jpg', folderId: f.folderId } });
    const b = await add(BEN, { fields: { fileName: '100% done.pdf' }, body: Buffer.from('%PDF-1.7 x') });
    await call(BEN, 'patch', `/items/${b.itemId}`, { caption: 'Science poster' });
    expect((await names(ANN, '?q=science')).sort()).toEqual(['100% done.pdf', 'a.jpg']);
    expect((await list(ANN, '?q=science')).folderIds).toEqual([f.folderId]);
    expect(await names(ANN, '?q=%25')).toEqual(['100% done.pdf']);
    expect(await names(ANN, '?q=science&type=pdf')).toEqual(['100% done.pdf']);
    expect(await names(ANN, `?q=science&by=${ANN.userId}`)).toEqual(['a.jpg']);
    expect((await call(ANN, 'get', '/people')).body.data).toHaveLength(2);
  });
  it('keeps one link per picture so browsers use their cache; originals get a short one', async () => {
    const item = await add(ANN);
    const first = (await list(ANN)).items[0].thumbUrl;
    expect((await list(BEN)).items[0].thumbUrl).toBe(first);
    expect(first).toContain(`for=${3 * 24 * 3600}`);
    const view = async () => (await call(ANN, 'get', `/items/${item.itemId}/link`)).body.data.url;
    const v = await view();
    expect(await view()).toBe(v);
    // Nearly out: a new one, not a link that dies while the page is open.
    await db().query("UPDATE media_library_items SET thumb_link_until = NOW() + INTERVAL '2 hours', view_link_until = NOW() - INTERVAL '1 minute'");
    expect((await list(ANN)).items[0].thumbUrl).not.toBe(first);
    expect(await view()).not.toBe(v);
    const original = (await call(ANN, 'get', `/items/${item.itemId}/link?of=original`)).body.data;
    expect(original.url).toContain('for=600');
    expect(original.url).not.toContain('IMG_1');
    const { rows: [{ bytes }] } = await db().query('SELECT bytes FROM media_library_downloads WHERE school = $1', [SCHOOL]);
    // Two people's thumbnails and a renewed one, two screen copies, one original (the thumbnail also came back with the upload).
    expect(Number(bytes)).toBe(20 * 3 + 30 * 2 + 40);
  });
});

describe('folders', () => {
  it('one name per place, whatever the capitals; a rename and a move follow it too', async () => {
    const a = await folder(ANN, 'Trips');
    expect((await call(ANN, 'post', '/folders', { name: ' trips ' })).body.code).toBe('NAME_TAKEN');
    const b = await folder(ANN, 'Trips', a.folderId);
    expect((await call(ANN, 'patch', `/folders/${b.folderId}`, { parentId: null })).body.code).toBe('NAME_TAKEN');
    expect((await act(ANN, 'move', { folderIds: [b.folderId], toFolderId: null })).body.code).toBe('NAME_TAKEN');
    expect((await call(ANN, 'patch', `/folders/${b.folderId}`, { name: 'Zoo', parentId: null })).body.data).toMatchObject({ name: 'Zoo', parentId: null });
    expect((await call(ANN, 'post', '/folders', { name: '  ' })).status).toBe(400);
  });
  it('never a loop, even with two moves at once', async () => {
    const a = await folder(ANN, 'A');
    const b = await folder(ANN, 'B', a.folderId);
    const c = await folder(ANN, 'C', b.folderId);
    expect((await call(ANN, 'patch', `/folders/${a.folderId}`, { parentId: a.folderId })).body.code).toBe('FOLDER_LOOP');
    expect((await act(ANN, 'move', { folderIds: [a.folderId], toFolderId: c.folderId })).body.code).toBe('FOLDER_LOOP');
    const x = await folder(ANN, 'X');
    const y = await folder(ANN, 'Y');
    const both = await Promise.all([
      act(ANN, 'move', { folderIds: [x.folderId], toFolderId: y.folderId }), act(ANN, 'move', { folderIds: [y.folderId], toFolderId: x.folderId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });
  it('its maker changes it only while everything inside is theirs', async () => {
    const a = await folder(ANN, 'A');
    const deep = await folder(ANN, 'Deep', a.folderId);
    expect((await call(BEN, 'patch', `/folders/${a.folderId}`, { name: 'B' })).body.code).toBe('NOT_YOURS');
    await add(BEN, { fields: { folderId: deep.folderId } });
    for (const res of [await call(ANN, 'patch', `/folders/${a.folderId}`, { name: 'B' }), await act(ANN, 'trash', { folderIds: [a.folderId] }), await act(ANN, 'move', { folderIds: [deep.folderId], toFolderId: null })]) {
      expect(res.body.code).toBe('FOLDER_HAS_OTHERS');
    }
    expect((await call(ADMIN, 'patch', `/folders/${a.folderId}`, { name: 'B' })).status).toBe(200);
  });
});

describe('the trash', () => {
  it('a folder goes and comes back whole, under a free name, at the top when its place is gone', async () => {
    const top = await folder(ANN, 'Top');
    const f = await folder(ANN, 'Trip', top.folderId);
    const sub = await folder(ANN, 'Bus', f.folderId);
    const inSub = await add(ANN, { fields: { folderId: sub.folderId } });
    const before = await used();
    expect((await act(ANN, 'trash', { folderIds: [f.folderId] })).status).toBe(200);
    expect(await used()).toBe(before); // trash still takes space
    const trash = (await call(ANN, 'get', '/trash')).body.data;
    expect(trash).toMatchObject({ items: [], folders: [{ name: 'Trip', files: 1 }] });
    expect((await call(BEN, 'get', '/trash')).body.data.folders).toEqual([]);
    expect((await call(ANN, 'get', `/items/${inSub.itemId}/link`)).status).toBe(404);
    await act(ANN, 'trash', { folderIds: [top.folderId] });
    await folder(ANN, 'trip');
    expect((await act(ANN, 'restore', { folderIds: [f.folderId] })).status).toBe(200);
    const folders = (await call(ANN, 'get', '/folders')).body.data;
    expect(folders.find((x) => x.folderId === f.folderId)).toMatchObject({ parentId: null, name: 'Trip (2)' });
    expect((await list(ANN, `?folder=${sub.folderId}`)).items).toHaveLength(1);
  });
  it('a file deleted on its own stays deleted when its folder comes back', async () => {
    const f = await folder(ANN, 'F');
    const [one] = [await add(ANN, { fields: { folderId: f.folderId } }), await add(ANN, { fields: { folderId: f.folderId } })];
    await act(ANN, 'trash', { itemIds: [one.itemId] });
    await act(ANN, 'trash', { folderIds: [f.folderId] });
    await act(ANN, 'restore', { folderIds: [f.folderId] });
    expect((await list(ANN, `?folder=${f.folderId}`)).items).toHaveLength(1);
    await act(ANN, 'restore', { itemIds: [one.itemId] });
    expect((await list(ANN, `?folder=${f.folderId}`)).items).toHaveLength(2);
  });
  it('erasing gives the space back and removes every stored object', async () => {
    const item = await add(ANN);
    expect((await act(ANN, 'erase', { itemIds: [item.itemId] })).status).toBe(404); // only from the trash
    await act(ADMIN, 'trash', { itemIds: [item.itemId] });
    expect((await act(BEN, 'erase', { itemIds: [item.itemId] })).status).toBe(403);
    expect((await act(ANN, 'erase', { itemIds: [item.itemId] })).status).toBe(200);
    expect(await used()).toBe(0);
    await cleanup.drainDeletions();
    expect(stored.size).toBe(0);
  });
  it('a manager empties it', async () => {
    const f = await folder(ANN, 'F');
    await add(ANN, { fields: { folderId: f.folderId } });
    const kept = await add(ANN);
    await act(ANN, 'trash', { folderIds: [f.folderId] });
    expect((await call(ADMIN, 'delete', '/trash')).body.data).toEqual({ files: 1 });
    expect((await list(ANN)).items.map((i) => i.itemId)).toEqual([kept.itemId]);
    expect(await used()).toBe(90);
  });
});

describe('cleaning up', () => {
  it('clears month-old trash and unfinished uploads, and nothing younger', async () => {
    const [old, recent] = [await add(ANN), await add(ANN)];
    await act(ANN, 'trash', { itemIds: [old.itemId, recent.itemId] });
    await db().query("UPDATE media_library_items SET deleted_at = NOW() - INTERVAL '31 days' WHERE item_id = $1", [old.itemId]);
    const [stale, fresh] = [(await begin(ANN)).res.body.data, (await begin(ANN)).res.body.data];
    await db().query("UPDATE media_library_items SET last_ticket_at = NOW() - INTERVAL '49 hours' WHERE item_id = $1", [stale.itemId]);
    await cleanup.tick();
    const { rows } = await db().query('SELECT item_id FROM media_library_items');
    expect(rows.map((r) => r.item_id).sort()).toEqual([recent.itemId, fresh.itemId].sort());
  });
  it('tries a failed erase again, and erases once more after the upload links are dead', async () => {
    const item = await add(ANN);
    supabase._mockStorage.remove.mockResolvedValue({ data: null, error: { message: 'down' } });
    await act(ANN, 'trash', { itemIds: [item.itemId] });
    await act(ANN, 'erase', { itemIds: [item.itemId] });
    await cleanup.drainDeletions();
    const queued = async () => (await db().query('SELECT attempts, not_before > NOW() AS later FROM media_library_deletions')).rows;
    expect((await queued())).toHaveLength(3);
    expect((await queued())[0].attempts).toBeGreaterThan(0);
    supabase._mockStorage.remove.mockImplementation(async (paths) => { paths.forEach((p) => stored.delete(p)); return { data: [], error: null }; });
    await db().query('UPDATE media_library_deletions SET not_before = NOW()');
    await cleanup.drainDeletions();
    expect(stored.size).toBe(0);
    expect((await queued()).every((r) => r.later)).toBe(true);
    await db().query('UPDATE media_library_deletions SET not_before = NOW(), final_after = NOW()');
    await cleanup.drainDeletions();
    expect(await queued()).toEqual([]);
  });
});
