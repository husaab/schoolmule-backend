// services/media/changes.js
//
// Changing what is in the library. Everyone with `media` changes what they
// added; `media.manage` changes anything. An action on many does what the
// person may do and says how many were left and why; with nothing it may do, it
// is an error. What changed is written down (media_library_changes), so Undo
// reverses exactly that. Folder changes hold one lock per school
// (common.lockTree).

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { PERSON_NAME } = require('../../queries/personName');
const items = require('./items');
const { drainSoon } = require('./cleanup');
const { renameFile } = require('./fileRules');
const { readTaken, readOffset } = require('./uploads');
const { resolve } = require('./places');
const { MediaError, isUuid, notFound, notYours, schoolZone, lockTree } = require('./common');

const CAPTION_MAX = 500;
const FOLDER_MAX = 120;
const DEPTH_MAX = 20;
const ENSURE_MAX = 1000;
const UNIQUE_VIOLATION = '23505';

const plural = (n, one, many) => (n === 1 ? one : many);
const CONTROL = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g; // eslint-disable-line no-control-regex

const readFolderName = (raw) => {
  const name = String(raw ?? '').replace(CONTROL, '').replace(/\s+/g, ' ').trim();
  if (!name || name.length > FOLDER_MAX) throw new MediaError(400, 'BAD_NAME', `Enter a folder name (up to ${FOLDER_MAX} characters).`);
  return name;
};
const taken = () => new MediaError(409, 'NAME_TAKEN', 'There’s already a folder with that name here.');
const nameSafe = (work) => work.catch((err) => { throw err.code === UNIQUE_VIOLATION && /media_folders_name_key/.test(err.constraint ?? '') ? taken() : err; });

// ─── One file ───

/** { name?, caption?, takenAt?, takenOffset? }: only the fields given change. caption '' and takenAt null clear. */
async function updateItem(who, itemId, body) {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query(
    "SELECT file_name, uploaded_by, created_at FROM media_library_items WHERE item_id = $1 AND school = $2 AND status = 'ready' AND deleted_at IS NULL", [itemId, who.school]);
  if (!row) throw notFound();
  if (row.uploaded_by !== who.userId && !who.manage) throw notYours('Someone else added this file, so you can’t change it.');

  const args = [itemId];
  const sets = [];
  const set = (sql, value) => sets.push(sql.replace('?', `$${args.push(value)}`));
  if (body.name !== undefined) {
    const name = renameFile(row.file_name, body.name);
    if (!name) throw new MediaError(400, 'BAD_NAME', 'Enter a name for the file.');
    set('file_name = ?', name);
  }
  if (body.caption !== undefined) {
    const caption = String(body.caption ?? '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim();
    if (caption.length > CAPTION_MAX) throw new MediaError(400, 'CAPTION_TOO_LONG', `A caption can have up to ${CAPTION_MAX} characters.`);
    set('caption = ?', caption || null);
  }
  if (body.takenAt !== undefined) {
    const at = body.takenAt === null ? null : readTaken(body.takenAt);
    if (body.takenAt !== null && !at) throw new MediaError(400, 'BAD_DATE', 'Enter a real date that isn’t in the future.');
    set('taken_at = ?::timestamp', at);
    set('taken_offset = ?', at ? readOffset(body.takenOffset) : null);
    set('taken_source = ?', at ? 'manual' : null);
    if (at) set('sorted_at = ?::timestamp', at);
    else set('sorted_at = created_at AT TIME ZONE ?', await schoolZone(who.school));
  }
  const changeId = sets.length === 0 ? null : await inTransaction(async (client) => {
    await client.query(`UPDATE media_library_items SET ${sets.join(', ')}, updated_at = NOW() WHERE item_id = $1`, args);
    const { rows: [now] } = await client.query('SELECT file_name FROM media_library_items WHERE item_id = $1', [itemId]);
    return now.file_name === row.file_name ? null : writeDown(client, who, 'rename', { itemIds: [itemId], oldName: row.file_name, newName: now.file_name });
  });
  return { ...(await items.byIds(who, [itemId]))[0], changeId };
}

/** Keeps how it was, for Undo. @returns the change's id */
async function writeDown(client, who, action, { itemIds = [], itemFolders = [], folderIds = [], folderParents = [], toFolder = null, madeFolder = null, oldName = null, newName = null }) {
  const { rows: [{ change_id: id }] } = await client.query(
    `INSERT INTO media_library_changes (school, user_id, action, item_ids, item_folders, folder_ids, folder_parents, to_folder, made_folder, old_name, new_name)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING change_id`,
    [who.school, who.userId, action, itemIds, itemFolders, folderIds, folderParents, toFolder, madeFolder, oldName, newName]);
  return id;
}

// ─── Folders ───

const toFolder = (r, who) => ({
  folderId: r.folder_id, parentId: r.parent_id, name: r.name, createdBy: { userId: r.created_by, name: r.person || 'Former staff member' }, mine: r.created_by === who.userId,
});

async function listFolders(who) {
  const { rows } = await db.query(
    `SELECT f.folder_id, f.parent_id, f.name, f.created_by, ${PERSON_NAME('u')} AS person
       FROM media_library_folders f LEFT JOIN users u ON u.user_id = f.created_by
      WHERE f.school = $1 AND f.deleted_at IS NULL ORDER BY lower(f.name), f.folder_id`, [who.school]);
  return rows.map((r) => toFolder(r, who));
}

const liveFolder = async (client, who, folderId) => {
  if (!isUuid(folderId)) throw notFound('folder');
  const { rows: [row] } = await client.query('SELECT * FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [folderId, who.school]);
  if (!row) throw notFound('folder');
  return row;
};

/** A folder's own path from the top, itself last. */
const ancestors = async (client, folderId) => (await client.query(
  `WITH RECURSIVE up AS (
     SELECT folder_id, parent_id, 1 AS n FROM media_library_folders WHERE folder_id = $1
     UNION ALL SELECT f.folder_id, f.parent_id, up.n + 1 FROM media_library_folders f JOIN up ON f.folder_id = up.parent_id WHERE up.n < 100)
   SELECT folder_id FROM up`, [folderId])).rows.map((r) => r.folder_id);

/** A folder and every folder under it, live ones only: [{ folder_id, n }]. */
const subtree = async (client, folderId) => (await client.query(
  `WITH RECURSIVE down AS (
     SELECT folder_id, 1 AS n FROM media_library_folders WHERE folder_id = $1
     UNION ALL SELECT f.folder_id, down.n + 1 FROM media_library_folders f JOIN down ON f.parent_id = down.folder_id WHERE f.deleted_at IS NULL AND down.n < 100)
   SELECT folder_id, n FROM down`, [folderId])).rows;

/** Its creator may change a folder while everything inside is theirs; otherwise it takes media.manage. */
async function mayChangeFolder(client, who, folder, tree) {
  if (who.manage) return;
  if (folder.created_by !== who.userId) throw notYours(`Someone else made the folder “${folder.name}”, so you can’t change it.`);
  const ids = tree.map((f) => f.folder_id);
  const { rows: [{ others }] } = await client.query(
    `SELECT EXISTS (SELECT 1 FROM media_library_items WHERE folder_id = ANY($1::uuid[]) AND deleted_at IS NULL AND uploaded_by IS DISTINCT FROM $2)
         OR EXISTS (SELECT 1 FROM media_library_folders WHERE folder_id = ANY($1::uuid[]) AND created_by IS DISTINCT FROM $2) AS others`, [ids, who.userId]);
  if (others) throw new MediaError(403, 'FOLDER_HAS_OTHERS', `Other people have added to “${folder.name}”. Ask someone who manages the library.`);
}

async function insertFolder(client, who, rawName, parentId) {
  const name = readFolderName(rawName);
  if (parentId) {
    await liveFolder(client, who, parentId);
    if ((await ancestors(client, parentId)).length >= DEPTH_MAX) throw new MediaError(400, 'TOO_DEEP', `Folders can go ${DEPTH_MAX} deep.`);
  }
  await nameFree(client, who, parentId, name);
  const { rows: [row] } = await client.query(
    'INSERT INTO media_library_folders (school, parent_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING folder_id', [who.school, parentId, name, who.userId]);
  return row.folder_id;
}

/** Asked before writing: a clash inside a batch leaves that one folder, not the whole batch. The tree is locked meanwhile. */
async function nameFree(client, who, parentId, name, except = null) {
  const { rowCount } = await client.query(
    `SELECT 1 FROM media_library_folders WHERE school = $1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND lower(name) = lower($3)
        AND deleted_at IS NULL AND folder_id IS DISTINCT FROM $4::uuid`, [who.school, parentId, name, except]);
  if (rowCount) throw taken();
}

const createFolder = (who, body) => nameSafe(inTransaction(async (client) => {
  await lockTree(client, who.school);
  return insertFolder(client, who, body.name, body.parentId ?? null);
})).then((id) => oneFolder(who, id));

/**
 * The folders of a folder being uploaded, made where they aren't there yet:
 * `paths` are lists of names ([["Trip"], ["Trip", "Day 1"]]). Answers the id of
 * each, in the same order. Asking again answers the same.
 */
async function ensureFolders(who, body) {
  const paths = body?.paths;
  const parentId = body?.parentId ?? null;
  const good = Array.isArray(paths) && paths.length > 0 && paths.length <= ENSURE_MAX
    && paths.every((p) => Array.isArray(p) && p.length > 0 && p.length <= DEPTH_MAX && p.every((n) => typeof n === 'string'));
  if (!good) throw new MediaError(400, 'BAD_INPUT', `That folder has too many folders inside it (${ENSURE_MAX} at most, ${DEPTH_MAX} deep).`);
  return nameSafe(inTransaction(async (client) => {
    await lockTree(client, who.school);
    if (parentId) await liveFolder(client, who, parentId);
    const known = new Map();
    const at = async (parent, raw) => {
      const name = readFolderName(raw);
      const key = `${parent}/${name.toLowerCase()}`;
      if (!known.has(key)) {
        const { rows: [there] } = await client.query(
          'SELECT folder_id FROM media_library_folders WHERE school = $1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND lower(name) = lower($3) AND deleted_at IS NULL',
          [who.school, parent, name]);
        known.set(key, there?.folder_id ?? await insertFolder(client, who, name, parent));
      }
      return known.get(key);
    };
    const ids = [];
    for (const path of paths) {
      let parent = parentId;
      for (const name of path) parent = await at(parent, name);
      ids.push(parent);
    }
    return { folderIds: ids };
  }));
}

const oneFolder = async (who, folderId) => (await listFolders(who)).find((f) => f.folderId === folderId);

async function moveFolder(client, who, folder, tree, parentId) {
  if (parentId) {
    await liveFolder(client, who, parentId);
    if (tree.some((f) => f.folder_id === parentId)) throw new MediaError(409, 'FOLDER_LOOP', 'A folder can’t go inside itself.');
    if ((await ancestors(client, parentId)).length + Math.max(...tree.map((f) => f.n)) > DEPTH_MAX) throw new MediaError(400, 'TOO_DEEP', `Folders can go ${DEPTH_MAX} deep.`);
  }
  await nameFree(client, who, parentId, folder.name, folder.folder_id);
  await client.query('UPDATE media_library_folders SET parent_id = $2, placed_at = clock_timestamp(), updated_at = NOW() WHERE folder_id = $1', [folder.folder_id, parentId]);
}

const updateFolder = (who, folderId, body) => nameSafe(inTransaction(async (client) => {
  await lockTree(client, who.school);
  const folder = await liveFolder(client, who, folderId);
  const tree = await subtree(client, folderId);
  await mayChangeFolder(client, who, folder, tree);
  const name = body.name === undefined ? folder.name : readFolderName(body.name);
  if (name !== folder.name) await client.query('UPDATE media_library_folders SET name = $2, updated_at = NOW() WHERE folder_id = $1', [folderId, name]);
  if (body.parentId !== undefined) await moveFolder(client, who, { ...folder, name }, tree, body.parentId);
  return name === folder.name ? null : writeDown(client, who, 'rename', { folderIds: [folderId], oldName: folder.name, newName: name });
})).then(async (changeId) => ({ ...await oneFolder(who, folderId), changeId }));

// ─── Many at once ───
//
// Every action first settles its set of ids (places.resolve), then takes the
// folders, then the files. Files inside a picked folder travel with it.

const MANY_LEFT = {
  NOT_YOURS: 'someone else added them',
  FOLDER_HAS_OTHERS: 'other people have added to them',
  NAME_TAKEN: 'a folder with that name is already there',
  FOLDER_LOOP: 'a folder can’t go inside itself',
  TOO_DEEP: `folders can go ${DEPTH_MAX} deep`,
};

/** Runs `work` for each folder. One that is refused is left; one that is gone is counted; anything else stops everything. */
async function eachFolder(ids, work) {
  const out = { done: [], left: 0, gone: 0, error: null };
  for (const id of ids) {
    try {
      await work(id);
      out.done.push(id);
    } catch (err) {
      if (!(err instanceof MediaError)) throw err;
      if (err.status === 404) out.gone += 1;
      else out.left += 1;
      out.error ??= err;
    }
  }
  return out;
}

/** Live folders with everything under them, the biggest first, so a folder comes before one inside it. */
async function withTrees(client, who, ids) {
  const trees = [];
  for (const id of ids) {
    const { rows: [folder] } = await client.query('SELECT * FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [id, who.school]);
    trees.push([id, { folder, tree: folder ? await subtree(client, id) : [] }]);
  }
  return new Map(trees.sort((a, b) => b[1].tree.length - a[1].tree.length));
}

/** The folders of a move or a delete: `work(folder, tree)` for each, except those that travel inside another one that went. */
async function takeFolders(client, who, ids, work) {
  const trees = await withTrees(client, who, ids);
  const travelling = new Set();
  const out = await eachFolder([...trees.keys()], async (id) => {
    if (travelling.has(id)) return;
    const { folder, tree } = trees.get(id);
    if (!folder) throw notFound('folder');
    await mayChangeFolder(client, who, folder, tree);
    await work(folder, tree);
    tree.forEach((f) => travelling.add(f.folder_id));
  });
  return { ...out, travelling, trees };
}

/** The files named, locked: the rows this person may change, and how many are someone else's, gone, or go along inside a folder. */
async function takeFiles(client, who, { itemIds, from }, { trashed = false, travelling = new Set(), mine = (r) => r.uploaded_by === who.userId } = {}) {
  if (itemIds.length === 0) return { rows: [], left: 0, gone: 0, along: 0 };
  const { rows } = await client.query(
    `SELECT item_id, uploaded_by, deleted_by, folder_id, pinned, deleted_at FROM media_library_items
      WHERE school = $1 AND item_id = ANY($2::uuid[]) AND status = 'ready' ORDER BY item_id FOR UPDATE`, [who.school, itemIds]);
  const along = rows.filter((r) => travelling.has(r.folder_id));
  const here = rows.filter((r) => !travelling.has(r.folder_id) && Boolean(r.deleted_at) === trashed && (trashed || from === undefined || r.folder_id === from));
  const may = here.filter((r) => who.manage || mine(r));
  return { rows: may, left: here.length - may.length, gone: itemIds.length - here.length - along.length, along: along.length };
}

/** What the action came to; an error when it came to nothing. */
function settle(files, folders, changeId = null, extra = {}) {
  const done = { files: files.rows.length + files.along, folders: folders.done.length };
  const left = { files: files.left, folders: folders.left };
  const gone = files.gone + folders.gone;
  if (done.files + done.folders === 0) {
    if (files.left + folders.left + gone === 0) throw new MediaError(404, 'NOT_FOUND', 'There’s nothing here any more.');
    if (files.left === 0 && folders.error && (folders.left || files.gone === 0)) throw folders.error;
    if (files.left) throw notYours(files.left === 1 ? 'Someone else added this file, so you can’t change it.' : 'Someone else added these files, so you can’t change them.');
    throw new MediaError(404, 'NOT_FOUND', gone === 1 ? 'Someone has moved or deleted that file.' : 'Someone has moved or deleted those files.');
  }
  const why = files.left ? MANY_LEFT.NOT_YOURS : folders.left ? MANY_LEFT[folders.error.code] ?? 'they can’t be changed' : null;
  return { changeId, ...done, left, why, gone, ...extra };
}

const NO_FOLDERS = { done: [], left: 0, gone: 0, error: null };

const ACTIONS = {
  /** `newFolder` makes the folder and moves into it, in one step. */
  async move(client, who, what, { toFolderId, newFolder }) {
    const made = newFolder ? await insertFolder(client, who, newFolder.name, newFolder.parentId ?? null) : null;
    const to = made ?? toFolderId;
    if (to && !made) await liveFolder(client, who, to);
    const before = [];
    const folders = await takeFolders(client, who, what.folderIds, async (folder, tree) => {
      if (folder.parent_id === to) return;
      await moveFolder(client, who, folder, tree, to);
      before.push(folder);
    });
    const files = await takeFiles(client, who, what, { travelling: folders.travelling });
    const moving = files.rows.filter((r) => r.folder_id !== to);
    await client.query('UPDATE media_library_items SET folder_id = $2, placed_at = clock_timestamp(), updated_at = NOW() WHERE item_id = ANY($1::uuid[])', [moving.map((r) => r.item_id), to]);
    const result = settle(files, folders, null, { toFolderId: to });
    if (moving.length + before.length) {
      result.changeId = await writeDown(client, who, 'move', {
        itemIds: moving.map((r) => r.item_id), itemFolders: moving.map((r) => r.folder_id),
        folderIds: before.map((f) => f.folder_id), folderParents: before.map((f) => f.parent_id), toFolder: to, madeFolder: made,
      });
    }
    return result;
  },

  async pin(client, who, what, _to, pinned = true) {
    const files = await takeFiles(client, who, what);
    const ids = files.rows.filter((r) => r.pinned !== pinned).map((r) => r.item_id);
    await client.query('UPDATE media_library_items SET pinned = $2, updated_at = NOW() WHERE item_id = ANY($1::uuid[])', [ids, pinned]);
    const result = settle(files, NO_FOLDERS);
    if (ids.length) result.changeId = await writeDown(client, who, pinned ? 'pin' : 'unpin', { itemIds: ids });
    return result;
  },
  unpin: (client, who, what, to) => ACTIONS.pin(client, who, what, to, false),

  async trash(client, who, what) {
    const roots = [];
    const folders = await takeFolders(client, who, what.folderIds, async (folder, tree) => {
      const all = tree.map((f) => f.folder_id);
      await client.query(
        `UPDATE media_library_items SET deleted_at = NOW(), deleted_by = $3, trash_root = $2
          WHERE folder_id = ANY($1::uuid[]) AND status = 'ready' AND deleted_at IS NULL`, [all, folder.folder_id, who.userId]);
      await client.query(
        `UPDATE media_library_folders SET deleted_at = NOW(), deleted_by = $3, trash_root = CASE WHEN folder_id = $2 THEN NULL ELSE $2::uuid END
          WHERE folder_id = ANY($1::uuid[])`, [all, folder.folder_id, who.userId]);
      roots.push(folder.folder_id);
    });
    const files = await takeFiles(client, who, what, { travelling: folders.travelling });
    const ids = files.rows.map((r) => r.item_id);
    await client.query('UPDATE media_library_items SET deleted_at = NOW(), deleted_by = $2, trash_root = NULL WHERE item_id = ANY($1::uuid[])', [ids, who.userId]);
    const result = settle(files, folders);
    result.changeId = await writeDown(client, who, 'trash', { itemIds: ids, folderIds: roots });
    return result;
  },

  async restore(client, who, what) {
    const folders = await eachFolder(what.folderIds, async (id) => restoreFolder(client, who, await trashedFolder(client, who, id, (f) => f.created_by === who.userId || f.deleted_by === who.userId)));
    const files = await takeFiles(client, who, what, { trashed: true, mine: (r) => r.uploaded_by === who.userId || r.deleted_by === who.userId });
    await restoreFiles(client, files.rows.map((r) => r.item_id));
    return settle(files, folders);
  },

  async erase(client, who, what) {
    let inside = 0;
    const folders = await eachFolder(what.folderIds, async (id) => {
      await trashedFolder(client, who, id, (f) => f.created_by === who.userId);
      if (!who.manage) {
        const { rowCount } = await client.query('SELECT 1 FROM media_library_items WHERE trash_root = $1 AND uploaded_by IS DISTINCT FROM $2 LIMIT 1', [id, who.userId]);
        if (rowCount) throw notYours('Other people’s files are in that folder. Ask someone who manages the library.');
      }
      inside += (await client.query('DELETE FROM media_library_items WHERE trash_root = $1 AND school = $2', [id, who.school])).rowCount;
      await client.query('DELETE FROM media_library_folders WHERE (trash_root = $1 OR folder_id = $1) AND school = $2', [id, who.school]);
    });
    const files = await takeFiles(client, who, what, { trashed: true });
    await client.query('DELETE FROM media_library_items WHERE item_id = ANY($1::uuid[])', [files.rows.map((r) => r.item_id)]);
    return settle(files, folders, null, { inside });
  },
};

const restoreFiles = (client, ids) => client.query(
  `UPDATE media_library_items i SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL, placed_at = clock_timestamp(), updated_at = NOW(),
          -- Its folder is gone: to the top level.
          folder_id = (SELECT f.folder_id FROM media_library_folders f WHERE f.folder_id = i.folder_id AND f.deleted_at IS NULL)
    WHERE item_id = ANY($1::uuid[])`, [ids]);

/** A folder back out of the trash with what went in with it; to the top level when its own place is gone. */
async function restoreFolder(client, who, folder) {
  const { rows: [parent] } = await client.query('SELECT folder_id FROM media_library_folders WHERE folder_id = $1 AND deleted_at IS NULL', [folder.parent_id]);
  const parentId = parent?.folder_id ?? null;
  const name = await freeName(client, who, parentId, folder.name);
  await client.query('UPDATE media_library_folders SET deleted_at = NULL, deleted_by = NULL, parent_id = $2, name = $3, placed_at = clock_timestamp(), updated_at = NOW() WHERE folder_id = $1', [folder.folder_id, parentId, name]);
  await client.query('UPDATE media_library_folders SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1 AND school = $2', [folder.folder_id, who.school]);
  await client.query('UPDATE media_library_items SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1 AND school = $2', [folder.folder_id, who.school]);
}

async function trashedFolder(client, who, folderId, mine) {
  const { rows: [folder] } = await client.query(
    'SELECT * FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NOT NULL AND trash_root IS NULL', [folderId, who.school]);
  if (!folder) throw notFound('folder');
  if (!who.manage && !mine(folder)) throw notYours('Someone else’s folder: ask someone who manages the library.');
  return folder;
}

/** The folder's name, or "Name (2)" when another took its place meanwhile. */
async function freeName(client, who, parentId, name) {
  const { rows } = await client.query('SELECT lower(name) AS name FROM media_library_folders WHERE school = $1 AND parent_id IS NOT DISTINCT FROM $2::uuid AND deleted_at IS NULL', [who.school, parentId]);
  const used = new Set(rows.map((r) => r.name));
  let free = name;
  for (let n = 2; used.has(free.toLowerCase()); n += 1) free = `${name.slice(0, FOLDER_MAX - 6)} (${n})`;
  return free;
}

/**
 * One action on a selection (places.readSelection), all in one step.
 * @returns {{ changeId, files, folders, left: { files, folders }, why, gone, toFolderId?, inside? }}
 */
async function act(who, action, selection, { toFolderId = null, newFolder = null } = {}) {
  if (!Object.hasOwn(ACTIONS, action)) throw new MediaError(400, 'BAD_INPUT', 'That isn’t something the library can do.');
  if (toFolderId !== null && !isUuid(toFolderId)) throw notFound('folder');
  if ((action === 'restore' || action === 'erase') !== (selection.place?.view === 'trash') && selection.place) throw new MediaError(400, 'BAD_INPUT', 'That isn’t something the library can do here.');
  const result = await nameSafe(inTransaction(async (client) => {
    await lockTree(client, who.school);
    return ACTIONS[action](client, who, await resolve(client, who, selection), { toFolderId, newFolder });
  }));
  if (action === 'erase') void drainSoon();
  return result;
}

// ─── Undo ───

const UNDO = {
  async move(client, who, c) {
    const folders = await eachFolder(c.folder_ids, async (id) => {
      const folder = await liveFolder(client, who, id);
      const was = c.folder_parents[c.folder_ids.indexOf(id)];
      if (folder.parent_id !== c.to_folder) throw new MediaError(409, 'CHANGED', 'moved');
      const tree = await subtree(client, id);
      await mayChangeFolder(client, who, folder, tree);
      await moveFolder(client, who, folder, tree, was);
    });
    const { rowCount: files } = await client.query(
      `UPDATE media_library_items i SET folder_id = b.was, placed_at = clock_timestamp(), updated_at = NOW()
         FROM unnest($1::uuid[], $2::uuid[]) AS b(id, was)
        WHERE i.item_id = b.id AND i.school = $3 AND i.status = 'ready' AND i.deleted_at IS NULL AND i.folder_id IS NOT DISTINCT FROM $4::uuid
          AND ($5 OR i.uploaded_by = $6)
          AND (b.was IS NULL OR EXISTS (SELECT 1 FROM media_library_folders f WHERE f.folder_id = b.was AND f.deleted_at IS NULL))`,
      [c.item_ids, c.item_folders, who.school, c.to_folder, who.manage, who.userId]);
    if (c.made_folder) {
      // The folder made for it goes too, unless something else has come into it.
      await client.query(
        `DELETE FROM media_library_folders d WHERE d.folder_id = $1 AND d.school = $2
            AND NOT EXISTS (SELECT 1 FROM media_library_items WHERE folder_id = $1) AND NOT EXISTS (SELECT 1 FROM media_library_folders WHERE parent_id = $1)`, [c.made_folder, who.school]);
    }
    return { files, folders: folders.done.length };
  },

  async pin(client, who, c) {
    const { rowCount: files } = await client.query(
      `UPDATE media_library_items SET pinned = NOT pinned, updated_at = NOW()
        WHERE item_id = ANY($1::uuid[]) AND school = $2 AND status = 'ready' AND deleted_at IS NULL AND pinned = $3 AND ($4 OR uploaded_by = $5)`,
      [c.item_ids, who.school, c.action === 'pin', who.manage, who.userId]);
    return { files, folders: 0 };
  },
  unpin: (client, who, c) => UNDO.pin(client, who, c),

  async trash(client, who, c) {
    // By this very delete: one restored and deleted again since isn't ours to bring back.
    const mine = 'deleted_at = (SELECT created_at FROM media_library_changes WHERE change_id = $2) AND trash_root IS NULL AND school = $3';
    const { rows: still } = await client.query(`SELECT * FROM media_library_folders WHERE folder_id = ANY($1::uuid[]) AND ${mine}`, [c.folder_ids, c.change_id, who.school]);
    for (const folder of still) await restoreFolder(client, who, folder);
    const { rows } = await client.query(`SELECT item_id FROM media_library_items WHERE item_id = ANY($1::uuid[]) AND ${mine} FOR UPDATE`, [c.item_ids, c.change_id, who.school]);
    await restoreFiles(client, rows.map((r) => r.item_id));
    return { files: rows.length, folders: still.length };
  },

  async rename(client, who, c) {
    if (c.item_ids.length) {
      const { rowCount: files } = await client.query(
        `UPDATE media_library_items SET file_name = $2, updated_at = NOW()
          WHERE item_id = $1 AND school = $3 AND status = 'ready' AND deleted_at IS NULL AND file_name = $4 AND ($5 OR uploaded_by = $6)`,
        [c.item_ids[0], c.old_name, who.school, c.new_name, who.manage, who.userId]);
      return { files, folders: 0 };
    }
    const folders = await eachFolder(c.folder_ids, async (id) => {
      const folder = await liveFolder(client, who, id);
      if (folder.name !== c.new_name) throw new MediaError(409, 'CHANGED', 'renamed');
      await mayChangeFolder(client, who, folder, await subtree(client, id));
      await nameFree(client, who, folder.parent_id, c.old_name, id);
      await client.query('UPDATE media_library_folders SET name = $2, updated_at = NOW() WHERE folder_id = $1', [id, c.old_name]);
    });
    return { files: 0, folders: folders.done.length };
  },
};

/**
 * Puts back exactly what one change of the caller's own did. Whatever someone
 * has changed since stays as it is and is counted in `left`. Once only.
 */
async function undo(who, changeId) {
  if (!isUuid(changeId)) throw new MediaError(404, 'NOT_FOUND', 'That can’t be undone any more.');
  return nameSafe(inTransaction(async (client) => {
    await lockTree(client, who.school);
    const { rows: [c] } = await client.query('SELECT * FROM media_library_changes WHERE change_id = $1 AND school = $2 AND user_id = $3 FOR UPDATE', [changeId, who.school, who.userId]);
    if (!c) throw new MediaError(404, 'NOT_FOUND', 'That can’t be undone any more.');
    if (c.undone_at) throw new MediaError(409, 'ALREADY_UNDONE', 'That was already undone.');
    const done = await UNDO[c.action](client, who, c);
    const left = c.item_ids.length + c.folder_ids.length - done.files - done.folders;
    if (done.files + done.folders === 0) throw new MediaError(409, 'CHANGED_SINCE', 'Someone has changed this since, so it can’t be undone.');
    await client.query('UPDATE media_library_changes SET undone_at = NOW() WHERE change_id = $1', [changeId]);
    return { ...done, left };
  }));
}

/** Everything in the school's trash as it was at `asOf`, for good (media.manage, checked by the route). */
async function emptyTrash(who, asOf = null) {
  const files = await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const { rowCount } = await client.query('DELETE FROM media_library_items WHERE school = $1 AND deleted_at <= COALESCE($2::timestamptz, NOW())', [who.school, asOf]);
    await client.query('DELETE FROM media_library_folders WHERE school = $1 AND deleted_at <= COALESCE($2::timestamptz, NOW())', [who.school, asOf]);
    return rowCount;
  });
  void drainSoon();
  return files;
}

module.exports = { updateItem, listFolders, createFolder, ensureFolders, updateFolder, act, undo, emptyTrash, DEPTH_MAX };
