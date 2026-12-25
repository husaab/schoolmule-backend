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
const { MediaError, isUuid, notFound, schoolZone } = require('./common');
const { KINDS } = require('./fileRules');

const PAGE = 100;
const PAGE_MAX = 200;
const LIVE = "i.status = 'ready' AND i.deleted_at IS NULL";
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
};

const readCursor = (raw) => {
  if (!raw) return null;
  try {
    const [pinned, value, id] = JSON.parse(Buffer.from(String(raw), 'base64url').toString());
    if (typeof pinned === 'boolean' && typeof value === 'string' && isUuid(id)) return { pinned, value, id };
  } catch { /* below */ }
  throw new MediaError(400, 'BAD_INPUT', 'That page of the library isn’t valid. Reload the page.');
};
const writeCursor = (r) => Buffer.from(JSON.stringify([r.pinned_run, r.sort_value, r.item_id])).toString('base64url');

const likeOf = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/**
 * One page of files.
 * Browsing: one folder (or the top level), pinned files first under any sort.
 * Searching (`q`): the whole library, by file name, caption and folder name.
 */
async function list(who, query) {
  const q = String(query.q ?? '').trim().slice(0, 100);
  const sort = SORTS[query.sort] ?? SORTS.taken;
  const down = query.dir !== 'asc';
  const limit = Math.min(PAGE_MAX, Math.max(1, Number(query.limit) || PAGE));
  const cursor = readCursor(query.cursor);
  const zone = await schoolZone(who.school);

  const params = [who.school, zone];
  const add = (value) => `$${params.push(value)}`;
  const where = ['i.school = $1', LIVE];
  let folders = [];
  if (q) {
    const like = add(likeOf(q));
    ({ rows: folders } = await db.query(
      `SELECT folder_id FROM media_library_folders WHERE school = $1 AND deleted_at IS NULL AND name ILIKE $2 ORDER BY lower(name) LIMIT 200`,
      [who.school, likeOf(q)]));
    where.push(`(i.file_name ILIKE ${like} OR i.caption ILIKE ${like} OR i.folder_id = ANY(${add(folders.map((f) => f.folder_id))}::uuid[]))`);
  } else if (query.folder) {
    if (!isUuid(query.folder)) throw notFound('folder');
    const { rowCount } = await db.query('SELECT 1 FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [query.folder, who.school]);
    if (!rowCount) throw notFound('folder');
    where.push(`i.folder_id = ${add(query.folder)}`);
  } else {
    where.push('i.folder_id IS NULL');
  }
  if (Object.values(KINDS).includes(query.type)) where.push(`i.kind = ${add(query.type)}`);
  if (isUuid(query.by)) where.push(`i.uploaded_by = ${add(query.by)}`);

  const order = down ? 'DESC' : 'ASC';
  // Pinned files are their own run ahead of the rest, so each run reads straight off one index.
  const run = async (pinned, from, count) => {
    const args = [...params];
    const put = (value) => `$${args.push(value)}`;
    const conditions = [...where];
    if (pinned !== null) conditions.push(`i.pinned = ${put(pinned)}`);
    if (from) conditions.push(`(${sort.column}, i.item_id) ${down ? '<' : '>'} (${put(from.value)}::${sort.type}, ${put(from.id)}::uuid)`);
    const { rows } = await db.query(
      `SELECT ${COLUMNS('$2')}, ${sort.column}::text AS sort_value, ${put(Boolean(pinned))}::boolean AS pinned_run
         FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
        WHERE ${conditions.join(' AND ')}
        ORDER BY ${sort.column} ${order}, i.item_id ${order}
        LIMIT ${put(count)}`, args);
    return rows;
  };

  const want = limit + 1; // one more, to know whether there is a next page
  let rows = [];
  if (q) {
    rows = await run(null, cursor, want);
  } else {
    if (!cursor || cursor.pinned) rows = await run(true, cursor, want);
    if (rows.length < want) rows = rows.concat(await run(false, cursor && !cursor.pinned ? cursor : null, want - rows.length));
  }
  const page = rows.slice(0, limit);
  return {
    items: await withThumbs(page, who),
    next: rows.length > limit ? writeCursor(page[page.length - 1]) : null,
    folderIds: folders.map((f) => f.folder_id),
  };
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
  const until = before && !Number.isNaN(Date.parse(before)) ? new Date(before) : new Date(Date.now() + 60_000);
  // Without media.manage: what they added (or made) and what they deleted.
  const mine = (t, owner, at) => (who.manage ? '' : `AND (${t}.${owner} = ${at} OR ${t}.deleted_by = ${at})`);
  const args = who.manage ? [] : [who.userId];
  const [items, folders] = await Promise.all([
    db.query(
      `SELECT ${COLUMNS('$2')} FROM media_library_items i LEFT JOIN users u ON u.user_id = i.uploaded_by
        WHERE i.school = $1 AND i.deleted_at < $3 AND i.trash_root IS NULL ${mine('i', 'uploaded_by', '$4')}
        ORDER BY i.deleted_at DESC LIMIT ${PAGE + 1}`, [who.school, await schoolZone(who.school), until, ...args]),
    before ? { rows: [] } : db.query(
      `SELECT f.folder_id, f.name, f.deleted_at,
              (SELECT count(*)::int FROM media_library_items i WHERE i.school = f.school AND i.deleted_at IS NOT NULL AND i.trash_root = f.folder_id) AS files
         FROM media_library_folders f
        WHERE f.school = $1 AND f.deleted_at < $2 AND f.trash_root IS NULL ${mine('f', 'created_by', '$3')}
        ORDER BY f.deleted_at DESC LIMIT 200`, [who.school, until, ...args]),
  ]);
  const page = items.rows.slice(0, PAGE);
  return {
    items: await withThumbs(page, who),
    folders: folders.rows.map((f) => ({ folderId: f.folder_id, name: f.name, deletedAt: f.deleted_at, files: f.files })),
    next: items.rows.length > PAGE ? page[page.length - 1].deleted_at : null,
  };
}

module.exports = { list, byIds, people, link, links, trash, extOf, LINK_SECONDS };
