// services/media/items.js
//
// Reading the Media Library: a page of files, one file's link, the people who
// added files, and the trash. Every query is keyed on the caller's school.
// `who` is { school, userId, manage, own, reach }: what they may see is access.js's
// to say.

const db = require('../../config/database');
const logger = require('../../logger');
const { PERSON_NAME } = require('../../queries/personName');
const store = require('./store');
const settings = require('./settings');
const { LIVE, readPlace, checkPlace, values, filesIn, foldersIn } = require('./places');
const { withBadges } = require('./sharing');
const { MediaError, isUuid, notFound, schoolZone } = require('./common');

const PAGE = 100;
const PAGE_MAX = 200;
/**
 * A storage link can't be called back, so it is also how long someone whose
 * access ended can go on using one they already have: an hour at most. It is
 * handed out again until half of that is left, so browsers use their cache.
 */
const LINK_SECONDS = 60 * 60;
// The upper end: links made before sharing lasted days, and must not be handed out any more.
const stillGood = (until) => `${until} BETWEEN NOW() + INTERVAL '30 minutes' AND NOW() + INTERVAL '${LINK_SECONDS + 60} seconds'`;
const ORIGINAL_SECONDS = 10 * 60;
/**
 * A video's link must outlast watching it, with stops and going back: one is
 * handed out only while it has this long left, and is made for twice that.
 */
const watchSeconds = (durationMs) => Math.max(30 * 60, Math.ceil((1.5 * (durationMs ?? 0)) / 1000));

const COLUMNS = (zone) => `
  i.item_id, i.folder_id, i.kind, i.file_name, i.content_type, i.size_bytes, i.width, i.height, i.caption, i.pinned,
  i.uploaded_by, i.deleted_by, i.view_path IS NOT NULL AS has_view, i.thumb_path, i.thumb_bytes, i.taken_offset, i.taken_source,
  to_char(i.taken_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS taken_at,
  to_char(i.sorted_at, 'YYYY-MM-DD') AS taken_day,
  to_char(i.created_at AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS added_day,
  i.created_at, i.deleted_at, i.duration_ms, i.play_path IS NOT NULL AS has_play,
  CASE WHEN i.kind = 'video' THEN (SELECT j.state FROM media_library_jobs j WHERE j.item_id = i.item_id AND j.job = 'video') END AS video_state,
  CASE WHEN ${stillGood('i.thumb_link_until')} THEN i.thumb_link END AS thumb_link,
  ${PERSON_NAME('u')} AS person`;

const extOf = (name) => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';

const toItem = (r, who) => ({
  itemId: r.item_id,
  // Null too when the folder isn't one they can see.
  folderId: who.reach.shown(r.folder_id),
  kind: r.kind,
  name: r.file_name,
  mimeType: r.content_type,
  sizeBytes: Number(r.size_bytes),
  width: r.width,
  height: r.height,
  caption: r.caption,
  pinned: r.pinned,
  // The clock where the photo was taken, no zone: "2026-12-05T09:30:00".
  takenAt: r.taken_at,
  takenOffset: r.taken_offset,
  takenSource: r.taken_source,
  takenDay: r.taken_day,
  addedAt: r.created_at,
  addedDay: r.added_day,
  addedBy: { userId: r.uploaded_by, name: r.person || 'Former staff member' },
  mine: r.uploaded_by === who.userId,
  // In the trash: may erase it.
  canEdit: r.deleted_at ? who.manage || r.uploaded_by === who.userId : who.reach.mayChange(r),
  canShare: !r.deleted_at && who.reach.mayShare(r.uploaded_by),
  sharedAt: r.shared_at ?? null,
  sharedBy: r.shared_by_name || null,
  shared: null,
  // 'shown', 'waiting' or 'hidden' in an album families have; null in none.
  families: null,
  hasPreview: r.kind === 'photo' ? Boolean(r.has_view) : r.kind !== 'video' || Boolean(r.thumb_path),
  // 'preparing' until there is a copy every browser plays; the original can be downloaded all along.
  video: r.kind !== 'video' ? null : { state: r.has_play ? 'ready' : r.video_state === 'failed' ? 'failed' : 'preparing', durationMs: r.duration_ms },
  thumbUrl: r.thumb_link ?? null,
  deletedAt: r.deleted_at ?? null,
});

/** Fills in the thumbnail links that are missing or nearly out, in one request to storage, and keeps them. `who.family`: a parent is looking. */
async function signThumbs(rows, who) {
  const need = rows.filter((r) => r.thumb_path && !r.thumb_link);
  if (need.length > 0) {
    try {
      const links = await store.readLinks(need.map((r) => r.thumb_path), LINK_SECONDS);
      const made = need.filter((r) => links.has(r.thumb_path));
      made.forEach((r) => { r.thumb_link = links.get(r.thumb_path); });
      await db.query(
        `UPDATE media_library_items i SET thumb_link = l.link, thumb_link_until = NOW() + make_interval(secs => $3)
           FROM unnest($1::uuid[], $2::text[]) AS l(item_id, link) WHERE i.item_id = l.item_id`,
        [made.map((r) => r.item_id), made.map((r) => r.thumb_link), LINK_SECONDS],
      );
    } catch (err) {
      // The page still opens, with placeholders.
      logger.error({ err, files: need.length }, 'Media library: could not make thumbnail links');
    }
  }
  const bytes = rows.reduce((sum, r) => sum + (r.thumb_link && settings.firstTime(who.userId, r.thumb_link) ? Number(r.thumb_bytes) : 0), 0);
  await settings.countDownload(who.school, bytes, who.family);
}
async function withThumbs(rows, who) {
  await signThumbs(rows, who);
  return withBadges(who, rows, rows.map((r) => toItem(r, who)));
}

const SORTS = {
  taken: { column: 'i.sorted_at', type: 'timestamp' },
  added: { column: 'i.created_at', type: 'timestamptz' },
  name: { column: 'lower(i.file_name)', type: 'text' },
  size: { column: 'i.size_bytes', type: 'bigint' },
  shared: { column: 'sh.shared_at', type: 'timestamptz' },
  person: { column: `lower(${PERSON_NAME('u')})`, type: 'text' },
};

const readCursor = (raw) => {
  if (!raw) return null;
  try {
    const [pinned, value, id] = JSON.parse(Buffer.from(String(raw), 'base64url').toString());
    if (typeof pinned === 'boolean' && typeof value === 'string' && isUuid(id)) return { pinned, value, id };
  } catch { /* below */ }
  throw new MediaError(400, 'BAD_INPUT', 'That page of the library isn’t valid. Reload the page.');
};
const writeCursor = (pinned, value, id) => Buffer.from(JSON.stringify([pinned, value, id])).toString('base64url');

/**
 * One page of a place (places.js): an open folder, a search of the whole
 * library, Recent or Pinned. In an open folder pinned files come first under
 * any sort. The first page also says how the whole place is made up
 * (`outline`), so the screen can hold the room for what isn't loaded yet.
 */
async function list(who, query) {
  const place = readPlace(query);
  if (place.view === 'trash') throw new MediaError(400, 'BAD_INPUT', 'The trash has its own list.');
  await checkPlace(who, place);
  const newestFirst = place.view === 'recent' || place.view === 'shared';
  const sortName = place.view === 'recent' ? 'added' : place.view === 'shared' ? 'shared' : query.sort !== 'shared' && Object.hasOwn(SORTS, query.sort ?? '') ? query.sort : 'taken';
  const sort = SORTS[sortName];
  const down = newestFirst || query.dir !== 'asc';
  const limit = Math.min(PAGE_MAX, Math.max(1, Number(query.limit) || PAGE));
  const cursor = readCursor(query.cursor);
  const zone = await schoolZone(who.school);
  const pinnedFirst = !place.q && !place.view;

  const order = down ? 'DESC' : 'ASC';
  // Pinned files are their own run ahead of the rest, so each run reads straight off one index.
  const run = async (pinned, from, count) => {
    const { list: args, add } = values();
    const conditions = filesIn(who, place, add);
    if (pinned !== null) conditions.push(`i.pinned = ${add(pinned)}`);
    if (from) conditions.push(`(${sort.column}, i.item_id) ${down ? '<' : '>'} (${add(from.value)}::${sort.type}, ${add(from.id)}::uuid)`);
    // Who shared it with them last, and when.
    const shared = place.view !== 'shared' ? '' : `CROSS JOIN LATERAL (
        SELECT s.shared_at, ${PERSON_NAME('b')} AS shared_by_name FROM media_library_shares s LEFT JOIN users b ON b.user_id = s.shared_by
         WHERE s.item_id = i.item_id AND (s.user_id = ${add(who.userId)} OR s.user_id IS NULL) ORDER BY s.shared_at DESC LIMIT 1) sh`;
    const { rows } = await db.query(
      `SELECT ${COLUMNS(add(zone))}, ${shared ? 'sh.shared_at, sh.shared_by_name,' : ''} ${sort.column}::text AS sort_value, ${add(Boolean(pinned))}::boolean AS pinned_run
         FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by ${shared}
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${sort.column} ${order}, i.item_id ${order}
        LIMIT ${add(count)}`, args);
    return rows;
  };

  const want = limit + 1; // one more, to know whether there is a next page
  let rows = [];
  if (pinnedFirst) {
    if (!cursor || cursor.pinned) rows = await run(true, cursor, want);
    if (rows.length < want) rows = rows.concat(await run(false, cursor && !cursor.pinned ? cursor : null, want - rows.length));
  } else {
    rows = await run(null, cursor, want);
  }
  const page = rows.slice(0, limit);
  const last = page[page.length - 1];
  return {
    items: await withThumbs(page, who),
    next: rows.length > limit ? writeCursor(last.pinned_run, last.sort_value, last.item_id) : null,
    folderIds: place.q && !cursor ? await matchingFolders(who, place) : [],
    ...(cursor ? {} : { outline: await outline(who, place, { sortName, down, pinnedFirst, zone }) }),
  };
}

async function matchingFolders(who, place) {
  const { list: args, add } = values();
  const where = foldersIn(who, place, add);
  if (!where) return [];
  const { rows } = await db.query(`SELECT f.folder_id FROM media_library_folders f WHERE ${where.join(' AND ')} ORDER BY lower(f.name)`, args);
  return rows.map((r) => r.folder_id);
}

/** How many files stand under each heading, in the order they come: [{ pinned, day, count }]. `day` is null when the sort has no days. */
async function outline(who, place, { sortName, down, pinnedFirst, zone }) {
  const { list: args, add } = values();
  const where = filesIn(who, place, add);
  const day = sortName === 'taken' ? "to_char(i.sorted_at, 'YYYY-MM-DD')" : sortName === 'added' ? `to_char(i.created_at AT TIME ZONE ${add(zone)}, 'YYYY-MM-DD')` : 'NULL::text';
  const { rows } = await db.query(
    `SELECT ${pinnedFirst ? 'i.pinned' : 'false'} AS pinned, ${day} AS day, count(*)::int AS count FROM media_library_items i
      WHERE ${where.join(' AND ')} GROUP BY 1, 2 ORDER BY 1 DESC, 2 ${down ? 'DESC' : 'ASC'}`, args);
  return rows;
}

/** Some files by id, as the list shows them. */
async function byIds(who, ids) {
  const { rows } = await db.query(
    `SELECT ${COLUMNS('$2')} FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
      WHERE i.school = $1 AND i.item_id = ANY($3::uuid[]) AND i.status = 'ready'`,
    [who.school, await schoolZone(who.school), ids]);
  return withThumbs(rows, who);
}

/** Some files as they are now: how a page finds out that a video became ready. Leaves out what they can't see. */
async function look(who, ids) {
  const { list: args, add } = values(who.school, await schoolZone(who.school), ids);
  const { rows } = await db.query(
    `SELECT ${COLUMNS('$2')} FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
      WHERE i.school = $1 AND i.item_id = ANY($3::uuid[]) AND ${LIVE} AND ${who.reach.sees(add)}`, args);
  return withThumbs(rows, who);
}

/** Everyone who added a file they can see, for the "Added by" filter. */
async function people(who) {
  const { list: args, add } = values(who.school);
  const { rows } = await db.query(
    `SELECT u.user_id, ${PERSON_NAME('u')} AS name FROM users u
      WHERE u.school = $1 AND EXISTS (SELECT 1 FROM media_library_items i WHERE i.uploaded_by = u.user_id AND i.school = $1 AND ${LIVE} AND ${who.reach.sees(add)})
      ORDER BY lower(u.last_name), lower(u.first_name)`, args);
  return rows.map((r) => ({ userId: r.user_id, name: r.name }));
}

/** What `screenLink` reads of a file. */
const LINK_COLUMNS = `item_id, folder_id, uploaded_by, kind, file_name, original_path, size_bytes, view_path, view_bytes, play_path, play_bytes, duration_ms,
            CASE WHEN ${stillGood('view_link_until')} OR kind = 'video' THEN view_link END AS view_link, EXTRACT(EPOCH FROM view_link_until - NOW())::int AS link_left`;
const findRow = async (who, itemId) => {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query(
    `SELECT ${LINK_COLUMNS}
       FROM media_library_items i WHERE i.item_id = $1 AND i.school = $2 AND ${LIVE}`, [itemId, who.school]);
  if (!row || !who.reach.seesItem(row)) throw notFound();
  return row;
};

/**
 * The address of one file. `view`: what the viewer shows (a photo's screen
 * copy, a PDF itself), kept so opening it again comes from the browser's cache.
 * `original`: the untouched file, for Download.
 */
async function link(who, itemId, of) {
  const row = await findRow(who, itemId);
  if (of === 'original') return (await originals(who, [row]))[0];
  return screenLink(who, row);
}

/** What the viewer shows of a row that `findRow` (or a parent's album, familyAlbums.js) found. */
async function screenLink(who, row) {
  if (row.kind === 'video') return playLink(who, row);
  if (row.kind === 'photo' && !row.view_path) throw new MediaError(409, 'NO_PREVIEW', 'This photo has no preview yet. You can still download it.');
  if (row.kind === 'document') throw new MediaError(409, 'NO_PREVIEW', 'This kind of file opens after you download it.');
  const path = row.view_path ?? row.original_path;
  let url = row.view_link;
  if (!url) {
    url = (await store.readLinks([path], LINK_SECONDS)).get(path);
    if (!url) throw notFound();
    await db.query('UPDATE media_library_items SET view_link = $2, view_link_until = NOW() + make_interval(secs => $3) WHERE item_id = $1', [row.item_id, url, LINK_SECONDS]);
  }
  if (settings.firstTime(who.userId, url)) await settings.countDownload(who.school, Number(row.view_path ? row.view_bytes : row.size_bytes), who.family);
  return { itemId: row.item_id, url, name: row.file_name, sizeBytes: Number(row.view_path ? row.view_bytes : row.size_bytes) };
}

/** Where a video plays from: its playing copy, never the original. */
async function playLink(who, row) {
  if (!row.play_path) {
    const { rows: [job] } = await db.query("SELECT state FROM media_library_jobs WHERE item_id = $1 AND job = 'video'", [row.item_id]);
    throw new MediaError(409, 'NOT_READY', job?.state === 'failed'
      ? 'This video couldn’t be made ready to play. The original is safe, and you can download it.'
      : 'Getting this video ready. You can download the original meanwhile.');
  }
  const watch = watchSeconds(row.duration_ms);
  let url = row.link_left >= watch && row.link_left <= 2 * watch + 60 ? row.view_link : null;
  if (!url) {
    url = (await store.readLinks([row.play_path], 2 * watch)).get(row.play_path);
    if (!url) throw notFound();
    await db.query('UPDATE media_library_items SET view_link = $2, view_link_until = NOW() + make_interval(secs => $3) WHERE item_id = $1', [row.item_id, url, 2 * watch]);
  }
  if (settings.firstTime(who.userId, url)) await settings.countDownload(who.school, Number(row.play_bytes), who.family);
  // The large still, for before it plays. The video opens without it too.
  const poster = row.view_path ? (await store.readLinks([row.view_path], LINK_SECONDS).catch(() => new Map())).get(row.view_path) ?? null : null;
  return { itemId: row.item_id, url, name: row.file_name, sizeBytes: Number(row.play_bytes), poster };
}

async function originals(who, rows) {
  const links = await store.readLinks(rows.map((r) => r.original_path), ORIGINAL_SECONDS);
  const found = rows.filter((r) => links.has(r.original_path));
  if (found.length === 0) throw notFound();
  await settings.countDownload(who.school, found.reduce((sum, r) => sum + Number(r.size_bytes), 0));
  return found.map((r) => ({ itemId: r.item_id, url: links.get(r.original_path), name: r.file_name, sizeBytes: Number(r.size_bytes) }));
}

/** Short links to several originals, to download them one after another. */
async function links(who, ids) {
  if (ids.length === 0) return [];
  const { list: args, add } = values(who.school, ids);
  const { rows } = await db.query(
    `SELECT item_id, file_name, original_path, size_bytes FROM media_library_items i
      WHERE i.school = $1 AND i.item_id = ANY($2::uuid[]) AND ${LIVE} AND ${who.reach.sees(add)}`, args);
  return rows.length ? originals(who, rows) : [];
}

/** The trash: what was deleted itself (a folder stands for everything in it), newest first. */
async function trash(who, before) {
  const cursor = readCursor(before);
  const place = readPlace({ view: 'trash' });
  const files = values();
  const conditions = filesIn(who, place, files.add);
  // Files deleted together share a moment, so the id says which came before.
  if (cursor) conditions.push(`(i.deleted_at, i.item_id) < (${files.add(cursor.value)}::timestamptz, ${files.add(cursor.id)}::uuid)`);
  const folders = values();
  const [items, folderRows] = await Promise.all([
    db.query(
      `SELECT ${COLUMNS(files.add(await schoolZone(who.school)))}, i.deleted_at::text AS sort_value
         FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
        WHERE ${conditions.join(' AND ')} ORDER BY i.deleted_at DESC, i.item_id DESC LIMIT ${PAGE + 1}`, files.list),
    cursor ? { rows: [] } : db.query(
      `SELECT f.folder_id, f.name, f.deleted_at, f.created_by,
              (SELECT count(*)::int FROM media_library_items i WHERE i.school = f.school AND i.deleted_at IS NOT NULL AND i.trash_root = f.folder_id) AS files
         FROM media_library_folders f WHERE ${foldersIn(who, place, folders.add).join(' AND ')}
        ORDER BY f.deleted_at DESC, f.folder_id LIMIT 500`, folders.list),
  ]);
  const page = items.rows.slice(0, PAGE);
  const last = page[page.length - 1];
  return {
    items: await withThumbs(page, who),
    folders: folderRows.rows.map((f) => ({ folderId: f.folder_id, name: f.name, deletedAt: f.deleted_at, files: f.files, mine: f.created_by === who.userId })),
    next: items.rows.length > PAGE ? writeCursor(false, last.sort_value, last.item_id) : null,
    ...(cursor ? {} : { outline: await outline(who, place, { sortName: '', down: true, pinnedFirst: false }) }),
  };
}

module.exports = { list, byIds, look, people, link, links, trash, extOf, LINK_SECONDS, LINK_COLUMNS, ORIGINAL_SECONDS, stillGood, signThumbs, screenLink };
