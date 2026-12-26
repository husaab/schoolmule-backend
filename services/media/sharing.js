// services/media/sharing.js
//
// Giving access and taking it away: the Share window, links, Shared with me,
// and who a move lets in or shuts out. What a share allows is access.js's to
// say; here is who has one.

const { createHash } = require('crypto');
const db = require('../../config/database');
const logger = require('../../logger');
const perms = require('../../config/permissions');
const { inTransaction } = require('../../utils/transaction');
const { PERSON_NAME } = require('../../queries/personName');
const { withPhotoUrls } = require('../profile/photos');
const { LEVEL, LEVEL_NAME, fresh } = require('./access');
const { LIVE, resolve } = require('./places');
const shareEmail = require('./shareEmail');
const { itemStates } = require('./albumRules');
const { MediaError, isUuid, readIds, notFound, notYours, lockTree } = require('./common');

const EVERYONE = '*';
const PEOPLE_MAX = 200;
/** Rows one share may write: more than this belongs in a folder. */
const ROWS_MAX = 50_000;
const MESSAGE_MAX = 500;
const NAMES = 3;

// ─── Who is who ───

/** The staff something can be shared with: active accounts, and whether each sees the library anyway. */
async function staffOf(client, school) {
  const { rows } = await client.query(
    `SELECT u.user_id, ${PERSON_NAME('u')} AS name, u.photo_path, u.role::text AS role, u.email,
            CASE WHEN u.staff_role_id IS NOT NULL THEN COALESCE('media.manage' = ANY(r.permissions), FALSE) ELSE u.role::text = 'ADMIN' END AS manage,
            CASE WHEN u.staff_role_id IS NOT NULL THEN COALESCE('media' = ANY(r.permissions), FALSE) ELSE u.role::text = 'ADMIN' OR $2 END AS own
       FROM users u LEFT JOIN staff_roles r ON r.role_id = u.staff_role_id AND r.school = u.school
      WHERE u.school = $1 AND u.role::text IN ('ADMIN', 'TEACHER') AND u.is_archived IS NOT TRUE AND u.is_verified IS TRUE
        AND (u.role::text = 'ADMIN' OR u.is_verified_school IS TRUE)
      ORDER BY lower(u.last_name), lower(u.first_name), u.user_id`, [school, perms.TEACHER_DEFAULT.includes('media')]);
  return rows.map((r) => ({ ...r, own: r.own || r.manage }));
}

/** For the Share window's search box. */
async function listStaff(who) {
  if (!who.own) throw notYours('Only the person who added something, or someone who manages the library, can share it.');
  const staff = (await staffOf(db, who.school)).filter((p) => p.user_id !== who.userId);
  return (await withPhotoUrls(staff, who.school)).map((p) => ({ userId: p.user_id, name: p.name, photoUrl: p.photo_url, manages: p.manage }));
}

/** The school's folders with their shares and staff, read once for whatever is asked of it. */
class Audience {
  constructor(staff, folders, shares) {
    this.staff = staff;
    this.person = new Map(staff.map((p) => [p.user_id, p]));
    this.folders = new Map(folders.map((f) => [f.folder_id, f]));
    this.shares = new Map();
    for (const s of shares) this.shares.set(s.folder_id, [...(this.shares.get(s.folder_id) ?? []), s]);
    this.known = new Map();
  }

  /** From the top down to the folder itself. */
  chain(folderId) {
    const chain = [];
    for (let at = this.folders.get(folderId); at && chain.length < 100; at = this.folders.get(at.parent_id)) chain.unshift(at);
    return chain;
  }

  live(shares) {
    return shares.filter((s) => s.user_id === null || this.person.has(s.user_id));
  }

  /** Everyone a folder lets in, as ids (EVERYONE stands for all staff), its makers included. */
  of(folderId) {
    if (folderId === null || folderId === undefined) return new Set();
    if (!this.known.has(folderId)) {
      const ids = new Set();
      for (const f of this.chain(folderId)) {
        if (this.person.get(f.created_by)?.own) ids.add(f.created_by);
        for (const s of this.live(this.shares.get(f.folder_id) ?? [])) ids.add(s.user_id ?? EVERYONE);
      }
      this.known.set(folderId, ids);
    }
    return this.known.get(folderId);
  }

  /** As people, without those who see everything anyway. */
  people(ids) {
    return new Set((ids.has(EVERYONE) ? this.staff : [...ids].map((id) => this.person.get(id))).filter((p) => p && !p.manage).map((p) => p.user_id));
  }

  /** "Who can see it" for a tile, or null when it isn't shared. */
  badge(folderId, own = []) {
    const shares = this.live([...this.chain(folderId).flatMap((f) => this.shares.get(f.folder_id) ?? []), ...own]);
    if (shares.length === 0) return null;
    const everyone = shares.some((s) => s.user_id === null);
    const ids = everyone ? [] : [...new Set(shares.map((s) => s.user_id))];
    return { everyone, names: ids.slice(0, NAMES).map((id) => this.person.get(id).name), more: Math.max(0, ids.length - NAMES) };
  }

  /** Two folders with the same key let in the same people, so moving between them changes nothing. */
  key(folderId, viewer) {
    const ids = [...this.of(folderId)].filter((id) => id !== viewer).sort();
    return ids.length ? createHash('sha1').update(ids.join()).digest('base64url').slice(0, 10) : '';
  }
}

async function audienceOf(client, school) {
  const staff = await staffOf(client, school);
  const { rows: folders } = await client.query('SELECT folder_id, parent_id, name, created_by, link_open FROM media_library_folders WHERE school = $1', [school]);
  const { rows: shares } = await client.query('SELECT * FROM media_library_shares WHERE school = $1 AND folder_id IS NOT NULL ORDER BY shared_at, share_id', [school]);
  return new Audience(staff, folders, shares);
}

const sharesOfItems = async (client, ids) => {
  const by = new Map();
  if (ids.length === 0) return by;
  const { rows } = await client.query('SELECT * FROM media_library_shares WHERE item_id = ANY($1::uuid[]) ORDER BY shared_at, share_id', [ids]);
  for (const s of rows) by.set(s.item_id, [...(by.get(s.item_id) ?? []), s]);
  return by;
};

/** Files as the list sends them, each with who can see it. */
async function withBadges(who, rows, items) {
  if (items.length === 0) return items;
  const audience = await audienceOf(db, who.school);
  const own = await sharesOfItems(db, rows.map((r) => r.item_id));
  const families = await itemStates(who.school, rows.map((r) => r.item_id));
  return items.map((item, i) => ({ ...item, shared: audience.badge(rows[i].folder_id, own.get(item.itemId)), families: families.get(item.itemId) ?? null }));
}

// ─── What a move changes ───

/**
 * Who could see these things after a move and couldn't before, and the other
 * way round. `files` and `folders` are rows as they stood; `to` is the new
 * place. Null when nobody's view changes.
 */
async function moveChanges(client, who, audience, files, folders, to) {
  const gains = new Set();
  const loses = new Set();
  const after = audience.people(audience.of(to));
  const compare = (from, ownerId, shares) => {
    const keep = audience.people(new Set(shares.map((s) => s.user_id ?? EVERYONE)));
    if (audience.person.get(ownerId)?.own) keep.add(ownerId);
    keep.add(who.userId);
    const before = audience.people(audience.of(from));
    for (const id of after) if (!before.has(id) && !keep.has(id)) gains.add(id);
    for (const id of before) if (!after.has(id) && !keep.has(id)) loses.add(id);
  };
  const own = await sharesOfItems(client, files.map((f) => f.item_id));
  const seen = new Set();
  for (const f of files) {
    const shares = audience.live(own.get(f.item_id) ?? []);
    const same = `${f.folder_id}|${f.uploaded_by}`;
    if (shares.length === 0 && seen.has(same)) continue;
    if (shares.length === 0) seen.add(same);
    compare(f.folder_id, f.uploaded_by, shares);
  }
  for (const f of folders) compare(f.parent_id, f.created_by, audience.live(audience.shares.get(f.folder_id) ?? []));
  return gains.size + loses.size ? { more: gains.size, fewer: loses.size } : null;
}

// ─── The Share window ───

/** The things of a selection that are this person's to share: [{ kind, id, ownerId, name, folderId, linkOpen }]. */
async function mine(client, who, selection) {
  const { itemIds, folderIds } = await resolve(client, who, selection);
  const { rows } = await client.query(
    `SELECT 'file' AS kind, i.item_id AS id, i.uploaded_by AS owner_id, i.file_name AS name, i.folder_id AS up, i.link_open
       FROM media_library_items i WHERE i.school = $1 AND i.item_id = ANY($2::uuid[]) AND ${LIVE}
     UNION ALL
     SELECT 'folder', f.folder_id, f.created_by, f.name, f.parent_id, f.link_open
       FROM media_library_folders f WHERE f.school = $1 AND f.folder_id = ANY($3::uuid[]) AND f.deleted_at IS NULL`, [who.school, itemIds, folderIds]);
  const seen = rows.filter((r) => (r.kind === 'file' ? who.reach.seesItem({ item_id: r.id, uploaded_by: r.owner_id, folder_id: r.up }) : who.reach.seesFolder(r.id)));
  if (seen.length === 0) throw notFound(folderIds.length ? 'folder' : 'file');
  const things = seen.filter((r) => who.reach.mayShare(r.owner_id));
  if (things.length === 0) throw notYours('Only the person who added this, or someone who manages the library, can share it.');
  return { things, left: seen.length - things.length };
}
const idsOf = (things, kind) => things.filter((t) => t.kind === kind).map((t) => t.id);

const readLevel = (raw) => {
  if (!Object.hasOwn(LEVEL, raw ?? '')) throw new MediaError(400, 'BAD_INPUT', 'Choose what they can do: view, add or edit.');
  return LEVEL[raw];
};

/** What the Share window shows. For one thing also who comes in from the folders above; for several, how many of them each person has. */
async function look(client, who, selection) {
  const { things, left } = await mine(client, who, selection);
  const audience = await audienceOf(client, who.school);
  const { rows: shares } = await client.query(
    'SELECT * FROM media_library_shares WHERE folder_id = ANY($1::uuid[]) OR item_id = ANY($2::uuid[]) ORDER BY shared_at, share_id', [idsOf(things, 'folder'), idsOf(things, 'file')]);
  const people = new Map();
  for (const s of audience.live(shares)) {
    const key = `${s.user_id}|${s.via}`;
    const at = people.get(key) ?? { userId: s.user_id, via: s.via, levels: new Set(), count: 0 };
    at.levels.add(s.level);
    at.count += 1;
    people.set(key, at);
  }
  const one = things.length === 1 ? things[0] : null;
  const rows = [...people.values()].map((p) => ({
    userId: p.userId, via: p.via, level: p.levels.size === 1 ? LEVEL_NAME[[...p.levels][0]] : 'mixed', count: p.count, from: null, owner: false, canChange: true,
  }));
  if (one) {
    for (const f of audience.chain(one.up)) {
      // A folder above the ones they can see is never named.
      const from = who.reach.seesFolder(f.folder_id) ? { folderId: f.folder_id, name: f.name } : { folderId: null, name: null };
      const canChange = from.folderId !== null && who.reach.mayShare(f.created_by);
      if (f.created_by !== one.owner_id && audience.person.get(f.created_by)?.own) rows.push({ userId: f.created_by, via: 'person', level: 'edit', count: 1, from, owner: true, canChange: false });
      for (const s of audience.live(audience.shares.get(f.folder_id) ?? [])) rows.push({ userId: s.user_id, via: s.via, level: LEVEL_NAME[s.level], count: 1, from, owner: false, canChange });
    }
  }
  const photos = new Map((await withPhotoUrls(audience.staff, who.school)).map((p) => [p.user_id, p.photo_url]));
  const named = (id) => ({ name: audience.person.get(id)?.name ?? null, photoUrl: photos.get(id) ?? null });
  const open = things.filter((t) => t.link_open).length;
  const owners = [...new Set(things.map((t) => t.owner_id))];
  return {
    count: things.length, left, files: idsOf(things, 'file').length, folders: idsOf(things, 'folder').length,
    name: one?.name ?? null,
    owner: owners.length === 1 ? { userId: owners[0], ...named(owners[0]), name: named(owners[0]).name ?? 'Former staff member' } : null,
    link: open === 0 ? 'people' : open === things.length ? 'staff' : 'mixed',
    people: rows.map((r) => ({ ...r, ...(r.userId === null ? { name: 'All staff', photoUrl: null } : named(r.userId)) })),
  };
}

const window = async (who, selection) => look(db, await fresh(db, who), selection);

/** Runs one change to who has access: under the tree's lock, with the reach read again, answering the window as it is now. */
const changing = (who, selection, work) => inTransaction(async (client) => {
  await lockTree(client, who.school);
  const now = await fresh(client, who);
  const { things, left } = await mine(client, now, selection);
  const done = await work(client, things);
  return { things, left, ...done, window: await look(client, now, { itemIds: idsOf(things, 'file'), folderIds: idsOf(things, 'folder') }) };
});

/** { userIds, everyone, level, message }: gives access to all of it, once more or anew, and tells them once. */
async function add(who, selection, body) {
  const level = readLevel(body?.level);
  const userIds = readIds(body?.userIds, PEOPLE_MAX);
  const everyone = body?.everyone === true;
  const message = String(body?.message ?? '').replace(/[\u202a-\u202e\u2066-\u2069]/g, '').trim();
  if (userIds.length === 0 && !everyone) throw new MediaError(400, 'BAD_INPUT', 'Choose who to share with.');
  if (message.length > MESSAGE_MAX) throw new MediaError(400, 'BAD_INPUT', `A message can have up to ${MESSAGE_MAX} characters.`);
  return changing(who, selection, async (client, things) => {
    const staff = await staffOf(client, who.school);
    const known = new Map(staff.map((p) => [p.user_id, p]));
    if (userIds.some((id) => !known.has(id))) throw new MediaError(400, 'BAD_PERSON', 'Someone you chose doesn’t have a staff account here any more. Choose again.');
    const to = [...userIds, ...(everyone ? [null] : [])];
    if (things.length * to.length > ROWS_MAX) throw new MediaError(400, 'TOO_MANY', 'That’s too many to share one by one. Put them in a folder and share the folder.');
    await client.query(
      `INSERT INTO media_library_shares (school, folder_id, item_id, user_id, level, shared_by)
       SELECT $1, t.id, NULL, p.id, $4, $5 FROM unnest($2::uuid[]) AS t(id) CROSS JOIN unnest($3::uuid[]) AS p(id)
       ON CONFLICT (folder_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE folder_id IS NOT NULL
       DO UPDATE SET level = EXCLUDED.level, shared_by = EXCLUDED.shared_by, shared_at = NOW()`,
      [who.school, idsOf(things, 'folder'), to, level, who.userId]);
    await client.query(
      `INSERT INTO media_library_shares (school, folder_id, item_id, user_id, level, shared_by)
       SELECT $1, NULL, t.id, p.id, $4, $5 FROM unnest($2::uuid[]) AS t(id) CROSS JOIN unnest($3::uuid[]) AS p(id)
       ON CONFLICT (item_id, COALESCE(user_id, '00000000-0000-0000-0000-000000000000'::uuid), via) WHERE item_id IS NOT NULL
       DO UPDATE SET level = EXCLUDED.level, shared_by = EXCLUDED.shared_by, shared_at = NOW()`,
      // There is nothing to add to a file.
      [who.school, idsOf(things, 'file'), to, level === LEVEL.add ? LEVEL.view : level, who.userId]);
    await client.query('DELETE FROM media_library_hidden WHERE thing_id = ANY($1::uuid[]) AND ($2 OR user_id = ANY($3::uuid[]))', [things.map((t) => t.id), everyone, userIds]);
    const told = (everyone ? staff : userIds.map((id) => known.get(id))).filter((p) => p.user_id !== who.userId);
    await shareEmail.queue(client, { who, things, level: LEVEL_NAME[level], message, people: told });
    return { people: told.length, names: [...(everyone ? ['all staff'] : []), ...userIds.map((id) => known.get(id).name)] };
  });
}

/** { userId (null: all staff), level (null: take it away) } on all of it. */
async function change(who, selection, body) {
  const userId = body?.userId ?? null;
  if (userId !== null && !isUuid(userId)) throw new MediaError(400, 'BAD_INPUT', 'Choose who to change.');
  const level = body?.level === null ? null : readLevel(body?.level);
  return changing(who, selection, async (client, things) => {
    const on = '(folder_id = ANY($1::uuid[]) OR item_id = ANY($2::uuid[])) AND user_id IS NOT DISTINCT FROM $3::uuid';
    const args = [idsOf(things, 'folder'), idsOf(things, 'file'), userId];
    const { rowCount } = level === null
      ? await client.query(`DELETE FROM media_library_shares WHERE ${on}`, args)
      : await client.query(`UPDATE media_library_shares SET level = CASE WHEN item_id IS NOT NULL AND $4 = 2 THEN 1 ELSE $4 END WHERE ${on} AND via = 'person'`, [...args, level]);
    const { rows: [person] } = userId ? await client.query(`SELECT ${PERSON_NAME('u')} AS name FROM users u WHERE user_id = $1 AND school = $2`, [userId, who.school]) : { rows: [{ name: 'all staff' }] };
    return { changed: rowCount, names: [person?.name ?? 'a former staff member'] };
  });
}

/** Any staff member with the link may view it, or only the people added. Turning it off ends the access the link gave. */
const setLink = (who, selection, body) => {
  if (typeof body?.open !== 'boolean') throw new MediaError(400, 'BAD_INPUT', 'Choose who the link works for.');
  return changing(who, selection, async (client, things) => {
    const [folderIds, itemIds] = [idsOf(things, 'folder'), idsOf(things, 'file')];
    await client.query('UPDATE media_library_folders SET link_open = $2 WHERE folder_id = ANY($1::uuid[])', [folderIds, body.open]);
    await client.query('UPDATE media_library_items SET link_open = $2 WHERE item_id = ANY($1::uuid[])', [itemIds, body.open]);
    if (!body.open) await client.query("DELETE FROM media_library_shares WHERE via = 'link' AND (folder_id = ANY($1::uuid[]) OR item_id = ANY($2::uuid[]))", [folderIds, itemIds]);
    return {};
  });
};

// ─── Opening a link ───

/** The same answer whether it was never there, is in the trash, belongs to another school or isn't shared. */
const noAccess = () => new MediaError(404, 'NO_ACCESS', 'You don’t have access to this. Ask a school admin.');

/**
 * Where a link leads, as the person knows it: a folder, or a file in one, at
 * their own top level (`atTop`) or else in Shared with me. `enter`
 * also lets in someone the link itself is open to, from then on.
 */
async function openLink(who, { kind, id }, enter) {
  if (!isUuid(id) || !['folder', 'file'].includes(kind)) throw noAccess();
  const file = kind === 'file';
  const { rows: [row] } = await db.query(file
    ? `SELECT i.item_id, i.uploaded_by, i.folder_id FROM media_library_items i WHERE i.item_id = $1 AND i.school = $2 AND ${LIVE}`
    : 'SELECT folder_id, created_by FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [id, who.school]);
  if (!row) throw noAccess();
  const leadsTo = (reach) => (file
    ? { folderId: reach.shown(row.folder_id), itemId: id, atTop: reach.shown(row.folder_id) === null && reach.owns(row.uploaded_by) }
    : { folderId: id, itemId: null, atTop: false });
  const may = (reach) => (file ? reach.seesItem(row) : reach.seesFolder(id));
  if (!may(who.reach)) {
    if (!enter) throw noAccess();
    // Read and written in one step: a link closed this moment lets nobody in.
    const { rowCount } = await db.query(
      `INSERT INTO media_library_shares (school, ${file ? 'item_id' : 'folder_id'}, user_id, level, via, shared_by)
       SELECT x.school, x.${file ? 'item_id' : 'folder_id'}, $2, 1, 'link', x.${file ? 'uploaded_by' : 'created_by'}
         FROM ${file ? 'media_library_items' : 'media_library_folders'} x WHERE x.${file ? 'item_id' : 'folder_id'} = $1 AND x.link_open FOR SHARE
       ON CONFLICT DO NOTHING`, [id, who.userId]);
    const now = await fresh(db, who);
    if (!may(now.reach)) throw noAccess();
    if (rowCount) logger.info({ kind }, 'Media library: someone joined through a link');
    return leadsTo(now.reach);
  }
  return leadsTo(who.reach);
}

/** Takes things off the caller's own Shared with me. Nobody else notices, and their access stays. */
async function hide(who, selection) {
  const { itemIds, folderIds } = await resolve(db, who, selection);
  const ids = [...itemIds, ...folderIds];
  const { rows } = await db.query(
    `INSERT INTO media_library_hidden (user_id, thing_id)
     SELECT DISTINCT $1::uuid, COALESCE(folder_id, item_id) FROM media_library_shares
      WHERE school = $2 AND (folder_id = ANY($3::uuid[]) OR item_id = ANY($3::uuid[])) AND (user_id = $1 OR user_id IS NULL)
     ON CONFLICT DO NOTHING RETURNING thing_id`, [who.userId, who.school, ids]);
  return { ids: rows.map((r) => r.thing_id) };
}
/** Back onto the list: Undo, and opening its link again. */
async function unhide(who, body) {
  const ids = readIds(body?.ids, 10_000);
  await db.query('DELETE FROM media_library_hidden WHERE user_id = $1 AND thing_id = ANY($2::uuid[])', [who.userId, ids]);
  return null;
}

module.exports = { Audience, audienceOf, withBadges, moveChanges, listStaff, window, add, change, setLink, openLink, hide, unhide, noAccess };
