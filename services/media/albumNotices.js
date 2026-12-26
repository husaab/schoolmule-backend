// services/media/albumNotices.js
//
// Telling families about an album: one email and one notification a parent for
// the whole album, never one a photo or a child. It waits until what they'd
// open is ready (the media worker makes the copies), an hour at most. The email
// follows "Photo albums" in a parent's email preferences, the notification the
// Announcements switch on their phone. The email holds no photo: anyone may see
// an inbox.

const db = require('../../config/database');
const schoolQueries = require('../../queries/school.queries');
const { inTransaction } = require('../../utils/transaction');
const { PERSON_NAME } = require('../../queries/personName');
const outbox = require('../email/outbox');
const pushQueue = require('../push/pushQueue');
const { schoolSender } = require('../email/senderIdentity');
const { renderEmail, schoolBrand, paragraph, finePrint, button, signOff, schoolContact, escapeHtml } = require('../../templates/emailLayout');
const { signEmailLoginToken, emailLoginUrl } = require('../../utils/emailLoginLink');
const { getSchoolName } = require('../../utils/schoolUtils');
const { IN_AUDIENCE, PARENT_SEES, FAMILIES_ON, THINGS, READY, COMING } = require('./albumRules');

const KIND = 'media_album';
const LONGEST_WAIT = "INTERVAL '1 hour'";

const albumPath = (albumId) => `/parent/photos?album=${albumId}`;

/** "12 new photos and 1 new video". */
const several = (photos, videos, word = '') => [
  photos && `${photos} ${word}${photos === 1 ? 'photo' : 'photos'}`, videos && `${videos} ${word}${videos === 1 ? 'video' : 'videos'}`,
].filter(Boolean).join(' and ');

/** Every album whose families are waiting to hear and whose copies are ready. Called by the media worker between jobs. @returns how many albums */
async function tellDue() {
  const { rows: due } = await db.query(
    `${THINGS(`a.tell_asked_at IS NOT NULL AND ${FAMILIES_ON}`)}
     SELECT a.album_id, a.school::text AS school, a.title, a.share_no, a.tell_asked_at::text AS asked, a.tell_kind, a.shared_by,
            count(i.item_id) FILTER (WHERE ${READY('i')} AND i.kind = 'photo' AND (a.tell_kind = 'new' OR d.decided_at > a.told_at))::int AS photos,
            count(i.item_id) FILTER (WHERE ${READY('i')} AND i.kind = 'video' AND (a.tell_kind = 'new' OR d.decided_at > a.told_at))::int AS videos,
            COALESCE(bool_or(${COMING('i')}), FALSE) AS coming, a.tell_asked_at < NOW() - ${LONGEST_WAIT} AS late
       FROM media_library_albums a
       LEFT JOIN things t ON t.album_id = a.album_id AND t.state = 'shown'
       LEFT JOIN media_library_items i ON i.item_id = t.item_id
       LEFT JOIN media_library_album_items d ON d.album_id = t.album_id AND d.item_id = t.item_id
      WHERE a.tell_asked_at IS NOT NULL AND a.stopped_at IS NULL AND ${FAMILIES_ON}
      GROUP BY a.album_id`);
  let told = 0;
  for (const album of due) {
    if (album.coming && !(album.late && album.photos + album.videos > 0)) continue;
    if (await tellOne(album)) told += 1;
  }
  return told;
}

async function tellOne(album) {
  const { photos, videos } = album;
  const people = await inTransaction(async (client) => {
    // Whoever takes it off the list tells them: two workers can't both.
    const { rowCount } = await client.query(
      'UPDATE media_library_albums SET tell_asked_at = NULL, told_at = CASE WHEN $3 THEN NOW() ELSE told_at END WHERE album_id = $1 AND tell_asked_at = $2::timestamptz AND stopped_at IS NULL',
      [album.album_id, album.asked, photos + videos > 0]);
    // Nothing of it is left to see.
    if (!rowCount || photos + videos === 0) return null;
    const { rows } = await client.query(
      `SELECT DISTINCT u.user_id, u.email FROM media_library_albums a JOIN users u ON u.school = a.school AND u.is_archived IS NOT TRUE AND u.password <> '!'
        WHERE a.album_id = $1 AND ${PARENT_SEES('u.user_id')} AND u.user_id IS DISTINCT FROM a.shared_by`, [album.album_id]);
    const round = `${album.album_id}:${album.share_no}:${album.tell_kind}:${album.asked}`;
    await outbox.enqueue(client, rows.filter((p) => p.email).map((p) => ({
      kind: KIND, school: album.school, recipientUserId: p.user_id, recipientEmail: p.email, subjectType: KIND, subjectId: album.album_id,
      dedupeKey: round, payload: { kind: album.tell_kind, photos, videos }, createdBy: album.shared_by,
    })));
    return { rows, round };
  });
  if (!people) return false;
  await pushQueue.enqueue(people.rows.map((p) => ({
    recipientId: p.user_id, kind: KIND, category: 'announcements', dedupeKey: `album:${people.round}`,
    title: album.tell_kind === 'more' ? 'New photos' : 'New photo album', subtitle: getSchoolName(album.school),
    body: album.tell_kind === 'more' ? `${several(photos, videos, 'new ')} in “${album.title}”` : `“${album.title}”: ${several(photos, videos)}`,
    path: albumPath(album.album_id),
  })));
  return true;
}

const mediaAlbumHandler = {
  async build(job) {
    const { kind = 'new', photos = 0, videos = 0 } = job.payload ?? {};
    const { rows: [album] } = await db.query(
      `SELECT a.title, a.message, u.role::text AS role, ${PERSON_NAME('b')} AS sender, COALESCE(np.photo_albums, TRUE) AS wanted,
              (SELECT s.student_id FROM parent_students ps JOIN students s ON s.student_id = ps.student_id WHERE ps.parent_id = u.user_id AND ${IN_AUDIENCE('s')} LIMIT 1) AS student_id
         FROM media_library_albums a JOIN users u ON u.user_id = $2 AND u.is_archived IS NOT TRUE AND lower(u.email) = $3
         LEFT JOIN users b ON b.user_id = a.shared_by LEFT JOIN notification_prefs np ON np.user_id = u.user_id
        WHERE a.album_id = $1 AND a.stopped_at IS NULL AND ${FAMILIES_ON} AND ${PARENT_SEES('u.user_id')}`, [job.subject_id, job.recipient_user_id, job.recipient_email]);
    if (!album) return { skip: 'Not shared with them any more' };
    if (!album.wanted) return { skip: 'Photo album emails are off' };
    const path = albumPath(job.subject_id);
    // A staff account that is also a parent signs in the usual way.
    const link = (next) => (album.role === 'PARENT'
      ? emailLoginUrl({ token: signEmailLoginToken({ userId: job.recipient_user_id, studentId: album.student_id, email: job.recipient_email }), next })
      : `${process.env.FRONTEND_URL || ''}${next}`);
    const { rows: [schoolInfo] } = await db.query(schoolQueries.selectSchoolByCode, [job.school]);
    const schoolName = getSchoolName(job.school);
    const more = kind === 'more';
    const title = more ? `New photos in “${album.title}”` : `New photo album: ${album.title}`;
    const count = several(photos, videos, more ? 'new ' : '');
    const html = renderEmail({
      brand: schoolBrand(schoolInfo || null, schoolName),
      heading: title,
      preheader: `${count} from ${schoolName}`,
      content: [
        paragraph(escapeHtml(`${schoolName} shared ${count} with you.`)),
        ...(album.message && !more ? [paragraph(escapeHtml(album.message).replace(/\n/g, '<br>'))] : []),
        button('Open the album', link(path)),
        finePrint(`<a href="${escapeHtml(link('/parent/notifications'))}">Choose which emails you get</a>.`),
        signOff(schoolName),
      ].join(''),
      footer: schoolContact(schoolInfo || null, schoolName),
    });
    return {
      message: { ...schoolSender({ school: job.school, schoolInfo: schoolInfo || null, role: 'academics' }), to: [job.recipient_email], subject: title, html },
      sentContent: { kind, photos, videos },
    };
  },
};

module.exports = { KIND, albumPath, tellDue, mediaAlbumHandler };
