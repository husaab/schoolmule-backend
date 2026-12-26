// services/media/albumRules.js
//
// What an album holds and who may see it, as SQL. Staff screens, the parent
// portal, emails and the worker all read it from here, so they can't disagree.
//
//   IN_AUDIENCE(s)   student `s` is in the audience of album `a`
//   PARENT_SEES(u)   parent account `u` has a child in it, and still has a
//                    child at the school
//   THINGS(where)    WITH … things(album_id, item_id, state): every photo and
//                    video in the albums that match, 'shown', 'hidden' or
//                    'waiting'
//   READY(i)         families can be given item `i`: its clean copies exist
//
// And what the rest of the library asks of albums: who a folder is shared
// with, whether families see a file, and what a move or a delete takes from
// them (`decided`, `afterChange`).

const db = require('../../config/database');
const { LIVE } = require('./places');

/** Like an announcement's (queries/announcement.queries): worked out when asked, so a child who changes class changes with it. */
const IN_AUDIENCE = (s) => `
  (${s}.school = a.school AND ${s}.is_archived IS NOT TRUE AND (a.school_year_id IS NULL OR ${s}.school_year_id = a.school_year_id) AND (
     a.scope = 'school'
  OR (a.scope = 'grade' AND ${s}.grade::text = ANY(a.grades))
  OR (a.scope = 'class' AND EXISTS (SELECT 1 FROM class_students cs WHERE cs.class_id = ANY(a.class_ids) AND cs.student_id = ${s}.student_id))))`;

/** Last year's album stays open to a family that is still at the school, not to one that left. */
const STILL_HERE = (u) => `
  EXISTS (SELECT 1 FROM parent_students hp JOIN students hs ON hs.student_id = hp.student_id
           WHERE hp.parent_id = ${u} AND hs.school = a.school AND hs.is_archived IS NOT TRUE
             AND (hs.school_year_id IS NULL OR hs.school_year_id = COALESCE((SELECT hy.school_year_id FROM school_years hy WHERE hy.school = a.school AND hy.is_active), hs.school_year_id)))`;

const PARENT_SEES = (u) => `
  (EXISTS (SELECT 1 FROM parent_students ps JOIN students s ON s.student_id = ps.student_id WHERE ps.parent_id = ${u} AND ${IN_AUDIENCE('s')})
   AND ${STILL_HERE(u)})`;

const FAMILIES_ON = `EXISTS (SELECT 1 FROM media_library_settings m WHERE m.school = a.school AND m.enabled AND m.families_enabled)`;

/**
 * `since`: when a file last arrived in the album: itself, or a folder around
 * it. A decision from before then was about another place, so it waits again.
 */
const THINGS = (where) => `
  WITH RECURSIVE tree AS (
    SELECT a.album_id, a.folder_id, a.with_subfolders, '-infinity'::timestamptz AS since, 1 AS n
      FROM media_library_albums a JOIN media_library_folders f ON f.folder_id = a.folder_id AND f.deleted_at IS NULL
     WHERE a.stopped_at IS NULL AND ${where}
    UNION ALL
    SELECT t.album_id, f.folder_id, TRUE, GREATEST(t.since, f.placed_at), t.n + 1
      FROM media_library_folders f JOIN tree t ON f.parent_id = t.folder_id AND t.with_subfolders
     WHERE f.deleted_at IS NULL AND t.n < 100
  ), things AS (
    SELECT t.album_id, i.item_id, GREATEST(t.since, i.placed_at) AS arrived_at,
           CASE WHEN d.decided_at >= GREATEST(t.since, i.placed_at) THEN d.state ELSE 'waiting' END AS state
      FROM tree t JOIN media_library_items i ON i.folder_id = t.folder_id AND ${LIVE} AND i.kind IN ('photo', 'video')
      LEFT JOIN media_library_album_items d ON d.album_id = t.album_id AND d.item_id = i.item_id
  )`;

const READY = (i) => `(CASE ${i}.kind WHEN 'video' THEN ${i}.play_path IS NOT NULL ELSE ${i}.family_path IS NOT NULL END)`;
/** Its copy is still to come (not given up on). */
const COMING = (i) => `(NOT ${READY(i)} AND NOT EXISTS (SELECT 1 FROM media_library_jobs j
  WHERE j.item_id = ${i}.item_id AND j.job = CASE ${i}.kind WHEN 'video' THEN 'video' ELSE 'family' END AND j.state = 'failed'))`;

const CLASS_LABEL = (c) => `CASE WHEN ${c}.grade::text IN ('JK', 'SK') THEN ${c}.grade::text ELSE 'Grade ' || ${c}.grade::text END || ' ' || ${c}.subject`;
const gradeLabel = (g) => (g === 'JK' || g === 'SK' ? g : `Grade ${g}`);
/** The names of an album's classes, as an array column. */
const CLASS_NAMES = `COALESCE((SELECT array_agg(${CLASS_LABEL('c')} ORDER BY c.grade::text, c.subject) FROM classes c WHERE c.class_id = ANY(a.class_ids)), '{}')`;
/** "Whole school", "Grade 4 and Grade 5", "Grade 4 Math and 2 more". `row` has scope, grades and class_names. */
function whoLabel({ scope, grades = [], class_names: classes = [] }) {
  if (scope === 'school') return 'Whole school';
  const names = scope === 'grade' ? grades.map(gradeLabel) : classes;
  if (names.length === 0) return 'Nobody';
  return names.length <= 2 ? names.join(' and ') : `${names[0]}, ${names[1]} and ${names.length - 2} more`;
}

const anyAlbums = async (client, school) => (await client.query(
  `SELECT 1 FROM media_library_albums a WHERE a.school = $1 AND a.stopped_at IS NULL AND ${FAMILIES_ON} LIMIT 1`, [school])).rowCount > 0;

/** For the folder list: Map(folderId → { title, who, own, waiting }). `own`: the album is this very folder, not one around it. */
async function folderBadges(school) {
  if (!await anyAlbums(db, school)) return new Map();
  const { rows } = await db.query(
    `${THINGS('a.school = $1')}
     SELECT t.folder_id, t.n = 1 AS own, a.title, a.scope, a.grades, ${CLASS_NAMES} AS class_names,
            CASE WHEN t.n = 1 THEN (SELECT count(*)::int FROM things x WHERE x.album_id = a.album_id AND x.state = 'waiting') ELSE 0 END AS waiting
       FROM tree t JOIN media_library_albums a USING (album_id) ORDER BY t.n DESC`, [school]);
  // A folder's own album last, so it wins over one around it.
  return new Map(rows.map((r) => [r.folder_id, { title: r.title, who: whoLabel(r), own: r.own, waiting: r.waiting }]));
}

/** For files as they are listed: Map(itemId → 'shown' | 'waiting' | 'hidden'), without those in no album. */
async function itemStates(school, ids) {
  if (ids.length === 0 || !await anyAlbums(db, school)) return new Map();
  const { rows } = await db.query(
    `${THINGS('a.school = $1')}
     SELECT item_id, CASE WHEN bool_or(state = 'shown') THEN 'shown' WHEN bool_or(state = 'waiting') THEN 'waiting' ELSE 'hidden' END AS state
       FROM things WHERE item_id = ANY($2::uuid[]) GROUP BY item_id`, [school, ids]);
  return new Map(rows.map((r) => [r.item_id, r.state]));
}

/** Every decision in force before a change: [{ album_id, item_id, state }]. */
async function decided(client, school) {
  if (!await anyAlbums(client, school)) return [];
  return (await client.query(`${THINGS('a.school = $1')} SELECT album_id, item_id, state FROM things WHERE state <> 'waiting'`, [school])).rows;
}

/**
 * After a move or a delete, in the same transaction. A file moved about inside
 * one album keeps what was decided about it. Answers what families can't see
 * any more: { files, albums }, or null.
 */
async function afterChange(client, school, before) {
  if (before.length === 0) return null;
  const albums = before.map((b) => b.album_id);
  const items = before.map((b) => b.item_id);
  await client.query(
    `${THINGS('a.school = $1')}
     UPDATE media_library_album_items d SET decided_at = clock_timestamp()
       FROM unnest($2::uuid[], $3::uuid[]) AS b(album_id, item_id) JOIN things t USING (album_id, item_id)
      WHERE d.album_id = b.album_id AND d.item_id = b.item_id AND t.state = 'waiting'`, [school, albums, items]);
  const { rows: now } = await client.query(`${THINGS('a.school = $1')} SELECT album_id, item_id FROM things WHERE state = 'shown'`, [school]);
  const still = new Set(now.map((r) => `${r.album_id}${r.item_id}`));
  const lost = before.filter((b) => b.state === 'shown' && !still.has(`${b.album_id}${b.item_id}`));
  return lost.length === 0 ? null : { files: new Set(lost.map((b) => b.item_id)).size, albums: new Set(lost.map((b) => b.album_id)).size };
}

module.exports = { CLASS_LABEL, CLASS_NAMES, whoLabel, folderBadges, itemStates, decided, afterChange, IN_AUDIENCE, PARENT_SEES, STILL_HERE, FAMILIES_ON, THINGS, READY, COMING };
