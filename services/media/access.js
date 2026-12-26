// services/media/access.js
//
// Who may see and do what in the Media Library. The one place it is decided:
// every list, count, search, action, link and Undo asks a Reach.
//
//   manage   (media.manage) everything in the school's library
//   own      (media) what they added themselves, and everything inside a
//            folder they made
//   shares   a folder (with all that is in it, now and later) or a file, to
//            them by name, to all staff, or through a link they opened. The
//            highest level from any share wins.
//
// Someone without `media` who adds to a folder shared with them may change
// what they added there, for as long as they may add to it; it isn't theirs to
// share or to take elsewhere.
//
// `who` is { school, userId, manage, own, reach }. A write reads the reach
// again after it holds the tree's lock (`fresh`), so a share taken away a
// moment ago counts.

const { createHash } = require('crypto');
const db = require('../../config/database');

const LEVEL = { view: 1, add: 2, edit: 3 };
const LEVEL_NAME = ['', 'view', 'add', 'edit'];

const FOLDERS = `
  WITH RECURSIVE given AS (
    SELECT folder_id, 3 AS level FROM media_library_folders WHERE school = $1 AND created_by = $2 AND $3
    UNION
    SELECT folder_id, level::int FROM media_library_shares WHERE school = $1 AND folder_id IS NOT NULL AND (user_id = $2 OR user_id IS NULL)
  ), down AS (
    SELECT folder_id, level FROM given
    UNION
    SELECT f.folder_id, d.level FROM media_library_folders f JOIN down d ON f.parent_id = d.folder_id AND f.school = $1
  )
  SELECT f.folder_id, f.parent_id, f.deleted_at IS NULL AS live, max(d.level) AS level
    FROM down d JOIN media_library_folders f USING (folder_id) GROUP BY f.folder_id`;
const ITEMS = `
  SELECT s.item_id, max(s.level) AS level, bool_or(i.deleted_at IS NULL) AS live
    FROM media_library_shares s JOIN media_library_items i ON i.item_id = s.item_id AND i.school = $1 AND i.status = 'ready'
   WHERE s.school = $1 AND (s.user_id = $2 OR s.user_id IS NULL) GROUP BY s.item_id`;

class Reach {
  constructor(who, folders = [], items = []) {
    this.userId = who.userId;
    this.manage = who.manage;
    this.own = who.own;
    this.folders = new Map(folders.map((f) => [f.folder_id, f]));
    this.items = new Map(items.map((i) => [i.item_id, i]));
    this.folderIds = [...this.folders.keys()];
    this.itemIds = [...this.items.keys()];
  }

  /** Whether there is a Media Library for them at all. */
  get any() {
    return this.manage || this.own || [...this.folders.values(), ...this.items.values()].some((x) => x.live);
  }

  /** Changes whenever what they may reach does. */
  get stamp() {
    if (this.manage) return 'all';
    const parts = [...this.folders].map(([id, f]) => `${id}${f.level}${f.parent_id}${f.live}`).concat([...this.items].map(([id, i]) => `${id}${i.level}${i.live}`));
    return createHash('sha1').update(`${this.own}|${parts.sort().join()}`).digest('base64url').slice(0, 12);
  }

  // ─── As SQL, on a file `i` or a folder `f` ───

  /** Files they may see and download. */
  sees(add) {
    if (this.manage) return 'TRUE';
    const shared = `i.folder_id = ANY(${add(this.folderIds)}::uuid[]) OR i.item_id = ANY(${add(this.itemIds)}::uuid[])`;
    return this.own ? `(i.uploaded_by = ${add(this.userId)} OR ${shared})` : `(${shared})`;
  }

  /** Files they may rename, caption, pin and delete. */
  changes(add) {
    if (this.manage) return 'TRUE';
    const at = (level, map) => `${add([...map].filter(([, x]) => x.level >= level).map(([id]) => id))}::uuid[]`;
    const me = add(this.userId);
    return `(i.folder_id = ANY(${at(LEVEL.edit, this.folders)}) OR i.item_id = ANY(${at(LEVEL.edit, this.items)})
      OR (i.uploaded_by = ${me} ${this.own ? '' : `AND i.folder_id = ANY(${at(LEVEL.add, this.folders)})`}))`;
  }

  /** Files whose folder they can't see stand at their own top level. */
  atTop(add) {
    if (this.manage) return 'i.folder_id IS NULL';
    if (!this.own) return 'FALSE';
    return `(i.uploaded_by = ${add(this.userId)} AND (i.folder_id IS NULL OR i.folder_id <> ALL(${add(this.folderIds)}::uuid[])))`;
  }

  seesFolders(add) {
    return this.manage ? 'TRUE' : `f.folder_id = ANY(${add(this.folderIds)}::uuid[])`;
  }

  foldersAtTop(add) {
    if (this.manage) return 'f.parent_id IS NULL';
    if (!this.own) return 'FALSE';
    const ids = add(this.folderIds);
    return `(f.created_by = ${add(this.userId)} AND (f.parent_id IS NULL OR f.parent_id <> ALL(${ids}::uuid[])))`;
  }

  /** In the trash: what they own, and what they added or deleted where they still have access. */
  trashedFiles(add) {
    if (this.manage) return 'i.trash_root IS NULL';
    const me = add(this.userId);
    const near = `((i.uploaded_by = ${me} OR i.deleted_by = ${me}) AND ${this.sees(add)})`;
    // Theirs, but it went inside someone else's folder: that folder isn't in their trash, so the file is.
    return `${near} AND (i.trash_root IS NULL OR (i.uploaded_by = ${me} AND NOT EXISTS (
      SELECT 1 FROM media_library_folders f WHERE f.folder_id = i.trash_root AND ${this.trashedFolders(add)})))`;
  }

  trashedFolders(add) {
    if (this.manage) return 'f.trash_root IS NULL';
    const me = add(this.userId);
    return `(f.trash_root IS NULL AND (f.created_by = ${me} OR f.deleted_by = ${me}) AND ${this.seesFolders(add)})`;
  }

  // ─── About one row ───

  owns(userId) {
    return this.manage || (this.own && userId === this.userId);
  }

  seesFolder(folderId) {
    return this.manage || this.folders.has(folderId);
  }

  levelIn(folderId) {
    if (this.manage) return LEVEL.edit;
    return folderId === null ? (this.own ? LEVEL.edit : 0) : this.folders.get(folderId)?.level ?? 0;
  }

  /** Upload to it, make folders in it, move things into it. Null is the top level. */
  mayAdd(folderId) {
    return this.levelIn(folderId) >= LEVEL.add;
  }

  seesItem(row) {
    return this.owns(row.uploaded_by) || this.seesFolder(row.folder_id) || this.items.has(row.item_id);
  }

  mayChange(row) {
    return this.owns(row.uploaded_by) || (this.folders.get(row.folder_id)?.level ?? 0) >= LEVEL.edit || (this.items.get(row.item_id)?.level ?? 0) >= LEVEL.edit
      || (row.uploaded_by === this.userId && (this.folders.get(row.folder_id)?.level ?? 0) >= LEVEL.add);
  }

  /** 'all': the folder and whatever is in it. 'added': only while all of it is theirs. Null: not at all. */
  changesFolder(row) {
    if (this.owns(row.created_by)) return 'all';
    const above = this.folders.get(row.parent_id)?.level ?? 0;
    if (above >= LEVEL.edit) return 'all';
    return row.created_by === this.userId && above >= LEVEL.add ? 'added' : null;
  }

  /** Only what is theirs to give. */
  mayShare(ownerId) {
    return this.owns(ownerId);
  }

  /** The folder as they know it: null when they can't see it. */
  shown(folderId) {
    return folderId !== null && this.seesFolder(folderId) ? folderId : null;
  }

  /** The highest folder they can see above this one, itself included. */
  topOf(folderId) {
    let at = this.shown(folderId);
    for (let n = 0; at !== null && n < 100; n += 1) {
      const up = this.shown(this.folders.get(at)?.parent_id ?? null);
      if (up === null) return at;
      at = up;
    }
    return at;
  }

  /** What isn't theirs may be moved about only inside the folder it was shared in: taking it elsewhere would be sharing it. */
  mayTake(ownerId, from, to) {
    return this.owns(ownerId) || (to !== null && this.topOf(from) !== null && this.topOf(from) === this.topOf(to));
  }
}

async function reachOf(who, client = db) {
  if (who.manage) return new Reach(who);
  // One after the other: a transaction has one connection.
  const { rows: folders } = await client.query(FOLDERS, [who.school, who.userId, who.own]);
  const { rows: items } = await client.query(ITEMS, [who.school, who.userId]);
  return new Reach(who, folders, items);
}

const fresh = async (client, who) => ({ ...who, reach: await reachOf(who, client) });

module.exports = { LEVEL, LEVEL_NAME, reachOf, fresh };
