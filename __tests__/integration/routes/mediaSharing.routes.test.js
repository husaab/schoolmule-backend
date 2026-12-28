// Who sees what in the Media Library, for every kind of person against every
// endpoint, and what happens as access is given, changed and taken away.
const { randomUUID } = require('crypto');
const supabase = require('../../../config/supabaseClient');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const store = require('../../../services/media/store');
const accessStore = require('../../../services/access/accessStore');
const { mediaShareHandler } = require('../../../services/media/shareEmail');

const BASE = '/api/media-library';
const SCHOOL = 'PLAYGROUND';
const OTHER = 'ALHAADIACADEMY';
const person = (n, over) => ({ userId: `550e8400-e29b-41d4-a716-4466554402${String(n).padStart(2, '0')}`, username: `s${n}`, email: `s${n}@playground.test`, school: SCHOOL, role: 'TEACHER', ...over });
const ADMIN = person(1, { role: 'ADMIN' });
const OWNER = person(2); // may keep files of their own (`media`)
const OWNER2 = person(3);
const TEACHER = person(4); // no `media`: sees only what is shared
const TEACHER2 = person(5);
const PARENT = person(6, { role: 'PARENT' });
const STUDENT = person(7, { role: 'STUDENT' });
const OUTSIDER = person(8, { role: 'ADMIN', school: OTHER });
const PEOPLE = [ADMIN, OWNER, OWNER2, TEACHER, TEACHER2, PARENT, STUDENT, OUTSIDER];

const db = () => getTestPool();
const call = (who, method, path, body) => {
  const r = authenticatedRequest(method, `${BASE}${path}`, who);
  return body === undefined ? r : r.send(body);
};
const ok = async (promise) => { const res = await promise; expect(res.body).toMatchObject({ status: 'success' }); return res.body.data; };
const folder = async (who, name, parentId = null) => (await ok(call(who, 'post', '/folders', { name, parentId }))).folderId;
const file = async (who, folderId = null, name = 'a.jpg') => (await db().query(
  `INSERT INTO media_library_items (school, folder_id, uploaded_by, client_key, status, kind, file_name, content_type, original_path, view_path, thumb_path, size_bytes, sorted_at, placed_at)
   VALUES ($1, $2, $3, gen_random_uuid(), 'ready', 'photo', $4, 'image/jpeg', gen_random_uuid()::text, gen_random_uuid()::text, gen_random_uuid()::text, 10, NOW(), NOW() - INTERVAL '1 minute') RETURNING item_id`,
  [who.school, folderId, who.userId, name])).rows[0].item_id;
const share = (who, thing, to, level = 'view', over = {}) => ok(call(who, 'post', '/sharing/add', { ...thing, userIds: to ? [to].flat().map((p) => p.userId) : [], everyone: !to, level, ...over }));
const unshare = (who, thing, to) => ok(call(who, 'post', '/sharing/change', { ...thing, userId: to?.userId ?? null, level: null }));
const act = (who, action, body) => call(who, 'post', '/actions', { action, ...body });
const list = async (who, qs = '') => (await ok(call(who, 'get', `/items${qs}`))).items.map((i) => i.itemId);
const folders = (who) => ok(call(who, 'get', '/folders'));
const status = async (who) => (await call(who, 'get', '/status')).body.data;
const F = (...folderIds) => ({ folderIds });
const I = (...itemIds) => ({ itemIds });

beforeEach(async () => {
  supabase._reset();
  store.forgetReady();
  const bucket = supabase._mockStorage;
  bucket.createSignedUploadUrl.mockImplementation(async (path) => ({ data: { path, token: 't', signedUrl: `https://put.test/${path}` }, error: null }));
  let n = 0;
  bucket.createSignedUrls.mockImplementation(async (paths, seconds) => ({ data: paths.map((path) => ({ path, signedUrl: `https://files.test/${path}?for=${seconds}&n=${(n += 1)}`, error: null })), error: null }));
  await db().query("INSERT INTO schools (school_code, name, timezone) VALUES ($1, 'Playground', 'EST'), ($2, 'Other', 'EST') ON CONFLICT (school_code) DO NOTHING", [SCHOOL, OTHER]);
  for (const p of PEOPLE) {
    await db().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', $4, 'Test', $5, $6, true, true) ON CONFLICT DO NOTHING`, [p.userId, p.email, p.username, p.username, p.school, p.role]);
  }
  const { rows: [role] } = await db().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Photos', '{media}') RETURNING role_id", [SCHOOL]);
  await db().query('UPDATE users SET staff_role_id = $1 WHERE user_id = ANY($2::uuid[])', [role.role_id, [OWNER.userId, OWNER2.userId]]);
  // Without `media`: only a role that leaves it out (a teacher has it by default).
  const { rows: [without] } = await db().query("INSERT INTO staff_roles (school, name, permissions) VALUES ($1, 'Without photos', '{students}') RETURNING role_id", [SCHOOL]);
  await db().query('UPDATE users SET staff_role_id = $1 WHERE user_id = ANY($2::uuid[])', [without.role_id, [TEACHER.userId, TEACHER2.userId]]);
  accessStore.invalidateAll();
  for (const s of [SCHOOL, OTHER]) await db().query('INSERT INTO media_library_settings (school, enabled, limit_bytes) VALUES ($1, TRUE, 1000000)', [s]);
});

/** Every way to ask about one file and one folder by id. What each answers to someone who may see them, change them, or neither. */
const EVERY_WAY = (itemId, folderId) => ({
  see: [
    ['get', `/items?folder=${folderId}`], ['get', `/items/${itemId}/link`], ['get', `/items/${itemId}/link?of=original`],
    ['get', `/selection?all=1&folder=${folderId}`], ['get', `/selection?folders=${folderId}`],
    ['post', '/manifest', { itemIds: [itemId], folderIds: [folderId] }], ['get', `/open?file=${itemId}`], ['get', `/open?folder=${folderId}`],
  ],
  change: [
    ['patch', `/items/${itemId}`, { caption: 'x' }], ['post', '/actions', { action: 'pin', itemIds: [itemId] }], ['patch', `/folders/${folderId}`, { name: 'New name' }],
    ['post', '/actions', { action: 'trash', itemIds: [itemId] }], ['post', '/actions', { action: 'trash', folderIds: [folderId] }],
  ],
  add: [
    ['post', '/folders', { name: 'More', parentId: folderId }], ['post', '/folders/ensure', { parentId: folderId, paths: [['Deep']] }],
    ['post', '/items', { clientKey: randomUUID(), fileName: 'b.jpg', sizeBytes: 10, folderId }],
  ],
  share: [
    ['post', '/sharing/look', { folderIds: [folderId] }], ['post', '/sharing/add', { folderIds: [folderId], userIds: [TEACHER2.userId], level: 'view' }],
    ['post', '/sharing/change', { itemIds: [itemId], userId: TEACHER2.userId, level: null }], ['post', '/sharing/link', { itemIds: [itemId], open: true }],
  ],
});
const answers = async (who, ways) => {
  const out = [];
  for (const [method, path, body] of ways) out.push((await call(who, method, path, body)).status);
  return out;
};
const all = (ways, code) => ways.map(() => expect.any(Number)).map((_, i) => (Array.isArray(code) ? code[i] : code));

describe('every kind of person, every endpoint, by guessed ids', () => {
  let top; let deep; let item;
  beforeEach(async () => {
    top = await folder(ADMIN, 'Events');
    deep = await folder(ADMIN, 'Three', await folder(ADMIN, 'Two', await folder(ADMIN, 'One', top)));
    item = await file(ADMIN, deep);
  });
  const ways = () => EVERY_WAY(item, deep);

  it('a teacher has a library of their own by default, and an admin sees and manages it', async () => {
    const PLAIN = person(9); // as every teacher is: no role of their own
    await db().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', 'Plain', 'Test', $4, 'TEACHER', true, true)`, [PLAIN.userId, PLAIN.email, PLAIN.username, PLAIN.school]);
    expect(await status(PLAIN)).toMatchObject({ enabled: true, canOwn: true, canManage: false, families: false });
    expect(await folders(PLAIN)).toEqual([]); // nothing of anyone else's
    const mine = await folder(PLAIN, 'Grade 4 trip');
    const photo = await file(PLAIN, mine);
    expect(await list(PLAIN, `?folder=${mine}`)).toEqual([photo]);
    // Another teacher and someone else with a library see none of it.
    expect((await call(OWNER, 'get', `/items?folder=${mine}`)).status).toBe(404);
    expect((await call(TEACHER, 'get', `/items?folder=${mine}`)).status).toBe(403);
    // An admin sees it without being given it, and may change it.
    expect((await folders(ADMIN)).map((f) => f.folderId)).toContain(mine);
    expect(await list(ADMIN, `?folder=${mine}`)).toEqual([photo]);
    expect((await call(ADMIN, 'patch', `/items/${photo}`, { caption: 'x' })).status).toBe(200);
    // They share it with staff themselves, never with families, and can't empty the school's trash.
    await share(PLAIN, F(mine), TEACHER, 'add');
    expect(await list(TEACHER, `?folder=${mine}`)).toEqual([photo]);
    expect((await call(PLAIN, 'get', `/albums/${mine}`)).status).toBe(403);
    expect((await call(PLAIN, 'delete', '/trash')).status).toBe(403);
  });

  it('nothing shared: no library, and nothing found by id', async () => {
    expect(await status(TEACHER)).toEqual({ enabled: false, on: true });
    const { see, change, add, share: give } = ways();
    // Only the two that open a link say something else, and that says nothing either.
    expect(await answers(TEACHER, see)).toEqual([403, 403, 403, 403, 403, 403, 404, 404]);
    expect(await answers(TEACHER, [...change, ...add, ...give])).toEqual(all([...change, ...add, ...give], 403));
    for (const path of ['/folders', '/items', '/people', '/trash', '/staff']) expect((await call(TEACHER, 'get', path)).body.code).toBe('NO_LIBRARY');
  });
  it('their own library, but not shared: as if it weren’t there', async () => {
    const { see, change, add, share: give } = ways();
    expect(await answers(OWNER, see)).toEqual([404, 404, 404, 200, 200, 404, 404, 404]);
    for (const qs of [`folders=${deep}`, `all=1&folder=${deep}`]) expect(await ok(call(OWNER, 'get', `/selection?${qs}`))).toMatchObject({ files: 0, folders: 0, allFiles: 0, bytes: 0, lockedFiles: 0, lockedFolders: 0 });
    expect(await answers(OWNER, [...change, ...add, ...give])).toEqual(all([...change, ...add, ...give], 404));
    expect(await folders(OWNER)).toEqual([]);
    for (const qs of ['', '?q=a', '?q=Three', '?view=recent', '?view=pinned', '?view=shared']) expect(await list(OWNER, qs)).toEqual([]);
    expect(await ok(call(OWNER, 'get', '/people'))).toEqual([]);
    expect(await ok(call(OWNER, 'get', '/selection?all=1'))).toMatchObject({ files: 0, folders: 0, allFiles: 0 });
    expect(await ok(call(OWNER, 'post', '/duplicates', { folderId: deep, files: [{ key: 'k', name: 'a.jpg', sizeBytes: 10 }] }))).toEqual([]);
  });
  it.each([['view', [403, 403, 403]], ['add', [201, 200, 201]]])('Can %s on the folder three above', async (level, adding) => {
    await share(ADMIN, F(top), TEACHER, level);
    const { see, change, add, share: give } = ways();
    expect(await answers(TEACHER, see)).toEqual(all(see, 200));
    expect(await answers(TEACHER, change)).toEqual(all(change, 403));
    expect(await answers(TEACHER, add)).toEqual(adding);
    expect(await answers(TEACHER, give)).toEqual(all(give, 403));
    expect((await call(TEACHER, 'post', '/folders', { name: 'Mine' })).status).toBe(403); // no top level of their own
  });
  it('Can edit on the folder three above', async () => {
    await share(ADMIN, F(top), TEACHER, 'edit');
    const { see, change, add, share: give } = ways();
    expect(await answers(TEACHER, see)).toEqual(all(see, 200));
    expect(await answers(TEACHER, add)).toEqual([201, 200, 201]);
    expect(await answers(TEACHER, give)).toEqual(all(give, 403));
    expect(await answers(TEACHER, change)).toEqual([200, 200, 200, 200, 200]);
    // Inside it, not the shared folder itself.
    expect((await call(TEACHER, 'patch', `/folders/${top}`, { name: 'x' })).status).toBe(403);
    expect((await act(TEACHER, 'trash', F(top))).status).toBe(403);
  });
  it('a file on its own: that file, and not a word about where it is', async () => {
    const other = await file(ADMIN, deep, 'other.jpg');
    await share(ADMIN, I(item), TEACHER, 'add'); // nothing to add to: view
    expect(await list(TEACHER, '?view=shared')).toEqual([item]);
    const { items: [seen] } = await ok(call(TEACHER, 'get', '/items?view=shared'));
    expect(seen).toMatchObject({ folderId: null, canEdit: false, canShare: false, sharedBy: 's1 Test' });
    expect(await folders(TEACHER)).toEqual([]);
    expect(await list(TEACHER, '?q=Three')).toEqual([]); // a hidden folder's name finds nothing
    expect((await call(TEACHER, 'get', `/items/${other}/link`)).status).toBe(404);
    expect((await call(TEACHER, 'get', `/items?folder=${deep}`)).status).toBe(404);
    await share(ADMIN, I(item), TEACHER, 'edit');
    expect((await call(TEACHER, 'patch', `/items/${item}`, { caption: 'x' })).status).toBe(200);
    // Taking it somewhere else would be sharing it.
    await share(ADMIN, I(item), OWNER, 'edit');
    expect((await act(OWNER, 'move', { ...I(item), toFolderId: await folder(OWNER, 'Mine') })).body.code).toBe('STAYS_HERE');
  });
  it('a manager reaches everything; another school, a parent and a student nothing', async () => {
    await share(ADMIN, F(top), null, 'edit');
    const { see, change, add, share: give } = ways();
    expect(await answers(ADMIN, [...see, ...add, ...give])).toEqual([...all(see, 200), 201, 200, 201, 200, 200, 200, 200]);
    for (const who of [PARENT, STUDENT]) expect(await answers(who, [...see, ...change, ...add, ...give])).toEqual(all([...see, ...change, ...add, ...give], 403));
    expect(await answers(OUTSIDER, [...change, ...add, ...give])).toEqual(all([...change, ...add, ...give], 404));
    expect((await answers(OUTSIDER, see)).filter((s) => s !== 404)).toEqual([200, 200]); // empty counts
    expect(await list(OUTSIDER, '?q=a')).toEqual([]);
  });
  it('“View as” shows what that person sees, and changes nothing', async () => {
    const preview = (who) => ({ ...who, impersonator: { userId: ADMIN.userId, username: 's1' } });
    expect(await status(preview(TEACHER))).toEqual({ enabled: false, on: true });
    await share(ADMIN, F(deep), TEACHER, 'edit');
    expect((await folders(preview(TEACHER))).map((f) => [f.folderId, f.parentId])).toEqual([[deep, null]]);
    expect(await list(preview(TEACHER), `?folder=${deep}`)).toEqual([item]);
    expect((await call(preview(TEACHER), 'patch', `/items/${item}`, { caption: 'x' })).status).toBe(403);
    expect((await call(preview(TEACHER), 'post', '/shared/hide', F(deep))).status).toBe(403);
    expect((await call(preview(TEACHER2), 'post', '/open', { file: item })).status).toBe(403);
  });
});

describe('sharing a folder', () => {
  it('covers what is in it now and later; the breadcrumb starts at it; the highest level wins', async () => {
    const top = await folder(ADMIN, 'Private name');
    const events = await folder(ADMIN, 'Events', top);
    const sub = await folder(ADMIN, 'Trip', events);
    await share(ADMIN, F(events), TEACHER, 'view');
    const later = await file(ADMIN, sub);
    expect(await list(TEACHER, `?folder=${sub}`)).toEqual([later]);
    const seen = await folders(TEACHER);
    expect(seen.map((f) => [f.name, f.parentId])).toEqual([['Events', null], ['Trip', events]]);
    expect(JSON.stringify(seen)).not.toContain('Private name');
    expect(seen[0]).toMatchObject({ canAdd: false, canEdit: false, canShare: false, sharedBy: 's1 Test', shared: { names: ['s4 Test'], everyone: false, more: 0 } });
    await share(ADMIN, F(sub), null, 'edit');
    expect((await call(TEACHER, 'patch', `/items/${later}`, { caption: 'x' })).status).toBe(200);
    await share(ADMIN, F(sub), null, 'view');
    await share(ADMIN, F(events), TEACHER, 'edit');
    expect((await call(TEACHER, 'patch', `/items/${later}`, { caption: 'y' })).status).toBe(200);
  });
  it('Can add: uploads, folders of their own, and only what they added is theirs to change', async () => {
    const f = await folder(ADMIN, 'Events');
    const theirs = await file(ADMIN, f);
    await share(ADMIN, F(f), TEACHER, 'add');
    const mine = await file(TEACHER, f);
    const sub = await folder(TEACHER, 'Mine', f);
    const { items } = await ok(call(TEACHER, 'get', `/items?folder=${f}`));
    expect(Object.fromEntries(items.map((i) => [i.itemId, [i.canEdit, i.canShare]]))).toEqual({ [mine]: [true, false], [theirs]: [false, false] });
    expect((await act(TEACHER, 'move', { ...I(mine), toFolderId: sub })).status).toBe(200);
    expect((await act(TEACHER, 'move', { ...I(mine), toFolderId: null })).status).toBe(403);
    // Select all changes only what is theirs.
    expect(await ok(call(TEACHER, 'get', `/selection?all=1&folder=${f}`))).toMatchObject({ files: 1, folders: 1, lockedFiles: 1, lockedFolders: 0 });
    const done = await ok(act(TEACHER, 'trash', { all: { folder: f }, asOf: (await ok(call(TEACHER, 'get', `/selection?all=1&folder=${f}`))).asOf }));
    expect(done).toMatchObject({ files: 0, folders: 1, left: { files: 1, folders: 0 } });
    // Their trash has it; undo brings it back; after access ends neither works.
    expect((await ok(call(TEACHER, 'get', '/trash'))).folders.map((x) => x.folderId)).toEqual([sub]);
    await unshare(ADMIN, F(f), TEACHER);
    expect((await call(TEACHER, 'get', '/trash')).status).toBe(403);
    expect((await call(TEACHER, 'post', `/changes/${done.changeId}/undo`)).status).toBe(403);
    await share(ADMIN, F(f), TEACHER, 'view');
    expect((await call(TEACHER, 'patch', `/items/${mine}`, { caption: 'x' })).status).toBe(404); // still in the trash
    expect((await ok(call(ADMIN, 'get', `/items?folder=${f}`))).items.map((i) => i.itemId)).toEqual([theirs]);
  });
  it('taken away: gone from everywhere at once, an upload on its way included', async () => {
    const f = await folder(OWNER, 'Events');
    const i = await file(OWNER, f);
    await act(OWNER, 'pin', I(i));
    await share(OWNER, F(f), TEACHER, 'add');
    const before = (await status(TEACHER));
    expect(before).toMatchObject({ enabled: true, canManage: false, canOwn: false });
    const waiting = (await call(TEACHER, 'post', '/items', { clientKey: randomUUID(), fileName: 'b.jpg', sizeBytes: 40, folderId: f })).body.data;
    global.fetch = jest.fn(async () => new Response(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(36)]), { status: 206, headers: { 'content-range': 'bytes 0-39/40' } }));
    supabase._mockStorage.createSignedUrl.mockImplementation(async (path) => ({ data: { signedUrl: `https://files.test/${path}` }, error: null }));
    for (const qs of [`?folder=${f}`, '?view=recent', '?view=pinned', '?q=a']) expect(await list(TEACHER, qs)).toEqual([i]);
    // Something else stays shared, so the library is still there for them.
    await share(ADMIN, I(await file(ADMIN, null, 'z.pdf')), TEACHER);
    expect((await status(TEACHER)).stamp).not.toBe(before.stamp);
    await unshare(OWNER, F(f), TEACHER);
    for (const qs of ['?view=recent', '?q=a.jpg', '?view=pinned']) expect(await list(TEACHER, qs)).not.toContain(i);
    expect((await call(TEACHER, 'get', `/items?folder=${f}`)).status).toBe(404);
    expect((await call(TEACHER, 'get', `/items/${i}/link`)).status).toBe(404);
    const refused = await call(TEACHER, 'post', `/items/${waiting.itemId}/finish`);
    expect([refused.status, refused.body.code]).toEqual([403, 'NOT_YOURS']);
    expect((await db().query('SELECT 1 FROM media_library_items WHERE item_id = $1', [waiting.itemId])).rowCount).toBe(0);
  });
  it('an archived colleague’s things stay, with the admins; their access and their name on the list end', async () => {
    const f = await folder(OWNER, 'Events');
    const theirs = await file(OWNER, f);
    await share(OWNER, F(f), [TEACHER, OWNER2], 'edit');
    await db().query('UPDATE users SET is_archived = TRUE WHERE user_id = ANY($1::uuid[])', [[OWNER.userId, TEACHER.userId]]);
    accessStore.invalidateAll();
    for (const who of [OWNER, TEACHER]) expect([401, 403]).toContain((await call(who, 'get', '/folders')).status);
    expect(await list(ADMIN, `?folder=${f}`)).toEqual([theirs]);
    expect((await ok(call(ADMIN, 'post', '/sharing/look', F(f)))).people.map((p) => p.userId)).toEqual([OWNER2.userId]);
    expect((await ok(call(ADMIN, 'get', '/staff'))).map((p) => p.userId).sort()).toEqual([OWNER2.userId, TEACHER2.userId]);
    expect((await call(ADMIN, 'post', '/sharing/add', { ...F(f), userIds: [TEACHER.userId], level: 'view' })).body.code).toBe('BAD_PERSON');
  });
  it('trash and back: the same people have it again', async () => {
    const f = await folder(OWNER, 'Events');
    const i = await file(OWNER, f);
    await share(OWNER, F(f), TEACHER);
    await act(OWNER, 'trash', F(f));
    expect(await status(TEACHER)).toEqual({ enabled: false, on: true });
    await act(OWNER, 'restore', F(f));
    expect(await list(TEACHER, `?folder=${f}`)).toEqual([i]);
  });
});

describe('the Share window', () => {
  it('lists everyone, their level and where it comes from; only the owner or a manager may use it', async () => {
    const hidden = await folder(ADMIN, 'Secret');
    const events = await folder(ADMIN, 'Events', hidden);
    await share(ADMIN, F(hidden), TEACHER2, 'view');
    await share(ADMIN, F(events), OWNER, 'add');
    const mine = await folder(OWNER, 'Trip', events);
    await share(OWNER, F(mine), TEACHER, 'edit');
    const seen = await ok(call(OWNER, 'post', '/sharing/look', F(mine)));
    expect(seen).toMatchObject({ name: 'Trip', owner: { userId: OWNER.userId }, link: 'people' });
    const rows = Object.fromEntries(seen.people.map((p) => [`${p.userId}|${p.level}`, [p.from?.name, p.canChange]]));
    expect(rows[`${TEACHER.userId}|edit`]).toEqual([undefined, true]);
    expect(rows[`${OWNER.userId}|add`]).toEqual(['Events', false]);
    expect(rows[`${TEACHER2.userId}|view`]).toEqual([null, false]); // from a folder above that Owner can't see
    expect(JSON.stringify(seen)).not.toContain('Secret');
    expect((await ok(call(ADMIN, 'post', '/sharing/look', F(mine)))).people.find((p) => p.userId === TEACHER2.userId)).toMatchObject({ from: { name: 'Secret' }, canChange: true });
    expect((await call(TEACHER, 'post', '/sharing/add', { ...F(mine), userIds: [TEACHER2.userId], level: 'view' })).status).toBe(403);
    const after = await ok(call(OWNER, 'post', '/sharing/change', { ...F(mine), userId: TEACHER.userId, level: 'view' }));
    expect(after.window.people.find((p) => p.userId === TEACHER.userId).level).toBe('view');
    expect((await call(OWNER, 'post', '/sharing/add', { ...F(mine), userIds: [OUTSIDER.userId], level: 'view' })).body.code).toBe('BAD_PERSON');
    expect((await call(OWNER, 'post', '/sharing/add', { ...F(mine), userIds: [PARENT.userId], level: 'view' })).body.code).toBe('BAD_PERSON');
    expect((await call(OWNER, 'post', '/sharing/add', { ...F(mine), userIds: [TEACHER.userId], level: 'own' })).status).toBe(400);
  });
  it('all staff, later ones too; several things at once; one notice a person; all of it in the audit log', async () => {
    const [f, i] = [await folder(OWNER, 'Events'), await file(OWNER)];
    const { people } = await share(OWNER, { ...F(f), ...I(i) }, null, 'view', { message: 'From the <fair>' });
    expect(people).toBe(4); // the admin, the other owner and two teachers
    const { rows: jobs } = await db().query("SELECT * FROM email_outbox WHERE kind = 'media_share'");
    expect(jobs.map((j) => j.recipient_user_id).sort()).toEqual([ADMIN, OWNER2, TEACHER, TEACHER2].map((p) => p.userId).sort());
    const job = jobs.find((j) => j.recipient_user_id === TEACHER.userId);
    const built = await mediaShareHandler.build(job);
    expect(built.message.subject).toBe('s2 Test shared 1 folder and 1 file with you');
    expect(built.message.html).toContain('From the &lt;fair&gt;');
    expect(built.push).toMatchObject({ category: 'messages', path: '/media-library?view=shared' });
    const late = person(20);
    await db().query("INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school) VALUES ($1, $2, 'late', 'x', 'Late', 'Test', $3, 'TEACHER', true, true)", [late.userId, late.email, SCHOOL]);
    expect(await list(late, '?view=shared')).toEqual([i]);
    await unshare(OWNER, { ...F(f), ...I(i) }, null);
    expect(await list(late, '?view=shared')).toEqual([]); // their own library stays
    expect(await folders(late)).toEqual([]);
    expect(await mediaShareHandler.build(job)).toEqual({ skip: 'Not shared any more' });
    const { rows: logged } = await db().query("SELECT action, summary, changes FROM audit_log WHERE action LIKE 'media.%' ORDER BY ts");
    expect(logged.map((l) => l.action)).toEqual(['media.share', 'media.unshare']);
    expect(logged[0].summary).toBe('Shared 1 folder and 1 file in the Media Library with all staff (Can view)');
    expect(logged[0].changes.find((c) => c.key === 'ids').after.sort()).toEqual([f, i].sort());
  });
  it('taking something off your own list changes nobody else’s, and sharing it again puts it back', async () => {
    const f = await folder(OWNER, 'Events');
    await share(OWNER, F(f), null);
    await ok(call(TEACHER, 'post', '/shared/hide', F(f)));
    const roots = async (who) => (await folders(who)).filter((x) => x.sharedAt).map((x) => x.folderId);
    expect(await roots(TEACHER)).toEqual([]);
    expect(await roots(TEACHER2)).toEqual([f]);
    expect((await call(TEACHER, 'get', `/items?folder=${f}`)).status).toBe(200); // the access stays
    await share(OWNER, F(f), TEACHER);
    expect(await roots(TEACHER)).toEqual([f]);
    const { ids } = await ok(call(TEACHER, 'post', '/shared/hide', F(f)));
    await ok(call(TEACHER, 'post', '/shared/unhide', { ids }));
    expect(await roots(TEACHER)).toEqual([f]);
  });
  it('newest shared first', async () => {
    const ids = [await file(OWNER, null, 'a.jpg'), await file(OWNER, null, 'b.jpg'), await file(OWNER, null, 'c.jpg')];
    for (const id of [ids[1], ids[0], ids[2]]) await share(OWNER, I(id), TEACHER);
    expect(await list(TEACHER, '?view=shared')).toEqual([ids[2], ids[0], ids[1]]);
    const first = await ok(call(TEACHER, 'get', '/items?view=shared&limit=2'));
    expect((await ok(call(TEACHER, 'get', `/items?view=shared&limit=2&cursor=${first.next}`))).items.map((i) => i.itemId)).toEqual([ids[1]]);
  });
});

describe('links', () => {
  it('only the people added, until any staff member with the link may view; turning it off ends that', async () => {
    const f = await folder(OWNER, 'Events');
    const i = await file(OWNER, f);
    const closed = await call(TEACHER, 'post', '/open', { folder: f });
    const never = await call(TEACHER, 'post', '/open', { folder: randomUUID() });
    expect(closed.body).toEqual(never.body);
    expect(closed.body).toEqual({ status: 'failed', code: 'NO_ACCESS', message: 'You don’t have access to this. Ask a school admin.' });
    await ok(call(OWNER, 'post', '/sharing/link', { ...F(f), open: true }));
    // Not before they open it, and never for another school or a family.
    expect(await status(TEACHER)).toEqual({ enabled: false, on: true });
    expect((await call(OUTSIDER, 'post', '/open', { folder: f })).body).toEqual(never.body);
    for (const who of [PARENT, STUDENT]) expect((await call(who, 'post', '/open', { folder: f })).status).toBe(403);
    expect(await ok(call(TEACHER, 'post', '/open', { folder: f }))).toEqual({ folderId: f, itemId: null, atTop: false });
    expect(await list(TEACHER, `?folder=${f}`)).toEqual([i]);
    expect((await folders(TEACHER))[0]).toMatchObject({ canAdd: false, sharedAt: expect.any(String) });
    // A file inside it opens where it is.
    expect(await ok(call(TEACHER, 'get', `/open?file=${i}`))).toEqual({ folderId: f, itemId: i, atTop: false });
    await share(OWNER, F(f), TEACHER2);
    await ok(call(TEACHER2, 'post', '/open', { folder: f }));
    await ok(call(OWNER, 'post', '/sharing/link', { ...F(f), open: false }));
    expect(await status(TEACHER)).toEqual({ enabled: false, on: true });
    expect(await list(TEACHER2, `?folder=${f}`)).toEqual([i]); // named, so still in
    // In the trash or erased reads the same as no access.
    await act(OWNER, 'trash', F(f));
    expect((await call(TEACHER2, 'post', '/open', { folder: f })).body).toEqual(never.body);
  });
  it('a storage link lasts an hour at most; an original ten minutes', async () => {
    const i = await file(OWNER);
    await share(OWNER, I(i), TEACHER);
    const seen = await ok(call(TEACHER, 'get', '/items?view=shared'));
    expect(seen.items[0].thumbUrl).toContain('for=3600');
    expect((await ok(call(TEACHER, 'get', `/items/${i}/link`))).url).toContain('for=3600');
    expect((await ok(call(TEACHER, 'get', `/items/${i}/link?of=original`))).url).toContain('for=600');
    // One kept from before sharing, when they lasted days, is never handed out again.
    await db().query("UPDATE media_library_items SET thumb_link = 'old', view_link = 'old', thumb_link_until = NOW() + INTERVAL '3 days', view_link_until = NOW() + INTERVAL '3 days'");
    expect((await ok(call(TEACHER, 'get', '/items?view=shared'))).items[0].thumbUrl).toContain('for=3600');
    expect((await ok(call(TEACHER, 'get', `/items/${i}/link`))).url).toContain('for=3600');
  });
});

describe('moving changes who can see', () => {
  it('says how many more or fewer first, moves nothing until told, and then the access follows', async () => {
    const [mine, events] = [await folder(OWNER, 'Mine'), await folder(OWNER, 'Events')];
    const i = await file(OWNER, mine);
    await share(OWNER, F(events), [TEACHER, TEACHER2, ADMIN]);
    const asked = await act(OWNER, 'move', { ...I(i), toFolderId: events });
    expect([asked.status, asked.body.code, asked.body.data]).toEqual([409, 'WHO_CAN_SEE', { more: 2, fewer: 0, files: 1, folders: 0 }]); // the admin sees everything anyway
    expect(await list(OWNER, `?folder=${mine}`)).toEqual([i]);
    const done = await ok(act(OWNER, 'move', { ...I(i), toFolderId: events, confirmed: true }));
    expect(await list(TEACHER, `?folder=${events}`)).toEqual([i]);
    expect((await act(OWNER, 'move', { ...I(i), toFolderId: mine })).body.data).toMatchObject({ more: 0, fewer: 2 });
    await ok(call(OWNER, 'post', `/changes/${done.changeId}/undo`));
    expect(await list(TEACHER, `?folder=${events}`)).toEqual([]);
    // The clients compare these to know when to ask.
    const keys = Object.fromEntries((await folders(OWNER)).map((f) => [f.folderId, f.audience]));
    expect(keys[mine]).toBe('');
    expect(keys[events]).not.toBe('');
    // Nobody new: no question. A new folder in a shared one is as shared as it is.
    const same = await folder(OWNER, 'Also mine');
    expect((await act(OWNER, 'move', { ...I(i), toFolderId: same })).status).toBe(200);
    expect((await act(OWNER, 'move', { ...I(i), newFolder: { name: 'New', parentId: events } })).body.code).toBe('WHO_CAN_SEE');
    expect((await folders(OWNER)).map((f) => f.name)).not.toContain('New');
  });
  it('what someone already has by name is no news to them', async () => {
    const events = await folder(OWNER, 'Events');
    const i = await file(OWNER);
    await share(OWNER, F(events), TEACHER);
    await share(OWNER, I(i), TEACHER);
    expect((await act(OWNER, 'move', { ...I(i), toFolderId: events })).status).toBe(200);
  });
  it('a teacher can’t carry someone else’s file out of the folder it was shared in', async () => {
    const events = await folder(ADMIN, 'Events');
    const sub = await folder(ADMIN, 'Sub', events);
    const i = await file(ADMIN, events);
    await share(ADMIN, F(events), OWNER, 'edit');
    const own = await folder(OWNER, 'Mine');
    expect((await act(OWNER, 'move', { ...I(i), toFolderId: own })).body.code).toBe('STAYS_HERE');
    expect((await act(OWNER, 'move', { ...F(sub), toFolderId: null })).body.code).toBe('STAYS_HERE');
    expect((await act(OWNER, 'move', { ...I(i), toFolderId: sub })).status).toBe(200);
  });
});
