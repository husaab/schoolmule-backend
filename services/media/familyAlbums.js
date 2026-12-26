// services/media/familyAlbums.js
//
// Albums as a parent has them. Every call checks again that the album is still
// shared and that one of their children is still in it (albumRules.js), so
// access ends the moment either stops. Nothing here says a file or folder
// name, who added what, or where an original is.

const db = require('../../config/database');
const store = require('./store');
const settings = require('./settings');
const items = require('./items');
const { IN_AUDIENCE, PARENT_SEES, FAMILIES_ON, THINGS, READY } = require('./albumRules');
const { MediaError, isUuid } = require('./common');

const PAGE = 100;
const gone = () => new MediaError(404, 'ALBUM_GONE', 'This album isn’t available any more.');

/** `me` is { school, userId, family: true }. */
const MINE = `a.school = $1 AND a.stopped_at IS NULL AND ${FAMILIES_ON} AND ${PARENT_SEES('$2')}`;
const SHOWN = `shown AS (
  SELECT t.album_id, i.* FROM things t JOIN media_library_items i USING (item_id) WHERE t.state = 'shown' AND ${READY('i')})`;

/** Newest first; an album with nothing ready to see isn't there yet. `year`: the school year the parent is looking at. */
async function list(me, year) {
  const { rows } = await db.query(
    `${THINGS(`${MINE} AND ($3::uuid IS NULL OR a.school_year_id IS NULL OR a.school_year_id = $3)`)}, ${SHOWN}
     SELECT a.album_id, a.title, a.shared_at, n.photos, n.videos, c.item_id, c.thumb_path, c.thumb_bytes,
            CASE WHEN ${items.stillGood('c.thumb_link_until')} THEN c.thumb_link END AS thumb_link,
            (SELECT array_agg(s.student_id) FROM parent_students ps JOIN students s ON s.student_id = ps.student_id WHERE ps.parent_id = $2 AND ${IN_AUDIENCE('s')}) AS students
       FROM media_library_albums a
       JOIN (SELECT album_id, count(*) FILTER (WHERE kind = 'photo')::int AS photos, count(*) FILTER (WHERE kind = 'video')::int AS videos FROM shown GROUP BY album_id) n USING (album_id)
       JOIN LATERAL (SELECT * FROM shown x WHERE x.album_id = a.album_id AND x.thumb_path IS NOT NULL
                      ORDER BY (x.item_id = a.cover_item_id) DESC NULLS LAST, (x.kind = 'photo') DESC, x.sorted_at, x.item_id LIMIT 1) c ON TRUE
      ORDER BY a.shared_at DESC, a.album_id`, [me.school, me.userId, year]);
  await items.signThumbs(rows, me);
  return rows.map((r) => ({
    albumId: r.album_id, title: r.title, sharedAt: r.shared_at, photos: r.photos, videos: r.videos, coverUrl: r.thumb_link ?? null, studentIds: r.students ?? [],
  }));
}

const albumFor = async (me, albumId) => {
  if (!isUuid(albumId)) throw gone();
  const { rows: [album] } = await db.query(`SELECT a.album_id, a.title, a.message, a.shared_at FROM media_library_albums a WHERE a.album_id = $3 AND ${MINE}`, [me.school, me.userId, albumId]);
  if (!album) throw gone();
  return album;
};

async function open(me, albumId, cursor) {
  const album = await albumFor(me, albumId);
  const [at, id] = String(cursor ?? '').split('~');
  if (cursor && (!isUuid(id) || Number.isNaN(Date.parse(at)))) throw new MediaError(400, 'BAD_INPUT', 'Reload the page.');
  const { rows } = await db.query(
    `${THINGS('a.album_id = $1')}, ${SHOWN}
     SELECT i.item_id, i.kind, i.caption, i.width, i.height, i.duration_ms, i.thumb_path, i.thumb_bytes, i.sorted_at::text AS at,
            CASE WHEN ${items.stillGood('i.thumb_link_until')} THEN i.thumb_link END AS thumb_link,
            (SELECT count(*)::int FROM shown WHERE kind = 'photo') AS photos, (SELECT count(*)::int FROM shown WHERE kind = 'video') AS videos
       FROM shown i WHERE ($2::timestamp IS NULL OR (i.sorted_at, i.item_id) > ($2::timestamp, $3::uuid))
      ORDER BY i.sorted_at, i.item_id LIMIT ${PAGE + 1}`, [album.album_id, at || null, id || null]);
  const page = rows.slice(0, PAGE);
  await items.signThumbs(page, me);
  const last = page[page.length - 1];
  return {
    albumId: album.album_id, title: album.title, message: album.message, sharedAt: album.shared_at, photos: rows[0]?.photos ?? 0, videos: rows[0]?.videos ?? 0,
    items: page.map((r) => ({ itemId: r.item_id, kind: r.kind, caption: r.caption, width: r.width, height: r.height, durationMs: r.duration_ms, thumbUrl: r.thumb_link ?? null })),
    next: rows.length > PAGE ? `${last.at}~${last.item_id}` : null,
  };
}

/** One item they were shown, with its place in the album, or "not available". */
async function itemFor(me, albumId, itemId) {
  const album = await albumFor(me, albumId);
  if (!isUuid(itemId)) throw gone();
  const { rows: [row] } = await db.query(
    `${THINGS('a.album_id = $1')}, ${SHOWN}, placed AS (SELECT *, row_number() OVER (ORDER BY sorted_at, item_id)::int AS place FROM shown)
     SELECT place, family_path, family_bytes, ${items.LINK_COLUMNS} FROM placed WHERE item_id = $2`, [album.album_id, itemId]);
  if (!row) throw new MediaError(404, 'ITEM_GONE', 'This one isn’t in the album any more.');
  return { album, row };
}

/** What the viewer shows: a photo's screen copy or a video's playing copy. */
async function look(me, albumId, itemId) {
  const { row } = await itemFor(me, albumId, itemId);
  const { url, sizeBytes, poster } = await items.screenLink(me, row);
  return { itemId: row.item_id, url, sizeBytes, poster: poster ?? null };
}

/** "Winter Concert 12.jpg": the album's own title, never the file's name. */
const downloadName = (title, place, path) => `${title.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 80) || 'Photo'} ${place}.${items.extOf(path)}`; // eslint-disable-line no-control-regex

/** The one to keep: a photo at full size without its details, or the playing copy of a video. Never the original. */
async function download(me, albumId, itemId) {
  const { album, row } = await itemFor(me, albumId, itemId);
  const [path, bytes] = row.kind === 'video' ? [row.play_path, row.play_bytes] : [row.family_path, row.family_bytes];
  const url = (await store.readLinks([path], items.ORIGINAL_SECONDS)).get(path);
  if (!url) throw gone();
  await settings.countDownload(me.school, Number(bytes), true);
  return { itemId: row.item_id, url, name: downloadName(album.title, row.place, path), sizeBytes: Number(bytes) };
}

module.exports = { list, open, look, download };
