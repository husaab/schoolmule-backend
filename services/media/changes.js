// services/media/changes.js
//
// Changing what is in the library. Everyone with `media` changes what they
// added; `media.manage` changes anything. A batch is all or nothing, so
// nobody is left guessing which half went through. Folder changes hold one
// lock per school (common.lockTree).

const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const { PERSON_NAME } = require('../../queries/personName');
const items = require('./items');
const { drainSoon } = require('./cleanup');
const { renameFile } = require('./fileRules');
const { readTaken, readOffset } = require('./uploads');
const { MediaError, isUuid, notFound, notYours, schoolZone, lockTree } = require('./common');

const CAPTION_MAX = 500;
const FOLDER_MAX = 120;
const DEPTH_MAX = 20;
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
  if (sets.length) await db.query(`UPDATE media_library_items SET ${sets.join(', ')}, updated_at = NOW() WHERE item_id = $1`, args);
  return (await items.byIds(who, [itemId]))[0];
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

const createFolder = (who, body) => nameSafe(inTransaction(async (client) => {
  const name = readFolderName(body.name);
  const parentId = body.parentId ?? null;
  await lockTree(client, who.school);
  if (parentId) {
    await liveFolder(client, who, parentId);
    if ((await ancestors(client, parentId)).length >= DEPTH_MAX) throw new MediaError(400, 'TOO_DEEP', `Folders can go ${DEPTH_MAX} deep.`);
  }
  const { rows: [row] } = await client.query(
    'INSERT INTO media_library_folders (school, parent_id, name, created_by) VALUES ($1, $2, $3, $4) RETURNING folder_id', [who.school, parentId, name, who.userId]);
  return row.folder_id;
})).then((id) => oneFolder(who, id));

const oneFolder = async (who, folderId) => (await listFolders(who)).find((f) => f.folderId === folderId);

async function moveFolder(client, who, folder, tree, parentId) {
  if (parentId) {
    await liveFolder(client, who, parentId);
    if (tree.some((f) => f.folder_id === parentId)) throw new MediaError(409, 'FOLDER_LOOP', 'A folder can’t go inside itself.');
    if ((await ancestors(client, parentId)).length + Math.max(...tree.map((f) => f.n)) > DEPTH_MAX) throw new MediaError(400, 'TOO_DEEP', `Folders can go ${DEPTH_MAX} deep.`);
  }
  await client.query('UPDATE media_library_folders SET parent_id = $2, updated_at = NOW() WHERE folder_id = $1', [folder.folder_id, parentId]);
}

const updateFolder = (who, folderId, body) => nameSafe(inTransaction(async (client) => {
  await lockTree(client, who.school);
  const folder = await liveFolder(client, who, folderId);
  const tree = await subtree(client, folderId);
  await mayChangeFolder(client, who, folder, tree);
  if (body.name !== undefined) await client.query('UPDATE media_library_folders SET name = $2, updated_at = NOW() WHERE folder_id = $1', [folderId, readFolderName(body.name)]);
  if (body.parentId !== undefined) await moveFolder(client, who, folder, tree, body.parentId);
})).then(() => oneFolder(who, folderId));

// ─── Many at once ───

/** The files named, all of them the caller's to change, or an error for the lot. */
async function changeable(client, who, ids, { trashed = false } = {}) {
  if (ids.length === 0) return [];
  const { rows } = await client.query(
    `SELECT item_id, uploaded_by, deleted_by, folder_id FROM media_library_items
      WHERE school = $1 AND item_id = ANY($2::uuid[]) AND status = 'ready' AND deleted_at IS ${trashed ? 'NOT ' : ''}NULL ORDER BY item_id FOR UPDATE`, [who.school, ids]);
  if (rows.length !== ids.length) throw new MediaError(404, 'NOT_FOUND', plural(ids.length, 'That file has moved or been deleted. Reload the page.', 'Some of those files have been deleted. Reload the page and choose again.'));
  return rows;
}
const allMine = (who, rows, mine = (r) => r.uploaded_by === who.userId) => {
  const others = who.manage ? 0 : rows.filter((r) => !mine(r)).length;
  if (others) {
    throw notYours(rows.length === 1
      ? 'Someone else added this file, so you can’t change it.'
      : `${others} of these ${rows.length} files ${plural(others, 'was', 'were')} added by someone else, so nothing was changed.`);
  }
};

const ACTIONS = {
  async move(client, who, { itemIds, folderIds, toFolderId }) {
    if (toFolderId) await liveFolder(client, who, toFolderId);
    allMine(who, await changeable(client, who, itemIds));
    for (const id of folderIds) {
      const folder = await liveFolder(client, who, id);
      const tree = await subtree(client, id);
      await mayChangeFolder(client, who, folder, tree);
      await moveFolder(client, who, folder, tree, toFolderId);
    }
    await client.query('UPDATE media_library_items SET folder_id = $2, updated_at = NOW() WHERE item_id = ANY($1::uuid[])', [itemIds, toFolderId]);
  },

  async pin(client, who, { itemIds }, pinned = true) {
    allMine(who, await changeable(client, who, itemIds));
    await client.query('UPDATE media_library_items SET pinned = $2, updated_at = NOW() WHERE item_id = ANY($1::uuid[])', [itemIds, pinned]);
  },
  unpin: (client, who, what) => ACTIONS.pin(client, who, what, false),

  async trash(client, who, { itemIds, folderIds }) {
    allMine(who, await changeable(client, who, itemIds));
    await client.query('UPDATE media_library_items SET deleted_at = NOW(), deleted_by = $2, trash_root = NULL WHERE item_id = ANY($1::uuid[])', [itemIds, who.userId]);
    for (const id of folderIds) {
      const folder = await liveFolder(client, who, id);
      const tree = await subtree(client, id);
      await mayChangeFolder(client, who, folder, tree);
      const all = tree.map((f) => f.folder_id);
      await client.query(
        `UPDATE media_library_items SET deleted_at = NOW(), deleted_by = $3, trash_root = $2
          WHERE folder_id = ANY($1::uuid[]) AND status = 'ready' AND deleted_at IS NULL`, [all, id, who.userId]);
      await client.query(
        `UPDATE media_library_folders SET deleted_at = NOW(), deleted_by = $3, trash_root = CASE WHEN folder_id = $2 THEN NULL ELSE $2::uuid END
          WHERE folder_id = ANY($1::uuid[])`, [all, id, who.userId]);
    }
  },

  async restore(client, who, { itemIds, folderIds }) {
    for (const id of folderIds) {
      const folder = await trashedFolder(client, who, id, (f) => f.created_by === who.userId || f.deleted_by === who.userId);
      const { rows: [parent] } = await client.query('SELECT folder_id FROM media_library_folders WHERE folder_id = $1 AND deleted_at IS NULL', [folder.parent_id]);
      const parentId = parent?.folder_id ?? null;
      const name = await freeName(client, who, parentId, folder.name);
      await client.query('UPDATE media_library_folders SET deleted_at = NULL, deleted_by = NULL, parent_id = $2, name = $3, updated_at = NOW() WHERE folder_id = $1', [id, parentId, name]);
      await client.query('UPDATE media_library_folders SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1 AND school = $2', [id, who.school]);
      await client.query('UPDATE media_library_items SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL WHERE trash_root = $1 AND school = $2', [id, who.school]);
    }
    allMine(who, await changeable(client, who, itemIds, { trashed: true }), (r) => r.uploaded_by === who.userId || r.deleted_by === who.userId);
    await client.query(
      `UPDATE media_library_items i SET deleted_at = NULL, deleted_by = NULL, trash_root = NULL, updated_at = NOW(),
              folder_id = (SELECT f.folder_id FROM media_library_folders f WHERE f.folder_id = i.folder_id AND f.deleted_at IS NULL)
        WHERE item_id = ANY($1::uuid[])`, [itemIds]);
  },

  async erase(client, who, { itemIds, folderIds }) {
    allMine(who, await changeable(client, who, itemIds, { trashed: true }));
    await client.query('DELETE FROM media_library_items WHERE item_id = ANY($1::uuid[])', [itemIds]);
    for (const id of folderIds) {
      await trashedFolder(client, who, id, (f) => f.created_by === who.userId);
      if (!who.manage) {
        const { rowCount } = await client.query('SELECT 1 FROM media_library_items WHERE trash_root = $1 AND uploaded_by IS DISTINCT FROM $2 LIMIT 1', [id, who.userId]);
        if (rowCount) throw notYours('Other people’s files are in that folder. Ask someone who manages the library.');
      }
      await client.query('DELETE FROM media_library_items WHERE trash_root = $1 AND school = $2', [id, who.school]);
      await client.query('DELETE FROM media_library_folders WHERE (trash_root = $1 OR folder_id = $1) AND school = $2', [id, who.school]);
    }
  },
};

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

async function act(who, action, what) {
  if (!Object.hasOwn(ACTIONS, action)) throw new MediaError(400, 'BAD_INPUT', 'That isn’t something the library can do.');
  if (what.toFolderId != null && !isUuid(what.toFolderId)) throw notFound('folder');
  await nameSafe(inTransaction(async (client) => {
    await lockTree(client, who.school);
    await ACTIONS[action](client, who, { ...what, toFolderId: what.toFolderId ?? null });
  }));
  if (action === 'erase') void drainSoon();
}

/** Everything in the school's trash, for good (media.manage, checked by the route). */
async function emptyTrash(who) {
  const files = await inTransaction(async (client) => {
    await lockTree(client, who.school);
    const { rowCount } = await client.query('DELETE FROM media_library_items WHERE school = $1 AND deleted_at IS NOT NULL', [who.school]);
    await client.query('DELETE FROM media_library_folders WHERE school = $1 AND deleted_at IS NOT NULL', [who.school]);
    return rowCount;
  });
  void drainSoon();
  return files;
}

module.exports = { updateItem, listFolders, createFolder, updateFolder, act, emptyTrash, DEPTH_MAX };
