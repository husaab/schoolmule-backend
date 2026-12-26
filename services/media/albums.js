// services/media/albums.js
//
// Sharing a folder with families: the staff side, for `media.manage` only (the
// routes check it). An album belongs to one folder. What was in the folder when
// it was shared is what the person saw in the preview; everything that arrives
// after that waits until someone approves it. What an album holds and who sees
// it is albumRules.js's to say.

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { GUARDIAN_EMAILS } = require('../../queries/announcement.queries');
const { inCurrentTerm, selectCurrentTerm } = require('../../queries/termScope');
const { GRADE_RANK } = require('../../utils/gradeRank');
const items = require('./items');
const jobs = require('./jobs');
const { readMoment } = require('./places');
const { IN_AUDIENCE, THINGS, READY, COMING, CLASS_LABEL, CLASS_NAMES, whoLabel } = require('./albumRules');
const { MediaError, isUuid, notFound, readIds, schoolZone, lockTree } = require('./common');

const TITLE_MAX = 120;
const MESSAGE_MAX = 1000;
const PAGE = 100;
const IDS_MAX = 10_000;
const STATES = ['waiting', 'shown', 'hidden'];
const GRADE = /^(JK|SK|[1-9]|1[0-2])$/;

const bad = (message) => new MediaError(400, 'BAD_INPUT', message);
const activeYear = async (client, school) => (await client.query(
  'SELECT school_year_id FROM school_years WHERE school = $1 AND is_active', [school])).rows[0]?.school_year_id ?? null;

const liveFolder = async (client, who, folderId) => {
  if (!isUuid(folderId)) throw notFound('folder');
  const { rows: [row] } = await client.query('SELECT folder_id, name FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [folderId, who.school]);
  if (!row) throw notFound('folder');
  return row;
};
const albumOf = async (client, folderId) => (await client.query(`SELECT a.*, ${CLASS_NAMES} AS class_names FROM media_library_albums a WHERE a.folder_id = $1`, [folderId])).rows[0] ?? null;
const sharedAlbum = async (client, who, folderId) => {
  await liveFolder(client, who, folderId);
  const album = await albumOf(client, folderId);
  if (!album || album.stopped_at) throw new MediaError(409, 'NOT_SHARED', 'This folder isn’t shared with families any more.');
  return album;
};

// ─── Who it is for ───

/** { scope, grades, classIds } as asked for, checked against the school's own classes of its current year. */
async function readAudience(client, school, body, year) {
  const scope = body?.scope;
  if (scope === 'school') return { scope, grades: [], classIds: [] };
  if (scope === 'grade') {
    const grades = [...new Set(Array.isArray(body.grades) ? body.grades.map(String) : [])];
    if (grades.length === 0 || !grades.every((g) => GRADE.test(g))) throw bad('Choose at least one grade.');
    return { scope, grades, classIds: [] };
  }
  if (scope === 'class') {
    const classIds = readIds(body.classIds, 100);
    if (classIds.length === 0) throw bad('Choose at least one class.');
    const { rowCount } = await client.query('SELECT 1 FROM classes WHERE school = $1 AND class_id = ANY($2::uuid[]) AND ($3::uuid IS NULL OR school_year_id = $3)', [school, classIds, year]);
    if (rowCount !== classIds.length) throw bad('One of those classes isn’t there any more. Choose again.');
    return { scope, grades: [], classIds };
  }
  throw bad('Choose who can see it.');
}

/** The grades and this term's classes to choose from, with how many students each has. */
async function audienceOptions(who) {
  const year = await activeYear(db, who.school);
  const { rows: [term] } = await db.query(selectCurrentTerm, [who.school, year]);
  const [grades, classes] = await Promise.all([
    db.query(
      `SELECT s.grade::text AS grade, count(*)::int AS students FROM students s
        WHERE s.school = $1 AND s.is_archived IS NOT TRUE AND s.grade IS NOT NULL AND ($2::uuid IS NULL OR s.school_year_id = $2)
        GROUP BY 1 ORDER BY ${GRADE_RANK('s.grade::text')}`, [who.school, year]),
    db.query(
      `SELECT c.class_id, ${CLASS_LABEL('c')} AS label, count(s.student_id)::int AS students
         FROM classes c LEFT JOIN class_students cs ON cs.class_id = c.class_id
         LEFT JOIN students s ON s.student_id = cs.student_id AND s.is_archived IS NOT TRUE
        WHERE c.school = $1 AND c.archived_at IS NULL AND ($2::uuid IS NULL OR c.school_year_id = $2) AND ${inCurrentTerm('c', '$3', '$4')}
        GROUP BY c.class_id ORDER BY ${GRADE_RANK('c.grade::text')}, lower(c.subject)`, [who.school, year, term?.term_id ?? null, term?.name ?? null]),
  ]);
  return { grades: grades.rows, classes: classes.rows.map((c) => ({ classId: c.class_id, label: c.label, students: c.students })) };
}

/**
 * How many families an audience comes to. Children with a parent or an address
 * in common are one family. `cannot`: families where nobody has an account, so
 * nobody can open the album yet.
 */
async function families(who, body) {
  const year = await activeYear(db, who.school);
  const audience = await readAudience(db, who.school, body, year);
  const { rows } = await db.query(
    `WITH a AS (SELECT $1::school AS school, $2::text AS scope, $3::text[] AS grades, $4::uuid[] AS class_ids, $5::uuid AS school_year_id)
     SELECT s.student_id, g.parent_id, g.email,
            COALESCE(g.src = 0 AND g.parent_id IS NOT NULL AND g.user_password <> '!' AND NOT g.user_archived, FALSE) AS opens
       FROM a JOIN students s ON ${IN_AUDIENCE('s')} LEFT JOIN LATERAL (${GUARDIAN_EMAILS('s')}) g ON TRUE`,
    [who.school, audience.scope, audience.grades, audience.classIds, year]);
  const up = new Map();
  const top = (x) => { let at = x; while (up.has(at) && up.get(at) !== at) at = up.get(at); return at; };
  const join = (x, y) => up.set(top(x), top(y));
  for (const r of rows) {
    if (!up.has(r.student_id)) up.set(r.student_id, r.student_id);
    for (const key of [r.parent_id, r.email]) if (key) { if (!up.has(key)) up.set(key, key); join(r.student_id, key); }
  }
  const all = new Set(rows.map((r) => top(r.student_id)));
  const can = new Set(rows.filter((r) => r.opens).map((r) => top(r.student_id)));
  return { students: new Set(rows.map((r) => r.student_id)).size, families: all.size, cannot: all.size - can.size };
}

// ─── What is in it ───

/** The photos and videos of a folder that is not (yet) an album, or of one, with their state. $1 the folder, $2 with subfolders. */
const HERE = `
  WITH RECURSIVE tree AS (
    SELECT f.folder_id, '-infinity'::timestamptz AS since, 1 AS n FROM media_library_folders f WHERE f.folder_id = $1 AND f.deleted_at IS NULL
    UNION ALL
    SELECT f.folder_id, GREATEST(t.since, f.placed_at), t.n + 1 FROM media_library_folders f JOIN tree t ON f.parent_id = t.folder_id
     WHERE f.deleted_at IS NULL AND t.n < 100 AND $2::boolean
  ), here AS (
    SELECT i.item_id, i.sorted_at, i.kind, t.n, GREATEST(t.since, i.placed_at) AS arrived_at,
           CASE WHEN d.decided_at >= GREATEST(t.since, i.placed_at) THEN d.state ELSE 'waiting' END AS state
      FROM tree t JOIN media_library_items i ON i.folder_id = t.folder_id AND i.status = 'ready' AND i.deleted_at IS NULL
      LEFT JOIN media_library_albums a ON a.folder_id = $1
      LEFT JOIN media_library_album_items d ON d.album_id = a.album_id AND d.item_id = i.item_id
  )`;
const SEEN = "kind IN ('photo', 'video')";

const toAlbum = (a) => ({
  title: a.title, message: a.message, coverItemId: a.cover_item_id, scope: a.scope, grades: a.grades, classIds: a.class_ids, who: whoLabel(a),
  withSubfolders: a.with_subfolders, shared: !a.stopped_at, sharedAt: a.shared_at, toldAt: a.told_at, telling: Boolean(a.tell_asked_at),
});

/** The Share with families window: the album as it is or was, and what the folder comes to. */
async function look(who, folderId, withSubfolders) {
  const folder = await liveFolder(db, who, folderId);
  const album = await albumOf(db, folderId);
  const sub = withSubfolders ?? album?.with_subfolders ?? false;
  const { rows: [n] } = await db.query(
    `${HERE}
     SELECT clock_timestamp()::text AS now, count(*) FILTER (WHERE ${SEEN} AND n = 1)::int AS here, count(*) FILTER (WHERE ${SEEN} AND n > 1)::int AS inside,
            count(*) FILTER (WHERE NOT ${SEEN} AND (n = 1 OR $3))::int AS others,
            count(*) FILTER (WHERE kind = 'photo' AND (n = 1 OR $3))::int AS photos, count(*) FILTER (WHERE kind = 'video' AND (n = 1 OR $3))::int AS videos,
            ${STATES.map((s) => `count(*) FILTER (WHERE ${SEEN} AND (n = 1 OR $3) AND state = '${s}')::int AS ${s}`).join(', ')}
       FROM here`, [folderId, true, sub]);
  const { rows: [{ preparing }] } = !album || album.stopped_at ? { rows: [{ preparing: 0 }] } : await db.query(
    `${THINGS('a.album_id = $1')} SELECT count(*)::int AS preparing FROM things t JOIN media_library_items i USING (item_id) WHERE t.state = 'shown' AND ${COMING('i')}`, [album.album_id]);
  return {
    folderId, name: folder.name, album: album && toAlbum(album), withSubfolders: sub, asOf: n.now,
    // Photos and videos in the folder itself, and in the folders inside it; `others` are files families are never shown.
    here: n.here, inside: n.inside, others: n.others, photos: n.photos, videos: n.videos, counts: { waiting: n.waiting, shown: n.shown, hidden: n.hidden }, preparing,
  };
}

/** A page of its photos and videos, in the order families get them. `state`: one of STATES, or everything. */
async function list(who, folderId, query) {
  await liveFolder(db, who, folderId);
  const album = await albumOf(db, folderId);
  const state = STATES.includes(query.state) ? query.state : null;
  const [at, id] = String(query.cursor ?? '').split('~');
  if (query.cursor && (!isUuid(id) || Number.isNaN(Date.parse(at)))) throw bad('Reload the page.');
  const sub = query.sub === undefined ? album?.with_subfolders ?? false : query.sub === '1';
  const { rows } = await db.query(
    `${HERE} SELECT item_id, state, sorted_at::text AS at FROM here
      WHERE ${SEEN} AND ($3::text IS NULL OR state = $3) AND ($4::timestamp IS NULL OR (sorted_at, item_id) > ($4::timestamp, $5::uuid))
      ORDER BY sorted_at, item_id LIMIT ${PAGE + 1}`, [folderId, sub, state, at || null, id || null]);
  const page = rows.slice(0, PAGE);
  const found = new Map((await items.byIds(who, page.map((r) => r.item_id))).map((i) => [i.itemId, i]));
  const last = page[page.length - 1];
  return {
    // Of a stopped album: the state it had. Hidden ones stay hidden when it is shared again (`share`).
    items: page.filter((r) => found.has(r.item_id)).map((r) => ({ ...found.get(r.item_id), state: r.state })),
    next: rows.length > PAGE ? `${last.at}~${last.item_id}` : null,
  };
}

// ─── Changing it ───

const readText = (raw, max, what) => {
  const text = String(raw ?? '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (text.length > max) throw bad(`${what} can have up to ${max} characters.`);
  return text;
};
const readTitle = (raw) => {
  const title = readText(raw, TITLE_MAX, 'The title').replace(/\s+/g, ' ');
  if (!title) throw bad('Give the album a title.');
  return title;
};
async function readCover(client, folderId, sub, raw) {
  if (!raw) return null;
  if (!isUuid(raw)) throw bad('Choose another cover.');
  const { rowCount } = await client.query(`${HERE} SELECT 1 FROM here WHERE ${SEEN} AND item_id = $3`, [folderId, sub, raw]);
  if (!rowCount) throw bad('That cover isn’t in the folder any more. Choose another.');
  return raw;
}

/** Copies for families, for whatever they are shown and has none; one that failed is tried again. */
async function prepare(client, albumId) {
  const { rows } = await client.query(
    `${THINGS('a.album_id = $1')} SELECT i.item_id, i.kind FROM things t JOIN media_library_items i USING (item_id) WHERE t.state = 'shown' AND NOT ${READY('i')}`, [albumId]);
  for (const [job, kind] of [['family', 'photo'], ['video', 'video']]) {
    const ids = rows.filter((r) => r.kind === kind).map((r) => r.item_id);
    await jobs.want(client, job, ids);
    await jobs.again(client, job, ids);
  }
}

/** Writes down what was decided. `ids` null: everything waiting that had arrived by `asOf`. @returns how many */
async function decide(client, who, albumId, state, ids, asOf) {
  const { rowCount } = await client.query(
    `${THINGS('a.album_id = $1')}
     INSERT INTO media_library_album_items (album_id, item_id, state, decided_by)
     SELECT album_id, item_id, $2::text, $3::uuid FROM things
      WHERE CASE WHEN $4::uuid[] IS NULL THEN state = 'waiting' AND arrived_at <= $5::timestamptz ELSE item_id = ANY($4::uuid[]) AND state <> $2::text END
     ON CONFLICT (album_id, item_id) DO UPDATE SET state = EXCLUDED.state, decided_by = EXCLUDED.decided_by, decided_at = clock_timestamp()`,
    [albumId, state, who.userId, ids, asOf]);
  return rowCount;
}

/**
 * Shares the folder: what had arrived by `asOf` (the preview's moment) less
 * `hideIds`. Anything newer waits. Sharing again after a stop starts afresh,
 * except that what was hidden stays hidden unless it is in `showIds`: the
 * person may not have scrolled as far as it.
 */
async function share(who, folderId, body) {
  const asOf = readMoment(body?.asOf);
  const hide = new Set(readIds(body.hideIds, IDS_MAX));
  const show = new Set(readIds(body.showIds, IDS_MAX));
  const title = readTitle(body.title);
  const message = readText(body.message, MESSAGE_MAX, 'The message') || null;
  const sub = body.withSubfolders === true;
  await inTransaction(async (client) => {
    await lockTree(client, who.school);
    await liveFolder(client, who, folderId);
    const was = await albumOf(client, folderId);
    if (was && !was.stopped_at) throw new MediaError(409, 'ALREADY_SHARED', 'Someone has just shared this folder with families. Close this and look again.');
    const year = await activeYear(client, who.school);
    const audience = await readAudience(client, who.school, body, year);
    const cover = await readCover(client, folderId, sub, body.coverItemId);
    const { rows: before } = await client.query(`${HERE} SELECT item_id FROM here WHERE state = 'hidden'`, [folderId, sub]);
    for (const { item_id: id } of before) if (!show.has(id)) hide.add(id);
    const { rows: [album] } = await client.query(
      `INSERT INTO media_library_albums (school, school_year_id, folder_id, with_subfolders, title, message, cover_item_id, scope, grades, class_ids, shared_by, tell_asked_at, tell_kind)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, CASE WHEN $12 THEN NOW() END, CASE WHEN $12 THEN 'new' END)
       ON CONFLICT (folder_id) DO UPDATE SET school_year_id = EXCLUDED.school_year_id, with_subfolders = EXCLUDED.with_subfolders, title = EXCLUDED.title,
         message = EXCLUDED.message, cover_item_id = EXCLUDED.cover_item_id, scope = EXCLUDED.scope, grades = EXCLUDED.grades, class_ids = EXCLUDED.class_ids,
         shared_by = EXCLUDED.shared_by, shared_at = NOW(), stopped_at = NULL, share_no = media_library_albums.share_no + 1,
         tell_asked_at = EXCLUDED.tell_asked_at, tell_kind = EXCLUDED.tell_kind, told_at = NULL
       RETURNING album_id`,
      [who.school, year, folderId, sub, title, message, cover, audience.scope, audience.grades, audience.classIds, who.userId, body.tell !== false]);
    await client.query('DELETE FROM media_library_album_items WHERE album_id = $1', [album.album_id]);
    await decide(client, who, album.album_id, 'hidden', [...hide], null);
    if (await decide(client, who, album.album_id, 'shown', null, asOf) === 0) throw new MediaError(409, 'EMPTY', 'There are no photos or videos to share in this folder yet.');
    await prepare(client, album.album_id);
  });
  return look(who, folderId);
}

/** Only the fields given change. Subfolders taken in later wait for review like anything new. */
async function update(who, folderId, body = {}) {
  const changed = await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const album = await sharedAlbum(client, who, folderId);
    const has = (key) => body[key] !== undefined;
    const sub = has('withSubfolders') ? body.withSubfolders === true : album.with_subfolders;
    // A new audience is one of this year's.
    const year = has('scope') ? await activeYear(client, who.school) : album.school_year_id;
    const audience = has('scope') ? await readAudience(client, who.school, body, year) : { scope: album.scope, grades: album.grades, classIds: album.class_ids };
    await client.query(
      `UPDATE media_library_albums SET title = $2, message = $3, cover_item_id = $4, scope = $5, grades = $6, class_ids = $7, with_subfolders = $8, school_year_id = $9 WHERE album_id = $1`,
      [album.album_id, has('title') ? readTitle(body.title) : album.title, has('message') ? readText(body.message, MESSAGE_MAX, 'The message') || null : album.message,
        has('coverItemId') ? await readCover(client, folderId, sub, body.coverItemId) : album.cover_item_id, audience.scope, audience.grades, audience.classIds, sub, year]);
    return { audience: has('scope') };
  });
  return { ...await look(who, folderId), changed };
}

/** Approve or hide: `itemIds`, or everything waiting as the person saw it (`all`, `asOf`). */
async function review(who, folderId, body) {
  const state = body?.state;
  if (state !== 'shown' && state !== 'hidden') throw bad('Choose to show or hide them.');
  const ids = body.all === true ? null : readIds(body.itemIds, IDS_MAX);
  const asOf = ids ? null : readMoment(body.asOf);
  const files = await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const album = await sharedAlbum(client, who, folderId);
    const n = await decide(client, who, album.album_id, state, ids, asOf);
    if (state === 'shown') await prepare(client, album.album_id);
    return n;
  });
  return { ...await look(who, folderId), files };
}

/** "Tell families about new photos": at most once a day for an album, and only when there is something new. */
async function tell(who, folderId) {
  const zone = await schoolZone(who.school);
  await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const album = await sharedAlbum(client, who, folderId);
    if (album.tell_asked_at) return;
    const { rows: [now] } = await client.query(
      `${THINGS('a.album_id = $1')}
       SELECT (SELECT count(*)::int FROM things t JOIN media_library_album_items d USING (album_id, item_id) WHERE t.state = 'shown' AND ($2::timestamptz IS NULL OR d.decided_at > $2)) AS fresh,
              COALESCE(($2::timestamptz AT TIME ZONE $3)::date = (NOW() AT TIME ZONE $3)::date, FALSE) AS today`, [album.album_id, album.told_at, zone]);
    if (now.today) throw new MediaError(409, 'TOLD_TODAY', 'Families have already heard about this album today. You can tell them again tomorrow.');
    if (now.fresh === 0) throw new MediaError(409, 'NOTHING_NEW', 'Nothing new since families were last told.');
    await client.query('UPDATE media_library_albums SET tell_asked_at = NOW(), tell_kind = $2 WHERE album_id = $1', [album.album_id, album.told_at ? 'more' : 'new']);
  });
  return look(who, folderId);
}

/** At once: the next thing a parent's screen asks for is refused. */
async function stop(who, folderId) {
  await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const album = await sharedAlbum(client, who, folderId);
    await client.query('UPDATE media_library_albums SET stopped_at = NOW(), tell_asked_at = NULL WHERE album_id = $1', [album.album_id]);
  });
  return look(who, folderId);
}

module.exports = { audienceOptions, families, look, list, share, update, review, tell, stop };
