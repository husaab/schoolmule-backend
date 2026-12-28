// The Media Library against the real schema: who may do what, uploads and what
// arrives, the limit, folders, the trash, links and cleanup. Storage is a map.
const { randomUUID } = require('crypto');
const supabase = require('../../../config/supabaseClient');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const store = require('../../../services/media/store');
const cleanup = require('../../../services/media/cleanup');
const accessStore = require('../../../services/access/accessStore');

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
const CAT = person(7);
const PEOPLE = [ADMIN, CAT, ANN, BEN, PARENT, STUDENT, OUTSIDER];

const JPEG = (n = 40) => Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(n - 4, 1)]);
const db = () => getTestPool();
const stored = new Map();
const realFetch = global.fetch;

const call = (who, method, path, body) => {
  const r = authenticatedRequest(method, `${BASE}${path}`, who);
  return body === undefined ? r : r.send(body);
};
const share = async (who, selection, to, level = 'view') => {
  const res = await call(who, 'post', '/sharing/add', { ...selection, userIds: to ? [to.userId] : [], everyone: !to, level });
  expect(res.body).toMatchObject({ status: 'success' });
  return res.body.data;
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
  // Ann and Ben may keep files of their own; Cat may not until given `media`.
  const { rows: [role] } = await db().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Photos', '{media}') RETURNING role_id", [SCHOOL]);
  await db().query('UPDATE users SET staff_role_id = $1 WHERE user_id = ANY($2::uuid[])', [role.role_id, [ANN.userId, BEN.userId]]);
  // Without `media`: only a role that leaves it out (a teacher has it by default).
  const { rows: [without] } = await db().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Without photos', '{students}') RETURNING role_id", [SCHOOL]);
  await db().query('UPDATE users SET staff_role_id = $1 WHERE user_id = ANY($2::uuid[])', [without.role_id, [CAT.userId]]);
  accessStore.invalidateAll();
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
    ['get', '/folders'], ['post', '/folders'], ['patch', `/folders/${randomUUID()}`], ['get', '/items'], ['get', '/items/look?ids='], ['get', '/people'], ['post', '/items'],
    ['post', `/items/${randomUUID()}/finish`], ['delete', `/items/${randomUUID()}/upload`], ['post', `/items/${randomUUID()}/preview`],
    ['post', `/items/${randomUUID()}/preview/finish`], ['post', `/items/${randomUUID()}/retry-video`], ['patch', `/items/${randomUUID()}`], ['get', `/items/${randomUUID()}/link`],
    ['post', '/links'], ['post', '/duplicates'], ['post', '/actions'], ['post', '/folders/ensure'], ['get', '/selection?all=1'], ['post', '/manifest'], ['post', `/changes/${randomUUID()}/undo`], ['get', '/trash'], ['delete', '/trash'],
  ];
  it.each([['a parent', PARENT], ['a student', STUDENT]])('%s is refused everywhere', async (_, who) => {
    for (const [method, path] of [['get', '/status'], ...ROUTES]) expect([path, (await call(who, method, path, method === 'get' ? undefined : {})).status]).toEqual([path, 403]);
  });
  it('is not there at all when the school’s switch is off or the bucket is missing', async () => {
    await settings({ enabled: false });
    expect((await call(ADMIN, 'get', '/status')).body.data).toEqual({ enabled: false, on: false });
    for (const [method, path] of ROUTES) expect([path, (await call(ADMIN, method, path, method === 'get' ? undefined : {})).body.code]).toEqual([path, 'MEDIA_LIBRARY_OFF']);
    await settings();
    supabase.storage.getBucket.mockResolvedValue({ data: null, error: { message: 'Bucket not found' } });
    store.forgetReady();
    expect((await call(ADMIN, 'get', '/status')).body.data).toEqual({ enabled: false, on: false });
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
    await share(ADMIN, { itemIds: [item.itemId] }, BEN);
    expect((await call(BEN, 'patch', `/items/${item.itemId}`, { caption: 'Hi' })).body.code).toBe('NOT_YOURS');
    for (const action of ['move', 'pin', 'trash']) expect((await act(BEN, action, { itemIds: [item.itemId] })).status).toBe(403);
    expect((await call(ANN, 'patch', `/items/${item.itemId}`, { caption: ' Hi ' })).body.data.caption).toBe('Hi');
    expect((await call(ADMIN, 'patch', `/items/${item.itemId}`, { name: 'Fair' })).body.data.name).toBe('Fair.jpg');
    const bens = await add(BEN);
    await share(BEN, { itemIds: [bens.itemId] }, ANN);
    const mixed = await act(ANN, 'trash', { itemIds: [item.itemId, bens.itemId] });
    expect(mixed.body.data).toMatchObject({ files: 1, left: { files: 1 }, why: 'you can view them but not change them', gone: 0 });
    expect((await list(ANN, '?view=shared')).items.map((i) => i.itemId)).toEqual([bens.itemId]);
    expect((await list(ANN)).items).toEqual([]);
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
    expect(await refuse({ fileName: 'a.avi' })).toBe(400);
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

    expect((await call(BEN, 'post', `/items/${itemId}/preview`, { copies: { view: 30, thumb: 20 } })).status).toBe(404);
    await share(ANN, { itemIds: [itemId] }, BEN);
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
    await share(BEN, { itemIds: [b.itemId] }, ANN);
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
    expect((await list(ADMIN)).items[0].thumbUrl).toBe(first);
    expect(first).toContain('for=3600');
    const view = async () => (await call(ANN, 'get', `/items/${item.itemId}/link`)).body.data.url;
    const v = await view();
    expect(await view()).toBe(v);
    // Nearly out: a new one, not a link that dies while the page is open.
    await db().query("UPDATE media_library_items SET thumb_link_until = NOW() + INTERVAL '20 minutes', view_link_until = NOW() - INTERVAL '1 minute'");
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
    expect((await act(ANN, 'move', { folderIds: [b.folderId], toFolderId: null })).body.code).toBe('NAME_TAKEN');
    expect((await call(ANN, 'patch', `/folders/${b.folderId}`, { name: 'Zoo' })).body.data).toMatchObject({ name: 'Zoo', parentId: a.folderId });
    // Ben can't see Ann's, so the name is free for Ben, and says nothing.
    expect((await call(BEN, 'post', '/folders', { name: 'Trips' })).status).toBe(201);
    expect((await call(ANN, 'post', '/folders', { name: '  ' })).status).toBe(400);
  });
  it('never a loop, even with two moves at once', async () => {
    const a = await folder(ANN, 'A');
    const b = await folder(ANN, 'B', a.folderId);
    const c = await folder(ANN, 'C', b.folderId);
    expect((await act(ANN, 'move', { folderIds: [a.folderId], toFolderId: a.folderId })).body.code).toBe('FOLDER_LOOP');
    expect((await act(ANN, 'move', { folderIds: [a.folderId], toFolderId: c.folderId })).body.code).toBe('FOLDER_LOOP');
    const x = await folder(ANN, 'X');
    const y = await folder(ANN, 'Y');
    const both = await Promise.all([
      act(ANN, 'move', { folderIds: [x.folderId], toFolderId: y.folderId }), act(ANN, 'move', { folderIds: [y.folderId], toFolderId: x.folderId })]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
  });
  it('made by someone who may only add there, it is theirs to change while everything inside is', async () => {
    const top = await folder(ADMIN, 'Events');
    await share(ADMIN, { folderIds: [top.folderId] }, CAT, 'add');
    await share(ADMIN, { folderIds: [top.folderId] }, BEN, 'add');
    const a = await folder(CAT, 'A', top.folderId);
    const deep = await folder(CAT, 'Deep', a.folderId);
    expect((await call(BEN, 'patch', `/folders/${a.folderId}`, { name: 'B' })).body.code).toBe('NOT_YOURS');
    expect((await call(CAT, 'patch', `/folders/${a.folderId}`, { name: 'A2' })).status).toBe(200);
    await add(BEN, { fields: { folderId: deep.folderId } });
    for (const res of [await call(CAT, 'patch', `/folders/${a.folderId}`, { name: 'B' }), await act(CAT, 'trash', { folderIds: [a.folderId] }), await act(CAT, 'move', { folderIds: [deep.folderId], toFolderId: top.folderId })]) {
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
    await share(ANN, { itemIds: [item.itemId] }, BEN, 'edit');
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

// ─── The Drive-like part ───

const choose = async (who, qs) => (await call(who, 'get', `/selection?all=1${qs}`)).body.data;
const undo = (who, changeId) => call(who, 'post', `/changes/${changeId}/undo`);
/** Many files at once, straight into the table. */
const seed = async (who, n, folderId = null) => (await db().query(
  `INSERT INTO media_library_items (school, folder_id, uploaded_by, client_key, status, kind, file_name, content_type, original_path, size_bytes, sorted_at, placed_at)
   SELECT $1, $2, $3, gen_random_uuid(), 'ready', 'photo', 'S' || lpad(g::text, 4, '0') || '.jpg', 'image/jpeg', gen_random_uuid()::text, 10, timestamp '2026-01-01' + g * interval '1 hour', now() - interval '1 minute'
     FROM generate_series(1, $4) g RETURNING item_id`, [SCHOOL, folderId, who.userId, n])).rows.map((r) => r.item_id);
const inFolder = async (folderId) => Number((await db().query('SELECT count(*) FROM media_library_items WHERE folder_id IS NOT DISTINCT FROM $1::uuid AND deleted_at IS NULL', [folderId])).rows[0].count);

describe('Select all', () => {
  it('takes every file and folder of the place across pages, as it was when chosen, less the ones taken out', async () => {
    await settings({ limit: 10_000_000 });
    const [from, to] = [await folder(ANN, 'From'), await folder(ANN, 'To')];
    const inner = await folder(ANN, 'Inner', from.folderId);
    const ids = await seed(ANN, 450, from.folderId);
    await seed(ANN, 3, inner.folderId);
    const picked = await choose(ANN, `&folder=${from.folderId}`);
    expect(picked).toMatchObject({ files: 450, folders: 1, allFiles: 453, bytes: 4530, lockedFiles: 0, lockedFolders: 0, allPinned: false });
    const late = await add(ANN, { fields: { folderId: from.folderId } });
    const moved = await act(ANN, 'move', { all: { folder: from.folderId }, asOf: picked.asOf, exceptItemIds: [ids[0]], toFolderId: to.folderId });
    expect(moved.body.data).toMatchObject({ files: 449, folders: 1, left: { files: 0, folders: 0 }, gone: 0 });
    expect((await list(ANN, `?folder=${from.folderId}`)).items.map((i) => i.itemId).sort()).toEqual([ids[0], late.itemId].sort());
    expect(await inFolder(to.folderId)).toBe(449);
    expect(await inFolder(inner.folderId)).toBe(3);
    // One request undoes the lot.
    expect((await undo(ANN, moved.body.data.changeId)).body.data).toEqual({ files: 449, folders: 1, left: 0 });
    expect(await inFolder(from.folderId)).toBe(451);
  });
  it('of a search or a filter means what the search shows', async () => {
    const f = await folder(ANN, 'Science fair');
    await add(ANN, { fields: { folderId: f.folderId } });
    const b = await add(BEN, { fields: { fileName: 'science.pdf' }, body: Buffer.from('%PDF-1.7 x') });
    await share(BEN, { itemIds: [b.itemId] }, ANN);
    await add(ANN);
    expect(await choose(ANN, '&q=science')).toMatchObject({ files: 2, folders: 1, allFiles: 2, lockedFiles: 1 });
    const pdfs = await choose(ADMIN, '&type=pdf');
    expect(pdfs).toMatchObject({ files: 1, folders: 0 });
    await act(ADMIN, 'trash', { all: { type: 'pdf' }, asOf: pdfs.asOf });
    expect((await call(ANN, 'get', '/trash')).body.data.items).toEqual([]);
    expect((await call(BEN, 'get', '/trash')).body.data.items.map((i) => i.itemId)).toEqual([b.itemId]);
    // A file inside a chosen folder travels with it, and still counts.
    const all = await choose(ADMIN, '&q=science');
    const gone = await act(ADMIN, 'trash', { all: { q: 'science' }, asOf: all.asOf });
    expect(gone.body.data).toMatchObject({ files: 1, folders: 1 });
    expect((await call(ADMIN, 'get', '/trash')).body.data).toMatchObject({ folders: [{ name: 'Science fair', files: 1 }] });
  });
  it('refuses a moment that isn’t one, and an action that doesn’t fit the place', async () => {
    await add(ANN);
    const { asOf } = await choose(ANN, '');
    expect((await act(ANN, 'trash', { all: {}, asOf: "x'; --" })).status).toBe(400);
    expect((await act(ANN, 'trash', { all: {} })).status).toBe(400);
    expect((await act(ANN, 'erase', { all: {}, asOf })).status).toBe(400);
    expect((await act(ANN, 'trash', { all: { view: 'trash' }, asOf })).status).toBe(400);
    expect((await list(ANN)).items).toHaveLength(1);
  });
  it('never reaches another school', async () => {
    await add(ANN);
    const mine = await choose(OUTSIDER, '');
    expect(mine).toMatchObject({ files: 0, folders: 0 });
    expect((await act(OUTSIDER, 'trash', { all: {}, asOf: mine.asOf })).status).toBe(404);
    expect((await list(ANN)).items).toHaveLength(1);
  });
});

describe('only some of it is theirs', () => {
  it('does the rest, says how many were left, and undoes just that', async () => {
    const top = await folder(ADMIN, 'Events');
    await share(ADMIN, { folderIds: [top.folderId] }, CAT, 'add');
    const here = { fields: { folderId: top.folderId } };
    const [a, b] = [await add(CAT, here), await add(ADMIN, here)];
    const mine = await folder(CAT, 'Mine', top.folderId);
    const shared = await folder(CAT, 'Shared', top.folderId);
    await add(ADMIN, { fields: { folderId: shared.folderId } });
    const to = await folder(ADMIN, 'To', top.folderId);
    const picked = await choose(CAT, `&folder=${top.folderId}`);
    expect(picked).toMatchObject({ files: 2, lockedFiles: 1, folders: 3, lockedFolders: 2 });
    const res = await act(CAT, 'move', { itemIds: [a.itemId, b.itemId], folderIds: [mine.folderId, shared.folderId], from: top.folderId, toFolderId: to.folderId });
    expect(res.body.data).toMatchObject({ files: 1, folders: 1, left: { files: 1, folders: 1 }, gone: 0 });
    expect((await list(CAT, `?folder=${top.folderId}`)).items.map((i) => i.itemId)).toEqual([b.itemId]);
    await undo(CAT, res.body.data.changeId);
    expect((await list(CAT, `?folder=${top.folderId}`)).items).toHaveLength(2);
    const { rows } = await db().query('SELECT parent_id FROM media_library_folders WHERE folder_id <> $1', [top.folderId]);
    expect(rows.every((r) => r.parent_id === top.folderId)).toBe(true);
  });
  it('a folder that can’t go stays, with the reason, and the others still go', async () => {
    const [x, y, to] = [await folder(ANN, 'X'), await folder(ANN, 'Y'), await folder(ANN, 'To')];
    await folder(ANN, 'x', to.folderId);
    const res = await act(ANN, 'move', { folderIds: [x.folderId, y.folderId], toFolderId: to.folderId });
    expect(res.body.data).toMatchObject({ folders: 1, left: { folders: 1 }, why: 'a folder with that name is already there' });
    // Nothing could go: the first reason is the answer.
    const loop = await act(ANN, 'move', { folderIds: [to.folderId, x.folderId], toFolderId: to.folderId });
    expect(loop.body.code).toBe('FOLDER_LOOP');
    expect((await act(ANN, 'move', { folderIds: [to.folderId], toFolderId: to.folderId })).body.code).toBe('FOLDER_LOOP');
  });
});

describe('two people at once', () => {
  it('the second hears that files were moved or deleted, and nothing is lost', async () => {
    const [a, b, c] = [await add(ANN), await add(ANN), await add(ANN)];
    const f = await folder(ANN, 'Elsewhere');
    await act(ADMIN, 'move', { itemIds: [a.itemId], toFolderId: f.folderId });
    await act(ADMIN, 'trash', { itemIds: [b.itemId] });
    // Ann still sees all three at the top level.
    const res = await act(ANN, 'trash', { itemIds: [a.itemId, b.itemId, c.itemId], from: null });
    expect(res.body.data).toMatchObject({ files: 1, gone: 2 });
    expect(await inFolder(f.folderId)).toBe(1);
    const none = await act(ANN, 'trash', { itemIds: [a.itemId], from: null });
    expect([none.status, none.body.message]).toEqual([404, 'Someone has moved or deleted that file.']);
  });
});

describe('Undo', () => {
  it('leaves what someone changed since, and works once, only for the person who did it', async () => {
    const [a, b] = [await add(ANN), await add(ANN)];
    const [to, other] = [await folder(ANN, 'To'), await folder(ANN, 'Other')];
    const { changeId } = (await act(ANN, 'move', { itemIds: [a.itemId, b.itemId], toFolderId: to.folderId })).body.data;
    await act(ADMIN, 'move', { itemIds: [b.itemId], toFolderId: other.folderId });
    expect((await undo(ADMIN, changeId)).status).toBe(404);
    expect((await undo(OUTSIDER, changeId)).status).toBe(404);
    expect((await undo(ANN, changeId)).body.data).toEqual({ files: 1, folders: 0, left: 1 });
    expect(await inFolder(other.folderId)).toBe(1);
    expect((await undo(ANN, changeId)).body.code).toBe('ALREADY_UNDONE');
  });
  it('a pin undoes only what it changed; a rename and a folder rename go back', async () => {
    const [a, b] = [await add(ANN), await add(ANN)];
    await act(ANN, 'pin', { itemIds: [a.itemId] });
    const { changeId } = (await act(ANN, 'pin', { itemIds: [a.itemId, b.itemId] })).body.data;
    await undo(ANN, changeId);
    const pinned = (await list(ANN)).items.filter((i) => i.pinned).map((i) => i.itemId);
    expect(pinned).toEqual([a.itemId]);
    const renamed = (await call(ANN, 'patch', `/items/${a.itemId}`, { name: 'Fair' })).body.data;
    expect(renamed).toMatchObject({ name: 'Fair.jpg', changeId: expect.any(String) });
    expect((await call(ANN, 'patch', `/items/${a.itemId}`, { caption: 'x' })).body.data.changeId).toBeNull();
    await undo(ANN, renamed.changeId);
    expect(await names(ANN)).toEqual(expect.arrayContaining(['IMG_1.jpg', 'IMG_1.jpg']));
    const f = await folder(ANN, 'Old');
    const change = (await call(ANN, 'patch', `/folders/${f.folderId}`, { name: 'New' })).body.data.changeId;
    await folder(ANN, 'old');
    expect((await undo(ANN, change)).body.code).toBe('CHANGED_SINCE');
  });
  it('a delete of 200 files and a folder comes back to where it was', async () => {
    await settings({ limit: 10_000_000 });
    const f = await folder(ANN, 'Trip');
    const ids = await seed(ANN, 200, f.folderId);
    const sub = await folder(ANN, 'Bus', f.folderId);
    const one = await add(ANN, { fields: { folderId: sub.folderId } });
    const res = await act(ANN, 'trash', { itemIds: ids, folderIds: [sub.folderId], from: f.folderId });
    expect(res.body.data).toMatchObject({ files: 200, folders: 1 });
    // The trash pages through files deleted in the same moment without losing any.
    const seen = [];
    let next = '';
    do {
      const page = (await call(ANN, 'get', `/trash${next && `?before=${next}`}`)).body.data;
      seen.push(...page.items.map((i) => i.itemId));
      next = page.next;
    } while (next);
    expect(new Set(seen).size).toBe(200);
    expect((await undo(ANN, res.body.data.changeId)).body.data).toEqual({ files: 200, folders: 1, left: 0 });
    expect(await inFolder(f.folderId)).toBe(200);
    expect((await list(ANN, `?folder=${sub.folderId}`)).items[0].itemId).toBe(one.itemId);
  });
  it('doesn’t bring back a file restored and deleted again since', async () => {
    const a = await add(ANN);
    const { changeId } = (await act(ANN, 'trash', { itemIds: [a.itemId] })).body.data;
    await act(ANN, 'restore', { itemIds: [a.itemId] });
    await act(ANN, 'trash', { itemIds: [a.itemId] });
    expect((await undo(ANN, changeId)).body.code).toBe('CHANGED_SINCE');
  });
  it('“New folder with selection” is one step, and undoing it takes the folder away again', async () => {
    const [a, b] = [await add(ANN), await add(ANN)];
    const res = await act(ANN, 'move', { itemIds: [a.itemId, b.itemId], newFolder: { name: 'Eid 2026', parentId: null } });
    expect(await inFolder(res.body.data.toFolderId)).toBe(2);
    await undo(ANN, res.body.data.changeId);
    expect((await call(ANN, 'get', '/folders')).body.data).toEqual([]);
    expect((await list(ANN)).items).toHaveLength(2);
    // Nothing it may move: no empty folder is left behind.
    expect((await act(BEN, 'move', { itemIds: [a.itemId], newFolder: { name: 'Mine now', parentId: null } })).status).toBe(404);
    expect((await call(ANN, 'get', '/folders')).body.data).toEqual([]);
  });
  it('is forgotten after two days', async () => {
    const a = await add(ANN);
    const { changeId } = (await act(ANN, 'pin', { itemIds: [a.itemId] })).body.data;
    await db().query("UPDATE media_library_changes SET created_at = NOW() - INTERVAL '3 days'");
    await cleanup.tick();
    expect((await undo(ANN, changeId)).status).toBe(404);
  });
});

describe('uploading a folder', () => {
  it('makes the folders inside it once, joins ones already there, and answers in order', async () => {
    const top = await folder(ANN, 'Trips');
    await folder(BEN, 'Trips'); // Ben's own, never joined
    const paths = [['trips'], ['trips', 'Day 1'], ['trips', 'Day 1', 'Bus'], ['trips', 'Day 2']];
    const first = (await call(ANN, 'post', '/folders/ensure', { parentId: null, paths })).body.data.folderIds;
    expect(first[0]).toBe(top.folderId);
    expect(new Set(first).size).toBe(4);
    expect((await call(ANN, 'post', '/folders/ensure', { parentId: null, paths })).body.data.folderIds).toEqual(first);
    const all = (await call(ANN, 'get', '/folders')).body.data;
    expect(all.find((f) => f.name === 'Bus').parentId).toBe(first[1]);
    const deep = [Array.from({ length: 21 }, (_, i) => `d${i}`)];
    for (const bad of [deep, [], 'x', [['']], [[1]]]) expect((await call(ANN, 'post', '/folders/ensure', { parentId: null, paths: bad })).status).toBe(400);
    expect((await call(OUTSIDER, 'post', '/folders/ensure', { parentId: top.folderId, paths: [['a']] })).status).toBe(404);
  });
});

describe('places', () => {
  it('Recent and Pinned look across folders; the outline counts what isn’t loaded', async () => {
    const f = await folder(ANN, 'F');
    const [a, b] = [await add(ANN, { fields: { folderId: f.folderId, takenAt: '2026-05-01T09:30:00' } }), await add(BEN, { fields: { takenAt: '2026-05-02T09:30:00' } })];
    await share(BEN, { itemIds: [b.itemId] }, ANN);
    await act(ANN, 'pin', { itemIds: [a.itemId] });
    expect((await list(ANN, '?view=recent')).items.map((i) => i.itemId)).toEqual([b.itemId, a.itemId]);
    expect((await list(ANN, '?view=pinned')).items.map((i) => i.itemId)).toEqual([a.itemId]);
    await db().query("UPDATE media_library_items SET created_at = NOW() - INTERVAL '31 days' WHERE item_id = $1", [b.itemId]);
    expect((await list(ANN, '?view=recent')).items).toHaveLength(1);
    await seed(ANN, 30, f.folderId);
    const page = await list(ANN, `?folder=${f.folderId}&limit=5`);
    expect(page.outline).toEqual([{ pinned: true, day: '2026-05-01', count: 1 }, { pinned: false, day: '2026-01-02', count: 7 }, { pinned: false, day: '2026-01-01', count: 23 }]);
    expect((await list(ANN, `?folder=${f.folderId}&limit=5&cursor=${page.next}`)).outline).toBeUndefined();
    expect((await list(ANN, `?folder=${f.folderId}&sort=name`)).outline).toEqual([{ pinned: true, day: null, count: 1 }, { pinned: false, day: null, count: 30 }]);
  });
  it('sorts by who added a file', async () => {
    const [b, a] = [await add(BEN), await add(ANN)];
    expect((await list(ADMIN, '?sort=person&dir=asc')).items.map((i) => i.itemId)).toEqual([a.itemId, b.itemId]);
    const first = await list(ADMIN, '?sort=person&dir=desc&limit=1');
    expect(first.items[0].itemId).toBe(b.itemId);
    expect((await list(ADMIN, `?sort=person&dir=desc&limit=1&cursor=${first.next}`)).items[0].itemId).toBe(a.itemId);
  });
  it('a download lists every file with the folders it sits in', async () => {
    const f = await folder(ANN, 'Trip');
    const sub = await folder(ANN, 'Day 1', f.folderId);
    const [a, b] = [await add(ANN, { fields: { folderId: sub.folderId, fileName: 'in.jpg' } }), await add(ANN, { fields: { fileName: 'out.jpg' } })];
    await share(ANN, { itemIds: [b.itemId], folderIds: [f.folderId] }, BEN);
    const res = await call(BEN, 'post', '/manifest', { itemIds: [b.itemId], folderIds: [f.folderId] });
    expect(res.body.data.map((x) => [x.itemId, x.path])).toEqual(expect.arrayContaining([[a.itemId, ['Trip', 'Day 1']], [b.itemId, []]]));
    expect((await call(OUTSIDER, 'post', '/manifest', { itemIds: [b.itemId], folderIds: [f.folderId] })).status).toBe(404);
  });
  it('restores and erases the trash in bulk, and says what it comes to', async () => {
    const f = await folder(ANN, 'F');
    await add(ANN, { fields: { folderId: f.folderId } });
    const [a, b] = [await add(ANN), await add(BEN)];
    await act(ADMIN, 'trash', { itemIds: [a.itemId, b.itemId], folderIds: [f.folderId] });
    expect(await choose(ADMIN, '&view=trash')).toMatchObject({ files: 2, folders: 1, allFiles: 3 });
    const anns = await choose(ANN, '&view=trash');
    expect(anns).toMatchObject({ files: 1, folders: 1, allFiles: 2 });
    expect((await act(ANN, 'erase', { all: { view: 'trash' }, asOf: anns.asOf })).body.data).toMatchObject({ files: 1, folders: 1, inside: 1 });
    const { asOf } = await choose(ADMIN, '&view=trash');
    const late = await add(ANN);
    await act(ANN, 'trash', { itemIds: [late.itemId] });
    expect((await call(ADMIN, 'delete', `/trash?asOf=${encodeURIComponent(asOf)}`)).body.data).toEqual({ files: 1 });
    expect((await call(ADMIN, 'get', '/trash')).body.data.items.map((i) => i.itemId)).toEqual([late.itemId]);
  });
});
