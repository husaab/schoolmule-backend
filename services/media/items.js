// services/media/items.js
//
// Reading the Media Library: a page of files, one file's link, the people who
// added files, and the trash. Every query is keyed on the caller's school.
// `who` is { school, userId, manage }.

const db = require('../../config/database');
const logger = require('../../logger');
const { PERSON_NAME } = require('../../queries/personName');
const store = require('./store');
const settings = require('./settings');
const { LIVE, readPlace, checkPlace, values, filesIn, foldersIn } = require('./places');
const { MediaError, isUuid, notFound, schoolZone } = require('./common');

const PAGE = 100;
const PAGE_MAX = 200;
/** A kept link works for three days and is handed out until one day is left. */
const LINK_SECONDS = 3 * 24 * 60 * 60;
const RENEW_WITHIN = "INTERVAL '1 day'";
const ORIGINAL_SECONDS = 10 * 60;

const COLUMNS = (zone) => `
  i.item_id, i.folder_id, i.kind, i.file_name, i.content_type, i.size_bytes, i.width, i.height, i.caption, i.pinned,
  i.uploaded_by, i.view_path IS NOT NULL AS has_view, i.thumb_path, i.thumb_bytes, i.taken_offset, i.taken_source,
  to_char(i.taken_at, 'YYYY-MM-DD"T"HH24:MI:SS') AS taken_at,
  to_char(i.sorted_at, 'YYYY-MM-DD') AS taken_day,
  to_char(i.created_at AT TIME ZONE ${zone}, 'YYYY-MM-DD') AS added_day,
  i.created_at, i.deleted_at,
  CASE WHEN i.thumb_link_until > NOW() + ${RENEW_WITHIN} THEN i.thumb_link END AS thumb_link,
  ${PERSON_NAME('u')} AS person`;

const extOf = (name) => /\.([a-z0-9]+)$/i.exec(name)?.[1].toLowerCase() ?? '';

const toItem = (r, who) => ({
  itemId: r.item_id,
  folderId: r.folder_id,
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
  hasPreview: r.kind !== 'photo' || Boolean(r.has_view),
  thumbUrl: r.thumb_link ?? null,
  deletedAt: r.deleted_at ?? null,
});

/** Fills in the thumbnail links that are missing or nearly out, in one request to storage, and keeps them. */
async function withThumbs(rows, who) {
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
  await settings.countDownload(who.school, bytes);
  return rows.map((r) => toItem(r, who));
}

const SORTS = {
  taken: { column: 'i.sorted_at', type: 'timestamp' },
  added: { column: 'i.created_at', type: 'timestamptz' },
  name: { column: 'lower(i.file_name)', type: 'text' },
  size: { column: 'i.size_bytes', type: 'bigint' },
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
  const sortName = place.view === 'recent' ? 'added' : Object.hasOwn(SORTS, query.sort ?? '') ? query.sort : 'taken';
  const sort = SORTS[sortName];
  const down = place.view === 'recent' || query.dir !== 'asc';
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
    const { rows } = await db.query(
      `SELECT ${COLUMNS(add(zone))}, ${sort.column}::text AS sort_value, ${add(Boolean(pinned))}::boolean AS pinned_run
         FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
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

/** Everyone who has a file in the library, for the "Added by" filter. */
async function people(who) {
  const { rows } = await db.query(
    `SELECT u.user_id, ${PERSON_NAME('u')} AS name FROM users u
      WHERE u.school = $1 AND EXISTS (SELECT 1 FROM media_library_items i WHERE i.uploaded_by = u.user_id AND i.school = $1 AND ${LIVE})
      ORDER BY lower(u.last_name), lower(u.first_name)`, [who.school]);
  return rows.map((r) => ({ userId: r.user_id, name: r.name }));
}

const findRow = async (who, itemId) => {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query(
    `SELECT item_id, kind, file_name, original_path, size_bytes, view_path, view_bytes,
            CASE WHEN view_link_until > NOW() + ${RENEW_WITHIN} THEN view_link END AS view_link
       FROM media_library_items i WHERE i.item_id = $1 AND i.school = $2 AND ${LIVE}`, [itemId, who.school]);
  if (!row) throw notFound();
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
  if (row.kind === 'photo' && !row.view_path) throw new MediaError(409, 'NO_PREVIEW', 'This photo has no preview yet. You can still download it.');
  if (row.kind === 'document') throw new MediaError(409, 'NO_PREVIEW', 'This kind of file opens after you download it.');
  const path = row.view_path ?? row.original_path;
  let url = row.view_link;
  if (!url) {
    url = (await store.readLinks([path], LINK_SECONDS)).get(path);
    if (!url) throw notFound();
    await db.query('UPDATE media_library_items SET view_link = $2, view_link_until = NOW() + make_interval(secs => $3) WHERE item_id = $1', [row.item_id, url, LINK_SECONDS]);
  }
  if (settings.firstTime(who.userId, url)) await settings.countDownload(who.school, Number(row.view_path ? row.view_bytes : row.size_bytes));
  return { itemId: row.item_id, url, name: row.file_name, sizeBytes: Number(row.view_path ? row.view_bytes : row.size_bytes) };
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
  const { rows } = await db.query(
    `SELECT item_id, file_name, original_path, size_bytes FROM media_library_items i
      WHERE i.school = $1 AND i.item_id = ANY($2::uuid[]) AND ${LIVE}`, [who.school, ids]);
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

module.exports = { list, byIds, people, link, links, trash, extOf, LINK_SECONDS };
