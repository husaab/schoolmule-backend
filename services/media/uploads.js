// services/media/uploads.js
//
// Adding files. The device asks for a place (`start`), sends the original and
// its two copies straight to storage, then says so (`finish`) and the server
// looks at what really arrived. Until then the row is "pending": nobody sees
// it, but its bytes are already counted, so uploads running side by side can't
// get past the school's limit together.

const { randomUUID } = require('crypto');
const db = require('../../config/database');
const { inTransaction } = require('../../utils/transaction');
const store = require('./store');
const items = require('./items');
const jobs = require('./jobs');
const { fresh } = require('./access');
const { drainSoon } = require('./cleanup');
const { COPY_LIMITS, maxBytes, readFile, looksRight, photoFormat } = require('./fileRules');
const { values } = require('./places');
const { MediaError, isUuid, notFound, notYours, schoolZone } = require('./common');

const UNIQUE_VIOLATION = '23505';
const PARTS = ['original', 'view', 'thumb'];
const TAKEN_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})$/;
const mb = (bytes) => (bytes >= 1000 * 1024 * 1024 ? `${Math.round(bytes / 1024 / 1024 / 102.4) / 10} GB` : `${Math.round(bytes / 1024 / 1024)} MB`);

/** A photo's clock time ("2026-12-05T09:30:00"), or null when it isn't a real one. */
function readTaken(raw) {
  const m = TAKEN_RE.exec(String(raw ?? ''));
  if (!m) return null;
  const date = new Date(`${raw}Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 19) !== raw) return null;
  // Cameras with an unset clock say 1970 or 1980; a time in the future is as wrong.
  return date.getUTCFullYear() >= 1900 && date.getTime() < Date.now() + 2 * 24 * 60 * 60 * 1000 ? raw : null;
}
const readOffset = (raw) => (Number.isInteger(raw) && Math.abs(raw) <= 840 ? raw : null);
const readEdge = (raw) => (Number.isInteger(raw) && raw > 0 && raw <= 100_000 ? raw : null);

const readCopies = (raw) => {
  const out = {};
  for (const part of ['view', 'thumb']) {
    const bytes = raw?.[part];
    if (bytes === undefined || bytes === null) continue;
    if (!Number.isInteger(bytes) || bytes <= 0 || bytes > COPY_LIMITS[part]) throw new MediaError(400, 'BAD_INPUT', 'That preview is too large.');
    out[part] = bytes;
  }
  return out.view && out.thumb ? out : {};
};

/** Locks the school's settings row, so two uploads can't both take the last of the space. Ends with the transaction. */
async function takeSpace(client, school, bytes) {
  const { rows: [row] } = await client.query('SELECT enabled, limit_bytes, used_bytes FROM media_library_settings WHERE school = $1 FOR UPDATE', [school]);
  if (!row?.enabled) throw new MediaError(404, 'MEDIA_LIBRARY_OFF', 'The Media Library is off for your school.');
  if (Number(row.used_bytes) + bytes > Number(row.limit_bytes)) {
    throw new MediaError(409, 'STORAGE_FULL', 'The library’s storage is full. Delete files and empty the trash to make room.', {
      usedBytes: Number(row.used_bytes), limitBytes: Number(row.limit_bytes),
    });
  }
}

const newPath = (itemId, ext) => `${itemId}/${randomUUID()}.${ext}`;

async function ticketsFor(row) {
  const parts = [['original', row.original_path, row.content_type], ['view', row.view_path, 'image/jpeg'], ['thumb', row.thumb_path, 'image/jpeg']];
  const made = await Promise.all(parts.filter(([, path]) => path).map(async ([part, path, type]) => [part, await store.uploadTicket(path, type)]));
  return Object.fromEntries(made);
}

/**
 * A place for one picked file. The same `clientKey` always answers with the
 * same row: `ready` when it is already in the library, or fresh tickets for
 * whatever hasn't arrived.
 */
async function start(who, body) {
  const { clientKey, folderId = null } = body;
  if (!isUuid(clientKey)) throw new MediaError(400, 'BAD_INPUT', 'That upload isn’t valid. Add the file again.');
  if (folderId !== null && !isUuid(folderId)) throw notFound('folder');
  const file = readFile(body.fileName, body.mimeType);
  if (file.error) throw new MediaError(400, 'FILE_TYPE', file.error);
  const size = body.sizeBytes;
  if (!Number.isInteger(size) || size <= 0) throw new MediaError(400, 'FILE_EMPTY', 'This file is empty.');
  const most = maxBytes(file.kind, await store.largest());
  if (size > most) throw new MediaError(413, 'FILE_TOO_LARGE', `This file is ${mb(size)}. The largest is ${mb(most)}.`);
  const copies = file.kind === 'photo' ? readCopies(body.copies) : {};
  // A video's date is read by the worker, from the file itself.
  const taken = file.kind === 'video' ? null : readTaken(body.takenAt);
  const zone = await schoolZone(who.school);

  const reserve = () => inTransaction(async (client) => {
    const { rows: [existing] } = await client.query(
      `UPDATE media_library_items SET last_ticket_at = CASE WHEN status = 'pending' THEN NOW() ELSE last_ticket_at END
        WHERE uploaded_by = $1 AND client_key = $2 AND school = $3 RETURNING *`, [who.userId, clientKey, who.school]);
    if (existing) {
      if (Number(existing.size_bytes) !== size) throw new MediaError(409, 'FILE_CHANGED', 'This file changed since you added it. Remove it and add it again.');
      return freshCopies(client, who, existing, copies);
    }
    if (folderId) {
      const { rowCount } = await client.query('SELECT 1 FROM media_library_folders WHERE folder_id = $1 AND school = $2 AND deleted_at IS NULL', [folderId, who.school]);
      if (!rowCount || !who.reach.seesFolder(folderId)) throw notFound('folder');
    }
    if (!who.reach.mayAdd(folderId)) throw notYours(folderId ? 'You can view this folder but not add to it.' : 'Open a folder you can add to first.');
    await takeSpace(client, who.school, size + (copies.view ?? 0) + (copies.thumb ?? 0));
    const itemId = randomUUID();
    const { rows: [made] } = await client.query(
      `INSERT INTO media_library_items
         (item_id, school, folder_id, uploaded_by, client_key, kind, file_name, content_type, width, height,
          original_path, size_bytes, view_path, view_bytes, thumb_path, thumb_bytes, taken_at, taken_offset, taken_source, sorted_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16,
               $17::timestamp, $18, CASE WHEN $17::timestamp IS NULL THEN NULL ELSE 'photo' END, COALESCE($17::timestamp, NOW() AT TIME ZONE $19))
       RETURNING *`,
      [itemId, who.school, folderId, who.userId, clientKey, file.kind, file.name, file.mime, readEdge(body.width), readEdge(body.height),
        newPath(itemId, file.ext), size,
        copies.view ? newPath(itemId, 'jpg') : null, copies.view ?? 0, copies.thumb ? newPath(itemId, 'jpg') : null, copies.thumb ?? 0,
        taken, taken ? readOffset(body.takenOffset) : null, zone]);
    return made;
  });
  // The same file asked for twice at the same moment: the second finds the first's row.
  const row = await reserve().catch((err) => { if (err.code === UNIQUE_VIOLATION) return reserve(); throw err; });
  if (row.status === 'ready') return { itemId: row.item_id, status: 'ready', uploads: {} };
  return { itemId: row.item_id, status: 'pending', uploads: await ticketsFor(row) };
}

/** An upload picked up again after a restart may have made its copies again, a few bytes different: they get new places. */
async function freshCopies(client, who, row, copies) {
  if (row.status === 'ready' || !copies.view || (copies.view === Number(row.view_bytes) && copies.thumb === Number(row.thumb_bytes))) return row;
  await takeSpace(client, who.school, Math.max(0, copies.view + copies.thumb - Number(row.view_bytes) - Number(row.thumb_bytes)));
  await queue(client, [row.view_path, row.thumb_path], row.last_ticket_at);
  const { rows: [updated] } = await client.query(
    'UPDATE media_library_items SET view_path = $2, view_bytes = $3, thumb_path = $4, thumb_bytes = $5 WHERE item_id = $1 RETURNING *',
    [row.item_id, newPath(row.item_id, 'jpg'), copies.view, newPath(row.item_id, 'jpg'), copies.thumb]);
  return updated;
}

const ownRow = async (who, itemId) => {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query('SELECT * FROM media_library_items WHERE item_id = $1 AND school = $2 AND uploaded_by = $3', [itemId, who.school, who.userId]);
  if (!row) throw notFound();
  return row;
};

const oneItem = async (asker, itemId) => {
  const who = await fresh(db, asker);
  const [item] = await items.byIds(who, [itemId]);
  if (!item) throw notFound();
  return item;
};

const goodCopy = (part, found, promised) => Boolean(found) && found.size === promised && found.size <= COPY_LIMITS[part] && photoFormat(found.head) === 'jpeg';

/** The device says everything arrived: look, then show the file. Finishing twice answers the same. */
async function finish(who, itemId) {
  const row = await ownRow(who, itemId);
  if (row.status === 'ready') return oneItem(who, itemId);
  const [original, view, thumb] = await Promise.all(PARTS.map((part) => (row[`${part}_path`] ? store.inspect(row[`${part}_path`]) : null)));
  if (!original) throw new MediaError(409, 'FILE_NOT_ARRIVED', 'The file didn’t arrive. Try again.');
  const ext = items.extOf(row.original_path);
  if (original.size !== Number(row.size_bytes) || !looksRight(ext, original.head)) {
    await db.query("DELETE FROM media_library_items WHERE item_id = $1 AND status = 'pending'", [itemId]);
    void drainSoon();
    throw original.size !== Number(row.size_bytes)
      ? new MediaError(422, 'FILE_SIZE', 'The file that arrived isn’t the size it should be. Try again.')
      : new MediaError(422, 'FILE_CONTENTS', 'This file isn’t what its name says it is, so it wasn’t added.');
  }
  // Both copies or neither: a photo without them keeps its original and can have them made later.
  const copied = goodCopy('view', view, Number(row.view_bytes)) && goodCopy('thumb', thumb, Number(row.thumb_bytes));
  const refused = await inTransaction(async (client) => {
    // Their access to the folder may have ended while the file was on its way.
    const { reach } = await fresh(client, who);
    const { rows: [place] } = await client.query('SELECT folder_id FROM media_library_folders WHERE folder_id = $1 AND deleted_at IS NULL', [row.folder_id]);
    const to = place && reach.mayAdd(place.folder_id) ? place.folder_id : null;
    if (to === null && !reach.mayAdd(null)) {
      await client.query("DELETE FROM media_library_items WHERE item_id = $1 AND status = 'pending'", [itemId]);
      return true;
    }
    const { rowCount } = await client.query(
      `UPDATE media_library_items i SET status = 'ready', placed_at = clock_timestamp(), updated_at = NOW(),
              view_path = CASE WHEN $2 THEN view_path END, view_bytes = CASE WHEN $2 THEN view_bytes ELSE 0 END,
              thumb_path = CASE WHEN $2 THEN thumb_path END, thumb_bytes = CASE WHEN $2 THEN thumb_bytes ELSE 0 END,
              -- Its folder went to the trash meanwhile, or isn't theirs to add to any more: the top level.
              folder_id = $3
        WHERE item_id = $1 AND status = 'pending'`, [itemId, copied, to]);
    if (rowCount && row.kind === 'video') await jobs.want(client, 'video', [itemId]);
    if (rowCount && !copied) await queue(client, [row.view_path, row.thumb_path], row.last_ticket_at);
    return false;
  });
  if (refused) {
    void drainSoon();
    throw notYours('You can’t add to that folder any more, so the file wasn’t added.');
  }
  return oneItem(who, itemId);
}

/** Stored objects a live row no longer uses. */
async function queue(client, paths, lastTicketAt) {
  const gone = paths.filter(Boolean);
  if (gone.length === 0) return;
  await client.query(
    `INSERT INTO media_library_deletions (storage_path, final_after)
     SELECT p, $2::timestamptz + INTERVAL '3 hours' FROM unnest($1::text[]) AS p ON CONFLICT (storage_path) DO NOTHING`, [gone, lastTicketAt]);
}

/** Cancel: the place and its space are given back. A file already in the library stays. */
async function cancel(who, itemId) {
  if (!isUuid(itemId)) throw notFound();
  await db.query("DELETE FROM media_library_items WHERE item_id = $1 AND school = $2 AND uploaded_by = $3 AND status = 'pending'", [itemId, who.school, who.userId]);
  void drainSoon();
}

/**
 * New copies for a photo that has none ("Make preview"). `start` answers two
 * tickets; `finish` (with the paths it was given) checks and keeps them.
 */
async function startPreview(who, itemId, body) {
  const copies = readCopies(body?.copies);
  if (!copies.view) throw new MediaError(400, 'BAD_INPUT', 'That preview isn’t valid.');
  const row = await previewRow(who, itemId);
  if (row.view_path) return { itemId, status: 'ready', uploads: {} };
  const paths = { view: newPath(itemId, 'jpg'), thumb: newPath(itemId, 'jpg') };
  await inTransaction(async (client) => {
    await takeSpace(client, who.school, copies.view + copies.thumb);
    // Not used by the row yet: unless it is finished, the queue erases them.
    await client.query(
      `INSERT INTO media_library_deletions (storage_path, not_before, final_after)
       SELECT p, NOW() + INTERVAL '3 hours', NOW() + INTERVAL '3 hours' FROM unnest($1::text[]) AS p`, [[paths.view, paths.thumb]]);
  });
  const [view, thumb] = await Promise.all([store.uploadTicket(paths.view, 'image/jpeg'), store.uploadTicket(paths.thumb, 'image/jpeg')]);
  return { itemId, status: 'pending', uploads: { view, thumb }, paths };
}

async function previewRow(who, itemId) {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query(
    "SELECT * FROM media_library_items WHERE item_id = $1 AND school = $2 AND status = 'ready' AND deleted_at IS NULL AND kind = 'photo'", [itemId, who.school]);
  if (!row || !who.reach.seesItem(row)) throw notFound();
  if (!who.reach.mayChange(row)) throw notYours('You can view this photo but not change it.');
  return row;
}

async function finishPreview(who, itemId, body) {
  const row = await previewRow(who, itemId);
  if (row.view_path) return oneItem(who, itemId);
  const own = (path) => typeof path === 'string' && path.startsWith(`${row.item_id}/`) && /^[0-9a-f/-]+\.jpg$/.test(path) && path !== row.original_path;
  const { view, thumb } = body?.paths ?? {};
  if (!own(view) || !own(thumb) || view === thumb) throw new MediaError(400, 'BAD_INPUT', 'That preview isn’t valid.');
  const [v, t] = await Promise.all([store.inspect(view), store.inspect(thumb)]);
  if (!goodCopy('view', v, v?.size) || !goodCopy('thumb', t, t?.size)) throw new MediaError(422, 'FILE_CONTENTS', 'The preview didn’t arrive. Try again.');
  await inTransaction(async (client) => {
    // Still waiting in the queue: these two are ours to take off it.
    const { rowCount } = await client.query('DELETE FROM media_library_deletions WHERE storage_path = ANY($1::text[])', [[view, thumb]]);
    if (rowCount !== 2) throw new MediaError(409, 'FILE_NOT_ARRIVED', 'The preview took too long. Try again.');
    await takeSpace(client, who.school, v.size + t.size);
    const { rowCount: kept } = await client.query(
      `UPDATE media_library_items SET view_path = $2, view_bytes = $3, thumb_path = $4, thumb_bytes = $5, last_ticket_at = NOW(), updated_at = NOW(),
              thumb_link = NULL, thumb_link_until = NULL, view_link = NULL, view_link_until = NULL
        WHERE item_id = $1 AND view_path IS NULL`, [itemId, view, v.size, thumb, t.size]);
    if (!kept) await queue(client, [view, thumb], new Date());
  });
  return oneItem(who, itemId);
}

/** "Try again" on a video whose playing copy couldn't be made. */
async function retryVideo(who, itemId) {
  if (!isUuid(itemId)) throw notFound();
  const { rows: [row] } = await db.query(
    "SELECT * FROM media_library_items WHERE item_id = $1 AND school = $2 AND status = 'ready' AND deleted_at IS NULL AND kind = 'video'", [itemId, who.school]);
  if (!row || !who.reach.seesItem(row)) throw notFound();
  if (!who.reach.mayChange(row)) throw notYours('You can view this video but not change it.');
  await jobs.again(db, 'video', [itemId]);
  return oneItem(who, itemId);
}

/** Which of the picked files are already in the folder: same name, size and date taken. Never says what someone can't see. */
async function duplicates(who, body) {
  const files = Array.isArray(body?.files) ? body.files.slice(0, 1000) : [];
  const folderId = body?.folderId ?? null;
  if (folderId !== null && !isUuid(folderId)) throw notFound('folder');
  if (!who.reach.mayAdd(folderId)) return [];
  const asked = files.filter((f) => typeof f?.key === 'string' && typeof f.name === 'string' && Number.isInteger(f.sizeBytes));
  if (asked.length === 0) return [];
  // Compared under the name it would be kept by.
  const { list: args, add } = values(who.school, folderId, asked.map((f) => f.key), asked.map((f) => readFile(f.name, f.mimeType).name ?? f.name), asked.map((f) => f.sizeBytes), asked.map((f) => readTaken(f.takenAt)));
  const here = folderId ? 'i.folder_id = $2::uuid' : `$2::uuid IS NULL AND ${who.reach.atTop(add)}`;
  const { rows } = await db.query(
    `SELECT DISTINCT want.key FROM unnest($3::text[], $4::text[], $5::bigint[], $6::timestamp[]) AS want(key, name, size, taken)
       JOIN media_library_items i ON i.school = $1 AND ${here} AND i.status = 'ready' AND i.deleted_at IS NULL
        AND lower(i.file_name) = lower(want.name) AND i.size_bytes = want.size
        -- A date corrected since still counts as the same photo.
        AND (i.taken_at IS NOT DISTINCT FROM want.taken OR i.taken_source = 'manual' OR i.kind = 'video')`, args);
  return rows.map((r) => r.key);
}

module.exports = { start, finish, cancel, startPreview, finishPreview, retryVideo, duplicates, readTaken, readOffset };
