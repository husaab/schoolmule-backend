// services/media/places.js
//
// What a place in the library holds, as SQL: an open folder, a search, Recent,
// Pinned or the trash. The list, "Select all" and every action on a whole place
// read it from here, so they always mean the same files.
//
// A selection is either ids, or `all` of a place as it was at a moment (`asOf`)
// without the ones taken out again. A file that arrived after that moment is
// never part of it.
//
// What of a place the person may see is access.js's to say: `who.reach`.

const db = require('../../config/database');
const { MediaError, isUuid, notFound, readIds } = require('./common');
const { KINDS } = require('./fileRules');

const LIVE = "i.status = 'ready' AND i.deleted_at IS NULL";
const RECENT_DAYS = 30;
const IDS_MAX = 10_000;
const VIEWS = ['recent', 'pinned', 'shared', 'trash'];

const likeOf = (q) => `%${q.replace(/[\\%_]/g, '\\$&')}%`;

/** { view, folder, q, type, by } from a query string or a body. Anything unknown falls back. */
function readPlace(raw) {
  const view = VIEWS.includes(raw?.view) ? raw.view : '';
  const folder = view || !raw?.folder ? null : raw.folder;
  if (folder !== null && !isUuid(folder)) throw notFound('folder');
  return {
    view,
    q: view ? '' : String(raw?.q ?? '').trim().slice(0, 100),
    folder,
    type: Object.values(KINDS).includes(raw?.type) ? raw.type : '',
    by: isUuid(raw?.by) ? raw.by : '',
  };
}

async function checkPlace(who, place) {
  if (!place.folder || place.q) return;
  if (!who.reach.seesFolder(place.folder)) throw notFound('folder');
  const { rowCount } = await db.query('SELECT 1 FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [place.folder, who.school]);
  if (!rowCount) throw notFound('folder');
}

/** Collects a statement's values: `add(value)` answers its $n. */
const values = (...first) => {
  const list = [...first];
  return { list, add: (value) => `$${list.push(value)}` };
};

/** The caller's own shares of a thing: by name, to all staff, or through a link; not what they took off their list. */
const sharedWith = (who, add, column) => {
  const me = add(who.userId);
  return `EXISTS (SELECT 1 FROM media_library_shares s WHERE s.${column} = ${column === 'item_id' ? 'i' : 'f'}.${column} AND (s.user_id = ${me} OR s.user_id IS NULL))
      AND NOT EXISTS (SELECT 1 FROM media_library_hidden h WHERE h.user_id = ${me} AND h.thing_id = ${column === 'item_id' ? 'i' : 'f'}.${column})
      AND ${column === 'item_id' ? 'i.uploaded_by' : 'f.created_by'} IS DISTINCT FROM ${me}`;
};

/** The place's files, as conditions on `i`. */
function filesIn(who, place, add, asOf = null) {
  const where = [`i.school = ${add(who.school)}`];
  if (place.view === 'trash') {
    where.push("i.status = 'ready' AND i.deleted_at IS NOT NULL", who.reach.trashedFiles(add));
    if (asOf) where.push(`i.deleted_at <= ${add(asOf)}::timestamptz`);
    return where;
  }
  where.push(LIVE, who.reach.sees(add));
  if (place.view === 'recent') where.push(`i.created_at > NOW() - INTERVAL '${RECENT_DAYS} days'`);
  else if (place.view === 'pinned') where.push('i.pinned');
  else if (place.view === 'shared') where.push(sharedWith(who, add, 'item_id'));
  else if (place.q) {
    const like = add(likeOf(place.q));
    where.push(`(i.file_name ILIKE ${like} OR i.caption ILIKE ${like} OR i.folder_id IN (
      SELECT f.folder_id FROM media_library_folders f WHERE f.school = i.school AND f.deleted_at IS NULL AND ${who.reach.seesFolders(add)} AND f.name ILIKE ${like}))`);
  } else where.push(place.folder ? `i.folder_id = ${add(place.folder)}` : who.reach.atTop(add));
  if (place.type) where.push(`i.kind = ${add(place.type)}`);
  if (place.by) where.push(`i.uploaded_by = ${add(place.by)}`);
  if (asOf) where.push(`i.placed_at <= ${add(asOf)}::timestamptz`);
  return where;
}

/** The place's folders, as conditions on `f`; null where none are shown (Recent, Pinned, a filter by type or person). */
function foldersIn(who, place, add, asOf = null) {
  if (place.view === 'recent' || place.view === 'pinned' || place.type || place.by) return null;
  const where = [`f.school = ${add(who.school)}`];
  if (place.view === 'trash') {
    where.push('f.deleted_at IS NOT NULL', who.reach.trashedFolders(add));
    if (asOf) where.push(`f.deleted_at <= ${add(asOf)}::timestamptz`);
    return where;
  }
  where.push('f.deleted_at IS NULL', who.reach.seesFolders(add));
  if (place.view === 'shared') where.push(sharedWith(who, add, 'folder_id'));
  else if (place.q) where.push(`f.name ILIKE ${add(likeOf(place.q))}`);
  else where.push(place.folder ? `f.parent_id = ${add(place.folder)}` : who.reach.foldersAtTop(add));
  if (asOf) where.push(`f.placed_at <= ${add(asOf)}::timestamptz`);
  return where;
}

/** A moment as the server gave it out ("2026-12-25 18:04:05.123456+00"). */
const readMoment = (raw) => {
  if (typeof raw !== 'string' || raw.length > 40 || !/^\d{4}-\d\d-\d\d[ T][\d:.+\-Z]+$/.test(raw) || Number.isNaN(Date.parse(raw.replace(' ', 'T').replace(/([+-]\d\d)$/, '$1:00')))) {
    throw new MediaError(400, 'BAD_INPUT', 'Select the files again.');
  }
  return raw;
};

/**
 * { itemIds, folderIds, from? } or { all: place, asOf, exceptItemIds, exceptFolderIds }.
 * `from`: the folder the person was looking at; a file no longer in it was moved by someone else.
 */
function readSelection(body) {
  if (body?.all) {
    return {
      place: readPlace(body.all), asOf: readMoment(body.asOf),
      exceptItemIds: readIds(body.exceptItemIds, IDS_MAX), exceptFolderIds: readIds(body.exceptFolderIds, IDS_MAX),
    };
  }
  const itemIds = readIds(body?.itemIds, IDS_MAX);
  const folderIds = readIds(body?.folderIds, IDS_MAX);
  if (itemIds.length + folderIds.length === 0) throw new MediaError(400, 'BAD_INPUT', 'Choose at least one file or folder.');
  const from = body.from === undefined ? undefined : body.from === null ? null : readIds([body.from], 1)[0];
  return { itemIds, folderIds, from };
}

/** The ids a selection stands for, read once: the set an action works on from here. */
async function resolve(client, who, selection) {
  if (!selection.place) return selection;
  const files = values();
  const fileRows = await client.query(
    `SELECT i.item_id FROM media_library_items i
      WHERE ${filesIn(who, selection.place, files.add, selection.asOf).join(' AND ')} AND i.item_id <> ALL(${files.add(selection.exceptItemIds)}::uuid[])`, files.list);
  const folders = values();
  const where = foldersIn(who, selection.place, folders.add, selection.asOf);
  const folderRows = where ? await client.query(
    `SELECT f.folder_id FROM media_library_folders f
      WHERE ${where.join(' AND ')} AND f.folder_id <> ALL(${folders.add(selection.exceptFolderIds)}::uuid[])`, folders.list) : { rows: [] };
  return { itemIds: fileRows.rows.map((r) => r.item_id), folderIds: folderRows.rows.map((r) => r.folder_id), from: undefined };
}

/** Folders they can see and all the folders in them: [{ root, folder_id, parent_id, name, created_by, path }], `path` from the root down. */
async function treesOf(client, who, asked) {
  const folderIds = asked.filter((id) => who.reach.seesFolder(id));
  if (folderIds.length === 0) return [];
  const { rows } = await client.query(
    `WITH RECURSIVE tree AS (
       SELECT folder_id AS root, folder_id, parent_id, created_by, ARRAY[name] AS path FROM media_library_folders
        WHERE school = $1 AND folder_id = ANY($2::uuid[]) AND deleted_at IS NULL
       UNION ALL
       SELECT t.root, f.folder_id, f.parent_id, f.created_by, t.path || f.name FROM media_library_folders f JOIN tree t ON f.parent_id = t.folder_id
        WHERE f.deleted_at IS NULL AND cardinality(t.path) < 100)
     SELECT root, folder_id, parent_id, created_by, path FROM tree`, [who.school, folderIds]);
  return rows;
}

/**
 * What a selection comes to: files and folders picked, every file counting those
 * inside the folders, their size, how many the caller can't change, and the
 * moment it was counted (handed back with an action on `all`).
 */
async function summary(who, selection) {
  const { rows: [{ now }] } = await db.query('SELECT clock_timestamp()::text AS now');
  const { itemIds, folderIds } = await resolve(db, who, selection.place ? { ...selection, asOf: now } : selection);
  const inTrash = selection.place?.view === 'trash';
  const tree = inTrash ? [] : await treesOf(db, who, folderIds);
  const { list: args, add } = values(who.school, itemIds, inTrash ? folderIds : tree.map((f) => f.folder_id), who.userId);
  const home = inTrash ? 'i.trash_root' : 'i.folder_id';
  // What they may change; in the trash, what they may erase.
  const may = who.manage ? 'TRUE' : inTrash ? 'i.uploaded_by IS NOT DISTINCT FROM $4' : who.reach.changes(add);
  const { rows: [r] } = await db.query(
    `SELECT count(*) FILTER (WHERE picked)::int AS files, count(*)::int AS all_files, COALESCE(sum(bytes), 0) AS bytes,
            count(*) FILTER (WHERE picked AND NOT may)::int AS others, COALESCE(bool_and(pinned) FILTER (WHERE picked), false) AS all_pinned,
            array_agg(DISTINCT home) FILTER (WHERE NOT mine AND home IS NOT NULL) AS others_in
       FROM (SELECT i.item_id = ANY($2::uuid[]) AS picked, i.size_bytes AS bytes, i.pinned, i.uploaded_by IS NOT DISTINCT FROM $4 AS mine, COALESCE(${may}, FALSE) AS may,
                    ${home} AS home
               FROM media_library_items i
              WHERE i.school = $1 AND i.status = 'ready' AND i.deleted_at IS ${inTrash ? 'NOT ' : ''}NULL
                AND ((i.item_id = ANY($2::uuid[])${selection.place ? '' : ` AND ${who.reach.sees(add)}`}) OR ${home} = ANY($3::uuid[]))) x`, args);
  const othersIn = new Set(r.others_in ?? []);
  const rights = new Map(tree.filter((f) => f.root === f.folder_id).map((f) => [f.root, who.reach.changesFolder(f)]));
  const withOthers = new Set(tree.filter((f) => f.created_by !== who.userId || othersIn.has(f.folder_id)).map((f) => f.root));
  const lockedFolders = [...rights].filter(([root, right]) => right === null || (right === 'added' && withOthers.has(root))).length;
  return {
    files: r.files, folders: inTrash ? folderIds.length : new Set(tree.map((f) => f.root)).size,
    allFiles: r.all_files, bytes: Number(r.bytes),
    lockedFiles: who.manage ? 0 : r.others, lockedFolders, allPinned: r.all_pinned, asOf: now,
  };
}

/** Every file a download of the selection holds, with the folders it sits in: [{ itemId, name, sizeBytes, path }]. */
async function manifest(who, selection) {
  const { itemIds, folderIds } = await resolve(db, who, selection);
  const tree = await treesOf(db, who, folderIds);
  // A folder found inside another picked one goes in once, under the longer path.
  const paths = new Map();
  for (const f of tree) if ((paths.get(f.folder_id)?.length ?? 0) < f.path.length) paths.set(f.folder_id, f.path);
  const { list: args, add } = values(who.school, itemIds, [...paths.keys()]);
  const { rows } = await db.query(
    `SELECT i.item_id, i.file_name, i.size_bytes, i.folder_id FROM media_library_items i
      WHERE i.school = $1 AND ${LIVE} AND ${who.reach.sees(add)} AND (i.item_id = ANY($2::uuid[]) OR i.folder_id = ANY($3::uuid[]))
      ORDER BY i.sorted_at, i.item_id LIMIT ${IDS_MAX + 1}`, args);
  if (rows.length === 0) throw notFound();
  if (rows.length > IDS_MAX) throw new MediaError(400, 'TOO_MANY', `Download at most ${IDS_MAX.toLocaleString('en-CA')} files at a time.`);
  return rows.map((r) => ({ itemId: r.item_id, name: r.file_name, sizeBytes: Number(r.size_bytes), path: paths.get(r.folder_id) ?? [] }));
}

module.exports = { LIVE, RECENT_DAYS, IDS_MAX, readPlace, checkPlace, values, filesIn, foldersIn, readMoment, readSelection, resolve, summary, manifest };
