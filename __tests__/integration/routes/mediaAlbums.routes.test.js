// Albums for families against the real schema: who may share, what waits for
// review, and which parent sees what, when. The programs that make the copies
// are stood in for here; workers/media.check.js runs the real ones and proves
// a download holds no location.
jest.mock('../../../services/media/familyCopy', () => ({ familyPhoto: jest.fn(), screenCopies: jest.fn(), bare: jest.fn(), tells: jest.fn() }));

const fs = require('fs');
const path = require('path');
const { randomUUID } = require('crypto');
const supabase = require('../../../config/supabaseClient');
const { authenticatedRequest } = require('../setup/integrationApp');
const { getTestPool } = require('../setup/setupTestDB');
const store = require('../../../services/media/store');
const worker = require('../../../services/media/worker');
const settings = require('../../../services/media/settings');
const pushQueue = require('../../../services/push/pushQueue');
const familyCopy = require('../../../services/media/familyCopy');
const accessStore = require('../../../services/access/accessStore');
const { tellDue, mediaAlbumHandler } = require('../../../services/media/albumNotices');

const SCHOOL = 'PLAYGROUND';
const OTHER = 'ALHAADIACADEMY';
const person = (n, over) => ({ userId: `550e8400-e29b-41d4-a716-4466554403${String(n).padStart(2, '0')}`, username: `f${n}`, email: `f${n}@playground.test`, school: SCHOOL, role: 'TEACHER', ...over });
const ADMIN = person(1, { role: 'ADMIN' });
const TEACHER = person(2); // Can edit the folder, may not share it with families
const MUM = person(3, { role: 'PARENT' }); // of Ann (grade 4, art) and Ben (grade 1)
const DAD = person(4, { role: 'PARENT' }); // of Ann
const NEIGHBOUR = person(5, { role: 'PARENT' }); // of Cal (grade 5)
const FAR = person(6, { role: 'PARENT', school: OTHER });
const STUDENT = person(7, { role: 'STUDENT' });
const OUTSIDER = person(8, { role: 'ADMIN', school: OTHER });
const PEOPLE = [ADMIN, TEACHER, MUM, DAD, NEIGHBOUR, FAR, STUDENT, OUTSIDER];

const db = () => getTestPool();
const one = async (sql, args) => (await db().query(sql, args)).rows[0];
const call = (who, method, url, body, headers = {}) => {
  const r = authenticatedRequest(method, `/api${url}`, who).set(headers);
  return body === undefined ? r : r.send(body);
};
const ok = async (promise) => { const res = await promise; if (res.body.status !== 'success') throw new Error(`${res.status} ${JSON.stringify(res.body)}`); return res.body.data; };
const staff = (method, url, body, who = ADMIN) => call(who, method, `/media-library/albums${url}`, body);
const family = (who, url = '') => call(who, 'get', `/parent-portal/albums${url}`);
const albumsOf = async (who) => (await ok(family(who))).map((a) => a.title);

let ids; let folder; let photos; let video;
const makeFolder = async (name, parentId = null) => (await ok(call(ADMIN, 'post', '/media-library/folders', { name, parentId }))).folderId;
/** `ready`: its copy for families is there already. */
const file = async (folderId, { name = 'IMG_1.heic', kind = 'photo', ready = true, day = 1, caption = null } = {}) => (await one(
  `INSERT INTO media_library_items (school, folder_id, uploaded_by, client_key, status, kind, file_name, content_type, original_path, view_path, thumb_path, view_bytes, thumb_bytes, size_bytes, caption,
      family_path, family_bytes, play_path, play_bytes, duration_ms, sorted_at, placed_at)
   VALUES ($1, $2, $3, gen_random_uuid(), 'ready', $4::text, $5, 'x/y', 'original/' || gen_random_uuid(), 'view/' || gen_random_uuid(), 'thumb/' || gen_random_uuid(), 30, 5, 1000, $6,
      CASE WHEN $7 AND $4::text = 'photo' THEN 'family/' || gen_random_uuid() || '.jpg' END, 90, CASE WHEN $7 AND $4::text = 'video' THEN 'play/' || gen_random_uuid() || '.mp4' END, 70, CASE WHEN $4::text = 'video' THEN 60000 END,
      '2026-01-01'::timestamp + make_interval(days => $8), clock_timestamp()) RETURNING item_id`,
  [SCHOOL, folderId, ADMIN.userId, kind, name, caption, ready, day])).item_id;
const share = async (over = {}, at = folder) => {
  const { asOf } = await ok(staff('get', `/${at}`));
  return ok(staff('post', `/${at}`, { title: 'Winter Concert', scope: 'class', classIds: [ids.art], asOf, ...over }));
};
const theAlbum = async (who = MUM) => (await ok(family(who)))[0]?.albumId;
const seen = async (who = MUM, albumId = null) => (await ok(family(who, `/${albumId ?? await theAlbum(who)}`))).items.map((i) => i.itemId);
const act = (action, body, who = ADMIN) => call(who, 'post', '/media-library/actions', { action, ...body });

beforeEach(async () => {
  supabase._reset();
  store.forgetReady();
  const bucket = supabase._mockStorage;
  let n = 0;
  bucket.createSignedUrls.mockImplementation(async (paths, seconds) => ({ data: paths.map((p) => ({ path: p, signedUrl: `https://files.test/${p}?for=${seconds}&n=${(n += 1)}`, error: null })), error: null }));
  await db().query("INSERT INTO schools (school_code, name, timezone) VALUES ($1, 'Playground', 'EST'), ($2, 'Other', 'EST') ON CONFLICT (school_code) DO NOTHING", [SCHOOL, OTHER]);
  for (const p of PEOPLE) {
    await db().query(
      `INSERT INTO users (user_id, email, username, password, first_name, last_name, school, role, is_verified, is_verified_school)
       VALUES ($1, $2, $3, 'x', $4, 'Test', $5, $6, true, true) ON CONFLICT DO NOTHING`, [p.userId, p.email, p.username, p.username, p.school, p.role]);
  }
  accessStore.invalidateAll();
  for (const s of [SCHOOL, OTHER]) await db().query('INSERT INTO media_library_settings (school, enabled, families_enabled) VALUES ($1, TRUE, TRUE)', [s]);
  const year = async (school) => (await one('SELECT school_year_id AS id FROM school_years WHERE school = $1 AND is_active', [school])).id;
  ids = { year: await year(SCHOOL) };
  const child = async (name, grade, parents, school = SCHOOL) => {
    const { student_id: id } = await one('INSERT INTO students (name, grade, school, school_year_id) VALUES ($1, $2, $3, $4) RETURNING student_id', [name, grade, school, await year(school)]);
    for (const p of parents) await db().query('INSERT INTO parent_students (student_id, parent_id, parent_email, school) VALUES ($1, $2, $3, $4)', [id, p.userId, p.email, school]);
    return id;
  };
  ids.ann = await child('Ann', '4', [MUM, DAD]);
  ids.ben = await child('Ben', '1', [MUM]);
  ids.cal = await child('Cal', '5', [NEIGHBOUR]);
  ids.dee = await child('Dee', '5', []); // nobody has an account
  ids.far = await child('Eli', '4', [FAR], OTHER);
  const room = async (grade, subject, school = SCHOOL) => (await one(
    'INSERT INTO classes (school, grade, subject, teacher_name, teacher_id, school_year_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING class_id',
    [school, grade, subject, 'T', (school === SCHOOL ? TEACHER : OUTSIDER).userId, await year(school)])).class_id;
  ids.art = await room('4', 'Art');
  ids.gym = await room('5', 'Gym');
  ids.farArt = await room('4', 'Art', OTHER);
  await db().query('INSERT INTO class_students (class_id, student_id) VALUES ($1, $2), ($3, $4)', [ids.art, ids.ann, ids.gym, ids.cal]);
  folder = await makeFolder('Secret staff name');
  photos = [await file(folder, { day: 1, caption: 'The choir' }), await file(folder, { day: 2 }), await file(folder, { day: 3 })];
  video = await file(folder, { kind: 'video', name: 'MOV_1.mov', day: 4 });
});
afterEach(() => jest.restoreAllMocks());

describe('who may share with families', () => {
  const ways = () => [
    ['get', '/audience'], ['post', '/families', { scope: 'school' }], ['get', `/${folder}`], ['get', `/${folder}/items`], ['post', `/${folder}`, { title: 'x', scope: 'school', asOf: '2027-01-01 00:00:00+00' }],
    ['patch', `/${folder}`, { title: 'y' }], ['post', `/${folder}/review`, { state: 'shown', itemIds: photos }], ['post', `/${folder}/tell`], ['delete', `/${folder}`],
  ];
  const answers = async (who) => { const out = []; for (const [m, u, b] of ways()) out.push((await staff(m, u, b, who)).status); return out; };

  it('nobody but those who manage the library, even with Can edit on the folder', async () => {
    await ok(call(ADMIN, 'post', '/media-library/sharing/add', { folderIds: [folder], userIds: [TEACHER.userId], level: 'edit' }));
    for (const who of [TEACHER, MUM, STUDENT]) expect(await answers(who)).toEqual(ways().map(() => 403));
    expect((await ok(call(TEACHER, 'get', '/media-library/status'))).families).toBe(false);
    expect((await ok(call(ADMIN, 'get', '/media-library/status'))).families).toBe(true);
  });
  it('another school finds nothing', async () => expect((await answers(OUTSIDER)).slice(2)).toEqual(Array(7).fill(404)));
  it('nobody while the school’s own switch is off, and parents see nothing then', async () => {
    await share();
    const albumId = await theAlbum();
    await settings.change(SCHOOL, { familiesEnabled: false });
    expect(await answers(ADMIN)).toEqual(ways().map(() => 404));
    expect(await albumsOf(MUM)).toEqual([]);
    expect((await family(MUM, `/${albumId}`)).status).toBe(404);
    expect((await family(MUM, `/${albumId}/items/${photos[0]}/link`)).status).toBe(404);
    expect((await ok(call(ADMIN, 'get', '/media-library/status'))).families).toBe(false);
    await settings.change(SCHOOL, { familiesEnabled: true, enabled: false });
    expect(await albumsOf(MUM)).toEqual([]);
  });
});

describe('who sees an album', () => {
  it.each([
    ['a class', () => ({ scope: 'class', classIds: [ids.art] }), [1, 1, 0]], ['two classes', () => ({ scope: 'class', classIds: [ids.art, ids.gym] }), [1, 1, 1]],
    ['a grade', () => ({ scope: 'grade', grades: ['1'] }), [1, 0, 0]], ['grades', () => ({ scope: 'grade', grades: ['4', '5'] }), [1, 1, 1]], ['the whole school', () => ({ scope: 'school' }), [1, 1, 1]],
  ])('%s', async (_, audience, want) => {
    await share(audience());
    const got = [];
    for (const who of [MUM, DAD, NEIGHBOUR]) got.push((await albumsOf(who)).length);
    expect(got).toEqual(want);
    expect(await albumsOf(FAR)).toEqual([]);
  });
  it('says which of their children it is for', async () => {
    await share({ scope: 'grade', grades: ['1'] });
    expect((await ok(family(MUM)))[0].studentIds).toEqual([ids.ben]);
  });
  it('refuses classes of another school, and an audience of nobody', async () => {
    const { asOf } = await ok(staff('get', `/${folder}`));
    for (const audience of [{ scope: 'class', classIds: [ids.farArt] }, { scope: 'class', classIds: [] }, { scope: 'grade', grades: [] }, { scope: 'grade', grades: ['x'] }, { scope: 'custom' }, {}]) {
      expect((await staff('post', `/${folder}`, { title: 'x', asOf, ...audience })).status).toBe(400);
    }
  });
  it('by a guessed id: nothing, for a parent outside it, another school, a student and staff', async () => {
    await share();
    const albumId = await theAlbum();
    for (const url of [`/${albumId}`, `/${albumId}/items/${photos[0]}/link`, `/${albumId}/items/${photos[0]}/link?of=download`, `/${randomUUID()}`, '/not-an-id']) {
      expect((await family(NEIGHBOUR, url)).status).toBe(404);
      expect((await family(FAR, url)).status).toBe(404);
      for (const who of [STUDENT, TEACHER, ADMIN]) expect((await family(who, url)).status).toBe(403);
    }
    // Something of the library that isn't in it.
    const elsewhere = await file(null);
    expect((await family(MUM, `/${albumId}/items/${elsewhere}/link`)).status).toBe(404);
    // The library itself is staff's.
    expect((await call(MUM, 'get', `/media-library/items/${photos[0]}/link`)).status).toBe(403);
  });
  it('follows a child who leaves the class and one who joins it', async () => {
    await share();
    const albumId = await theAlbum(DAD);
    await db().query('UPDATE class_students SET student_id = $2 WHERE class_id = $1', [ids.art, ids.cal]);
    expect((await family(DAD, `/${albumId}`)).status).toBe(404);
    expect(await albumsOf(DAD)).toEqual([]);
    expect(await albumsOf(NEIGHBOUR)).toEqual(['Winter Concert']);
  });
  it('ends for a guardian who is taken off the child, a child who leaves the school, and one who was deleted', async () => {
    await share();
    await db().query('DELETE FROM parent_students WHERE parent_id = $1', [DAD.userId]);
    expect(await albumsOf(DAD)).toEqual([]);
    expect(await albumsOf(MUM)).toHaveLength(1);
    await db().query('UPDATE students SET is_archived = TRUE WHERE student_id = $1', [ids.ann]);
    expect(await albumsOf(MUM)).toEqual([]);
    await db().query('UPDATE students SET is_archived = FALSE, deleted_at = NOW() WHERE student_id = $1', [ids.ann]).catch(() => db().query('UPDATE students_all SET is_archived = FALSE, deleted_at = NOW() WHERE student_id = $1', [ids.ann]));
    expect(await albumsOf(MUM)).toEqual([]);
  });
  it('next year’s grade 4 doesn’t get this year’s album; its own families keep it while they are at the school', async () => {
    await share({ scope: 'grade', grades: ['4'] });
    const albumId = await theAlbum();
    await db().query('UPDATE school_years SET is_active = FALSE WHERE school_year_id = $1', [ids.year]);
    const { school_year_id: next } = await one(
      `INSERT INTO school_years (school, school_id, label, start_date, end_date, is_active) SELECT school, school_id, '2099-2100', '2099-09-01', '2100-06-30', TRUE FROM school_years WHERE school_year_id = $1 RETURNING school_year_id`, [ids.year]);
    const grown = async (grade, parent) => {
      const s = await one('INSERT INTO students (name, grade, school, school_year_id) VALUES ($1, $2, $3, $4) RETURNING student_id', ['N', grade, SCHOOL, next]);
      await db().query('INSERT INTO parent_students (student_id, parent_id, school) VALUES ($1, $2, $3)', [s.student_id, parent.userId, SCHOOL]);
    };
    await grown('4', NEIGHBOUR);
    await grown('5', MUM);
    expect((await family(NEIGHBOUR, `/${albumId}`)).status).toBe(404);
    expect((await family(MUM, `/${albumId}`)).status).toBe(200);
    expect((await family(DAD, `/${albumId}`)).status).toBe(404); // no child here any more
    expect(await albumsOf(MUM)).toEqual([]); // under last year, where the rest of that year is
    expect(await ok(call(MUM, 'get', '/parent-portal/albums', undefined, { 'X-School-Year': ids.year }))).toHaveLength(1);
  });
  it('an admin viewing as the parent sees the same, and changes nothing', async () => {
    await share();
    const preview = { ...MUM, impersonator: { userId: ADMIN.userId, email: ADMIN.email } };
    expect(await albumsOf(preview)).toEqual(['Winter Concert']);
    expect(await seen(preview)).toHaveLength(4);
  });
});

describe('what a parent gets', () => {
  it('the album in order, with captions, and nothing about files, folders or staff', async () => {
    await share({ message: 'What a night' });
    const [album] = await ok(family(MUM));
    expect(album).toMatchObject({ title: 'Winter Concert', photos: 3, videos: 1, coverUrl: expect.stringContaining('/thumb/') });
    const open = await ok(family(MUM, `/${album.albumId}`));
    expect(open.items.map((i) => i.itemId)).toEqual([...photos, video]);
    expect(open).toMatchObject({ message: 'What a night', photos: 3, videos: 1, next: null });
    expect(open.items[0]).toEqual({ itemId: photos[0], kind: 'photo', caption: 'The choir', width: null, height: null, durationMs: null, thumbUrl: expect.stringContaining('/thumb/') });
    const everything = [album, open];
    for (const id of [photos[0], video]) for (const of of ['view', 'download']) everything.push(await ok(family(MUM, `/${album.albumId}/items/${id}/link?of=${of}`)));
    expect(JSON.stringify(everything)).not.toMatch(/original|IMG_|MOV_|Secret|playground\.test|uploaded/i);
  });
  it('opens the screen copy, plays the playing copy, and downloads the copy without details under the album’s name', async () => {
    await share({ title: 'Trip: 1/2' });
    const albumId = await theAlbum();
    const link = (id, of) => ok(family(MUM, `/${albumId}/items/${id}/link?of=${of}`));
    expect((await link(photos[1], 'view')).url).toMatch(/files\.test\/view\//);
    expect(await link(photos[1], 'download')).toMatchObject({ url: expect.stringMatching(/files\.test\/family\/.*for=600/), name: 'Trip 1 2 2.jpg', sizeBytes: 90 });
    expect(await link(video, 'view')).toMatchObject({ url: expect.stringMatching(/files\.test\/play\//), poster: expect.stringContaining('/view/') });
    expect(await link(video, 'download')).toMatchObject({ url: expect.stringMatching(/files\.test\/play\//), name: 'Trip 1 2 4.mp4', sizeBytes: 70 });
    // Counted, and families' part of it known.
    const { bytes, family_bytes: byFamily } = await one('SELECT bytes, family_bytes FROM media_library_downloads WHERE school = $1', [SCHOOL]);
    expect(Number(byFamily)).toBeGreaterThanOrEqual(90 + 70 + 30 + 70);
    expect(Number(bytes)).toBeGreaterThanOrEqual(Number(byFamily));
  });
  it('a chosen cover, and the first photo when that one is hidden', async () => {
    const thumb = async (id) => (await one('SELECT thumb_path FROM media_library_items WHERE item_id = $1', [id])).thumb_path;
    await share({ coverItemId: photos[2] });
    expect((await ok(family(MUM)))[0].coverUrl).toContain(await thumb(photos[2]));
    await ok(staff('post', `/${folder}/review`, { state: 'hidden', itemIds: [photos[2]] }));
    expect((await ok(family(MUM)))[0].coverUrl).toContain(await thumb(photos[0]));
  });
  it('page by page', async () => {
    for (let i = 0; i < 130; i += 1) photos.push(await file(folder, { day: 5 }));
    await share();
    const albumId = await theAlbum();
    const first = await ok(family(MUM, `/${albumId}`));
    const rest = await ok(family(MUM, `/${albumId}?cursor=${encodeURIComponent(first.next)}`));
    expect([first.items.length, rest.items.length, rest.next, first.photos]).toEqual([100, 34, null, 133]);
    expect(new Set([...first.items, ...rest.items].map((i) => i.itemId)).size).toBe(134);
  });
  it('not one whose copy isn’t ready, nor documents; an album with nothing ready isn’t there', async () => {
    const f = await makeFolder('B');
    const late = await file(f, { ready: false });
    await file(f, { kind: 'pdf' });
    const album = await share({}, f);
    expect(album).toMatchObject({ counts: { shown: 1, waiting: 0 }, others: 1, preparing: 1 });
    expect(await albumsOf(MUM)).toEqual([]);
    const { album_id: albumId } = await one('SELECT album_id FROM media_library_albums WHERE folder_id = $1', [f]);
    expect((await family(MUM, `/${albumId}/items/${late}/link?of=download`)).status).toBe(404);
  });
});

describe('sharing it', () => {
  it('counts families once, and those where nobody has an account', async () => {
    expect(await ok(staff('post', '/families', { scope: 'school' }))).toEqual({ students: 4, families: 3, cannot: 1 });
    expect(await ok(staff('post', '/families', { scope: 'class', classIds: [ids.art] }))).toEqual({ students: 1, families: 1, cannot: 0 });
  });
  it('offers the grades and classes there are', async () => {
    const { grades, classes } = await ok(staff('get', '/audience'));
    expect(grades).toEqual([{ grade: '1', students: 1 }, { grade: '4', students: 1 }, { grade: '5', students: 2 }]);
    expect(classes).toEqual([{ classId: ids.art, label: 'Grade 4 Art', students: 1 }, { classId: ids.gym, label: 'Grade 5 Gym', students: 1 }]);
  });
  it('leaves out what was unticked, and holds back what came after the preview', async () => {
    const { asOf } = await ok(staff('get', `/${folder}`));
    const late = await file(folder, { day: 9 });
    const album = await ok(staff('post', `/${folder}`, { title: 'A', scope: 'school', hideIds: [photos[0]], asOf }));
    expect(album.counts).toEqual({ shown: 3, hidden: 1, waiting: 1 });
    expect(await seen()).toEqual([photos[1], photos[2], video]);
    expect((await ok(staff('get', `/${folder}/items?state=waiting`))).items.map((i) => i.itemId)).toEqual([late]);
  });
  it('says how many the folders inside hold, and takes them only when told to', async () => {
    const inner = await makeFolder('Inner', folder);
    const deep = await file(inner, { day: 8 });
    expect(await ok(staff('get', `/${folder}`))).toMatchObject({ here: 4, inside: 1, withSubfolders: false });
    await share();
    expect(await seen()).toHaveLength(4);
    // Taken in later, they wait like anything new.
    expect((await ok(staff('patch', `/${folder}`, { withSubfolders: true }))).counts).toEqual({ shown: 4, waiting: 1, hidden: 0 });
    expect(await seen()).toHaveLength(4);
    await ok(staff('delete', `/${folder}`));
    await share({ withSubfolders: true });
    expect(await seen()).toContain(deep);
  });
  it('refuses an empty folder, no title, and sharing twice', async () => {
    const empty = await makeFolder('Empty');
    const { asOf } = await ok(staff('get', `/${empty}`));
    expect((await staff('post', `/${empty}`, { title: 'x', scope: 'school', asOf })).body.code).toBe('EMPTY');
    expect((await one('SELECT count(*)::int AS n FROM media_library_albums')).n).toBe(0);
    expect((await staff('post', `/${folder}`, { title: '  ', scope: 'school', asOf })).status).toBe(400);
    await share();
    expect((await staff('post', `/${folder}`, { title: 'x', scope: 'school', asOf })).body.code).toBe('ALREADY_SHARED');
  });
  it('a new title, message and audience count at once', async () => {
    await share();
    await ok(staff('patch', `/${folder}`, { title: 'Spring', message: '', scope: 'grade', grades: ['5'] }));
    expect(await albumsOf(MUM)).toEqual([]);
    expect(await albumsOf(NEIGHBOUR)).toEqual(['Spring']);
  });
  it('stops at once, and sharing again starts afresh', async () => {
    await share();
    const albumId = await theAlbum();
    await ok(staff('post', `/${folder}/review`, { state: 'hidden', itemIds: [photos[0]] }));
    await ok(staff('delete', `/${folder}`));
    for (const url of [`/${albumId}`, `/${albumId}/items/${photos[1]}/link`, `/${albumId}/items/${photos[1]}/link?of=download`]) expect((await family(MUM, url)).status).toBe(404);
    expect(await albumsOf(MUM)).toEqual([]);
    expect((await staff('delete', `/${folder}`)).body.code).toBe('NOT_SHARED');
    expect((await ok(staff('get', `/${folder}/items`))).items[0]).toMatchObject({ itemId: photos[0], state: 'hidden' });
    // Hidden last time stays hidden, whether or not the person scrolled to it.
    await share({ hideIds: [photos[1]] });
    expect(await seen()).toEqual([photos[2], video]);
    await ok(staff('delete', `/${folder}`));
    await share({ showIds: [photos[0]] });
    expect(await seen()).toEqual([photos[0], photos[2], video]);
  });
});

describe('what comes later', () => {
  let late;
  beforeEach(async () => { await share(); late = await file(folder, { day: 9 }); });
  const badge = async (id = folder) => (await ok(call(ADMIN, 'get', '/media-library/folders'))).find((f) => f.folderId === id).families;

  it('waits, with a count on the folder, until approved', async () => {
    const albumId = await theAlbum();
    expect(await badge()).toEqual({ title: 'Winter Concert', who: 'Grade 4 Art', own: true, waiting: 1 });
    expect(await seen()).not.toContain(late);
    expect((await family(MUM, `/${albumId}/items/${late}/link`)).status).toBe(404);
    const { asOf } = await ok(staff('get', `/${folder}`));
    const later = await file(folder, { day: 10 });
    // Approve all: all they saw, not what came since.
    expect(await ok(staff('post', `/${folder}/review`, { state: 'shown', all: true, asOf }))).toMatchObject({ files: 1, counts: { waiting: 1, shown: 5 } });
    expect(await seen()).toContain(late);
    expect(await seen()).not.toContain(later);
  });
  it('is hidden one by one, and what is hidden can come back; nothing is deleted', async () => {
    await ok(staff('post', `/${folder}/review`, { state: 'hidden', itemIds: [late, photos[0]] }));
    expect(await seen()).toEqual([photos[1], photos[2], video]);
    expect((await family(MUM, `/${await theAlbum()}/items/${photos[0]}/link?of=download`)).status).toBe(404);
    const listed = (await ok(call(ADMIN, 'get', `/media-library/items?folder=${folder}`))).items;
    expect(new Map(listed.map((i) => [i.itemId, i.families]))).toEqual(new Map([[late, 'hidden'], [photos[0], 'hidden'], [photos[1], 'shown'], [photos[2], 'shown'], [video, 'shown']]));
    await ok(staff('post', `/${folder}/review`, { state: 'shown', itemIds: [photos[0]] }));
    expect(await seen()).toContain(photos[0]);
  });
  it('includes what is moved in, even what was approved here once', async () => {
    await ok(staff('post', `/${folder}/review`, { state: 'shown', itemIds: [late] }));
    const away = await makeFolder('Away');
    await ok(act('move', { itemIds: [late], toFolderId: away, confirmed: true }));
    expect(await seen()).not.toContain(late);
    expect((await act('move', { itemIds: [late], toFolderId: folder })).status).toBe(200); // nobody loses anything
    expect(await seen()).not.toContain(late);
    expect((await ok(staff('get', `/${folder}`))).counts.waiting).toBe(1);
  });
  it('an upload finished by a teacher waits too', async () => {
    await ok(call(ADMIN, 'post', '/media-library/sharing/add', { folderIds: [folder], userIds: [TEACHER.userId], level: 'add' }));
    expect((await ok(call(TEACHER, 'get', '/media-library/folders')))[0].families).toMatchObject({ who: 'Grade 4 Art' });
    expect((await ok(staff('get', `/${folder}`))).counts.waiting).toBe(1);
  });
});

describe('moving and deleting what families see', () => {
  it('asks first, then does it', async () => {
    await share();
    const away = await makeFolder('Away');
    const asked = await act('move', { itemIds: [photos[0], photos[1]], toFolderId: away });
    expect([asked.status, asked.body.code, asked.body.data.families]).toEqual([409, 'WHO_CAN_SEE', { files: 2, albums: 1 }]);
    const deleting = await act('trash', { folderIds: [folder] });
    expect([deleting.status, deleting.body.code, deleting.body.data]).toEqual([409, 'WHO_CAN_SEE', { more: 0, fewer: 0, families: { files: 4, albums: 1 }, files: 4, folders: 1 }]);
    expect(await seen()).toHaveLength(4);
    const { changeId } = await ok(act('trash', { folderIds: [folder], confirmed: true }));
    expect(await albumsOf(MUM)).toEqual([]);
    await ok(call(ADMIN, 'post', `/media-library/changes/${changeId}/undo`));
    expect(await seen()).toHaveLength(4);
  });
  it('a folder put back from the trash later isn’t shared again by itself', async () => {
    await share();
    await ok(act('trash', { folderIds: [folder], confirmed: true }));
    await ok(act('restore', { folderIds: [folder] }));
    expect(await albumsOf(MUM)).toEqual([]);
    expect((await ok(staff('get', `/${folder}`))).album).toMatchObject({ shared: false, title: 'Winter Concert' });
  });
  it('moving about inside the album keeps what was decided', async () => {
    const inner = await makeFolder('Inner', folder);
    await share({ withSubfolders: true });
    await ok(staff('post', `/${folder}/review`, { state: 'hidden', itemIds: [photos[1]] }));
    await ok(act('move', { itemIds: [photos[0], photos[1]], toFolderId: inner }));
    expect(await seen()).toEqual([photos[0], photos[2], video]);
    expect((await ok(staff('get', `/${folder}`))).counts).toEqual({ shown: 3, hidden: 1, waiting: 0 });
  });
  it('the whole folder can move; a folder moved into the album waits', async () => {
    await share({ withSubfolders: true });
    const above = await makeFolder('Above');
    await ok(act('move', { folderIds: [folder], toFolderId: above }));
    expect(await seen()).toHaveLength(4);
    const other = await makeFolder('Other');
    await file(other);
    await ok(act('move', { folderIds: [other], toFolderId: folder }));
    expect((await ok(staff('get', `/${folder}`))).counts.waiting).toBe(1);
    expect(await seen()).toHaveLength(4);
  });
});

describe('telling families', () => {
  const emails = async () => (await db().query("SELECT * FROM email_outbox WHERE kind = 'media_album' ORDER BY created_at, recipient_email")).rows;
  let pushed;
  beforeEach(() => { pushed = jest.spyOn(pushQueue, 'enqueue').mockResolvedValue(1); });

  it('one email and one notification a parent, however many children and photos', async () => {
    await share({ scope: 'school' });
    expect(await tellDue()).toBe(1);
    expect(await tellDue()).toBe(0);
    expect((await emails()).map((e) => e.recipient_email)).toEqual([MUM.email, DAD.email, NEIGHBOUR.email]);
    expect(pushed).toHaveBeenCalledTimes(1);
    expect(pushed.mock.calls[0][0].map((p) => p.recipientId).sort()).toEqual([MUM.userId, DAD.userId, NEIGHBOUR.userId].sort());
    expect(pushed.mock.calls[0][0][0]).toMatchObject({ category: 'announcements', title: 'New photo album', body: '“Winter Concert”: 3 photos and 1 video', path: expect.stringMatching(/^\/parent\/photos\?album=/) });
  });
  it('waits for the copies, but not for ever', async () => {
    const slow = await file(folder, { ready: false, day: 7 });
    await share();
    expect(await tellDue()).toBe(0);
    await db().query("UPDATE media_library_albums SET tell_asked_at = NOW() - INTERVAL '2 hours'");
    expect(await tellDue()).toBe(1);
    expect((await emails())[0].payload).toEqual({ kind: 'new', photos: 3, videos: 1 });
    expect(slow).toBeTruthy();
  });
  it('one whose copy can’t be made doesn’t hold it up', async () => {
    const broken = await file(folder, { ready: false, day: 7 });
    await share();
    await db().query("UPDATE media_library_jobs SET state = 'failed' WHERE item_id = $1", [broken]);
    expect(await tellDue()).toBe(1);
  });
  it('not at all when unticked, nor once stopped', async () => {
    await share({ tell: false });
    expect(await tellDue()).toBe(0);
    await ok(staff('delete', `/${folder}`));
    await share();
    await ok(staff('delete', `/${folder}`));
    expect(await tellDue()).toBe(0);
    expect(await emails()).toEqual([]);
  });
  it('about more photos only when asked, when there are some, and once a day', async () => {
    await share();
    await tellDue();
    const late = await file(folder, { day: 9 });
    await ok(staff('post', `/${folder}/review`, { state: 'shown', itemIds: [late] }));
    expect(await tellDue()).toBe(0);
    expect((await staff('post', `/${folder}/tell`)).body.code).toBe('TOLD_TODAY');
    await db().query("UPDATE media_library_albums SET told_at = told_at - INTERVAL '1 day'");
    await db().query("UPDATE media_library_album_items SET decided_at = decided_at - INTERVAL '1 day' WHERE item_id <> $1", [late]);
    await ok(staff('post', `/${folder}/tell`));
    expect(await tellDue()).toBe(1);
    expect((await emails()).filter((e) => e.payload.kind === 'more').map((e) => e.payload)).toEqual([{ kind: 'more', photos: 1, videos: 0 }, { kind: 'more', photos: 1, videos: 0 }]);
    await db().query("UPDATE media_library_albums SET told_at = told_at + INTERVAL '1 second' - INTERVAL '1 day'");
    await db().query("UPDATE media_library_album_items SET decided_at = decided_at - INTERVAL '3 days'");
    expect((await staff('post', `/${folder}/tell`)).body.code).toBe('NOTHING_NEW');
  });
  it('the email: the school’s own, a link that signs in, and no photo', async () => {
    await share({ message: 'What a <night>' });
    await tellDue();
    const [job] = await emails();
    const { message, push } = await mediaAlbumHandler.build(job);
    expect(message).toMatchObject({ to: [MUM.email], subject: 'New photo album: Winter Concert' });
    expect(message.html).toContain('What a &lt;night&gt;');
    expect(message.html).toMatch(/\/email-login\?next=%2Fparent%2Fphotos%3Falbum%3D[0-9a-f-]+#/);
    expect(message.html).not.toMatch(/files\.test|Secret|IMG_/);
    expect(push).toBeUndefined();
  });
  it('isn’t sent to someone who turned it off, or can’t see it by then', async () => {
    await share();
    await tellDue();
    const [first, second] = await emails();
    expect(await ok(call(MUM, 'put', '/parent-portal/notification-prefs', { photoAlbums: false }))).toMatchObject({ photoAlbums: false, weeklySummary: true });
    expect(await mediaAlbumHandler.build(first)).toEqual({ skip: 'Photo album emails are off' });
    await db().query('DELETE FROM parent_students WHERE parent_id = $1', [DAD.userId]);
    expect(await mediaAlbumHandler.build(second)).toEqual({ skip: 'Not shared with them any more' });
  });
});

describe('the copies for families', () => {
  const stored = new Map();
  const realFetch = global.fetch;
  const write = (dir, name, bytes) => { const f = path.join(dir, name); fs.writeFileSync(f, Buffer.alloc(bytes, 1)); return f; };
  beforeEach(() => {
    stored.clear();
    const bucket = supabase._mockStorage;
    bucket.createSignedUploadUrl.mockImplementation(async (p) => ({ data: { path: p, token: 't', signedUrl: `https://put.test/${p}` }, error: null }));
    bucket.createSignedUrl.mockImplementation(async (p) => ({ data: { signedUrl: `https://files.test/${p}` }, error: null }));
    global.fetch = jest.fn(async (url, options = {}) => {
      if (options.method === 'PUT') { stored.set(String(url).replace('https://put.test/', ''), await new Response(options.body).arrayBuffer()); return new Response('{}'); }
      return new Response(Buffer.from('bytes'));
    });
    jest.spyOn(pushQueue, 'enqueue').mockResolvedValue(0);
    familyCopy.familyPhoto.mockReset().mockImplementation(async (from, dir) => ({ file: write(dir, 'family.jpg', 200), ext: 'jpg', type: 'image/jpeg' }));
    familyCopy.screenCopies.mockReset().mockImplementation(async (from, dir) => ({ view: write(dir, 'v.jpg', 40), thumb: write(dir, 't.jpg', 7) }));
    familyCopy.tells.mockReset().mockResolvedValue([]);
    familyCopy.bare.mockReset().mockImplementation(async (from, to) => fs.writeFileSync(to, Buffer.alloc(33, 1)));
  });
  afterEach(() => { global.fetch = realFetch; });
  const rowOf = (id) => one('SELECT * FROM media_library_items WHERE item_id = $1', [id]);
  const space = async () => Number((await one('SELECT used_bytes FROM media_library_settings WHERE school = $1', [SCHOOL])).used_bytes);

  it('are made when it is shared or approved, not before, and counted', async () => {
    const f = await makeFolder('B');
    const [a, b] = [await file(f, { ready: false }), await file(f, { ready: false })];
    expect(await worker.once()).toBe(false);
    await share({ hideIds: [b] }, f);
    const before = await space();
    expect(await worker.once()).toBe(true);
    expect(await worker.once()).toBe(false);
    const row = await rowOf(a);
    expect(row.family_path).toMatch(new RegExp(`^${a}/[0-9a-f-]+\\.jpg$`));
    expect(stored.has(row.family_path)).toBe(true);
    expect(await space()).toBe(before + 200 - 90);
    expect((await rowOf(b)).family_path).toBeNull();
    await ok(staff('post', `/${f}/review`, { state: 'shown', itemIds: [b] }));
    expect(await worker.once()).toBe(true);
    expect(await seen()).toEqual([a, b].sort());
    // Erased with the file.
    await db().query('DELETE FROM media_library_items WHERE item_id = $1', [a]);
    expect(await one('SELECT 1 AS yes FROM media_library_deletions WHERE storage_path = $1', [row.family_path])).toEqual({ yes: 1 });
  });
  it('a screen copy that says too much is replaced, and its old link with it', async () => {
    const f = await makeFolder('B');
    const a = await file(f, { ready: false });
    const old = await rowOf(a);
    await db().query("UPDATE media_library_items SET view_link = 'https://old', view_link_until = NOW() + INTERVAL '50 minutes' WHERE item_id = $1", [a]);
    familyCopy.tells.mockResolvedValueOnce(['EXIF:GPSLatitude']);
    await share({}, f);
    await worker.once();
    const row = await rowOf(a);
    expect(row.view_path).not.toBe(old.view_path);
    expect([row.view_link, row.thumb_path]).toEqual([null, old.thumb_path]);
    expect(await one('SELECT 1 AS yes FROM media_library_deletions WHERE storage_path = $1', [old.view_path])).toEqual({ yes: 1 });
  });
  it('a photo whose device made no preview gets one', async () => {
    const f = await makeFolder('B');
    const a = await file(f, { ready: false });
    await db().query('UPDATE media_library_items SET view_path = NULL, thumb_path = NULL, view_bytes = 0, thumb_bytes = 0 WHERE item_id = $1', [a]);
    await share({}, f);
    await worker.once();
    expect((await ok(family(MUM)))[0].coverUrl).toContain((await rowOf(a)).thumb_path);
  });
});

it('writes down who shared, reviewed and stopped', async () => {
  await share();
  await ok(staff('post', `/${folder}/review`, { state: 'hidden', itemIds: [photos[0]] }));
  await ok(staff('delete', `/${folder}`));
  const { rows } = await db().query("SELECT action FROM audit_log WHERE action LIKE 'media.album%' ORDER BY ts");
  expect(rows.map((r) => r.action)).toEqual(['media.album_share', 'media.album_hide', 'media.album_stop']);
});
