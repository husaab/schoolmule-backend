// services/media/shareEmail.js
//
// "… shared 'Events' with you": one email a person for each share, however
// many things were in it, and the same on their phone. Queued with the share
// and built when it is sent (services/email/outbox.js), so a share taken back
// by then sends nothing. The push borrows the messages category: a category of
// its own would need an app release for its Android channel.

const { randomUUID } = require('crypto');
const db = require('../../config/database');
const schoolQueries = require('../../queries/school.queries');
const { PERSON_NAME } = require('../../queries/personName');
const outbox = require('../email/outbox');
const { schoolSender } = require('../email/senderIdentity');
const { renderEmail, schoolBrand, paragraph, button, signOff, schoolContact, escapeHtml } = require('../../templates/emailLayout');
const { getSchoolName } = require('../../utils/schoolUtils');

const KIND = 'media_share';
/** Enough to say whether any of it is still shared. */
const IDS_KEPT = 100;
const MAY = {
  view: 'You can view and download.',
  add: 'You can view, download and add your own photos and files.',
  edit: 'You can view, add, rename, move and delete.',
};

const linkPath = (kind, id) => `/media-library/open?${kind === 'folder' ? 'folder' : 'file'}=${id}`;

async function queue(client, { who, things, level, message, people }) {
  const batch = randomUUID();
  const ids = things.slice(0, IDS_KEPT).map((t) => t.id);
  const count = { files: things.filter((t) => t.kind === 'file').length, folders: things.filter((t) => t.kind === 'folder').length };
  await outbox.enqueue(client, people.filter((p) => p.email).map((p) => ({
    kind: KIND, school: who.school, recipientUserId: p.user_id, recipientEmail: p.email, subjectType: KIND, subjectId: batch,
    dedupeKey: batch, payload: { ids, ...count, level, message }, createdBy: who.userId,
  })));
}

const several = ({ files, folders }) => [
  folders && `${folders} ${folders === 1 ? 'folder' : 'folders'}`, files && `${files} ${files === 1 ? 'file' : 'files'}`,
].filter(Boolean).join(' and ');

const mediaShareHandler = {
  async build(job) {
    const { ids = [], files = 0, folders = 0, level = 'view', message = '' } = job.payload ?? {};
    const { rows: things } = await db.query(
      `SELECT DISTINCT COALESCE(f.folder_id, i.item_id) AS id, CASE WHEN f.folder_id IS NULL THEN 'file' ELSE 'folder' END AS kind, COALESCE(f.name, i.file_name) AS name
         FROM media_library_shares s
         LEFT JOIN media_library_folders f ON f.folder_id = s.folder_id AND f.deleted_at IS NULL
         LEFT JOIN media_library_items i ON i.item_id = s.item_id AND i.deleted_at IS NULL
         JOIN users u ON u.user_id = $1 AND u.school = s.school AND u.is_archived IS NOT TRUE
         JOIN media_library_settings m ON m.school = s.school AND m.enabled
        WHERE s.school = $2 AND (s.folder_id = ANY($3::uuid[]) OR s.item_id = ANY($3::uuid[])) AND (s.user_id = $1 OR s.user_id IS NULL)
          AND COALESCE(f.folder_id, i.item_id) IS NOT NULL`, [job.recipient_user_id, job.school, ids]);
    if (things.length === 0) return { skip: 'Not shared any more' };
    const { rows: [sender] } = await db.query(`SELECT ${PERSON_NAME('u')} AS name FROM users u WHERE u.user_id = $1`, [job.created_by]);
    const from = sender?.name || 'Someone at your school';
    const one = files + folders === 1 ? things[0] : null;
    const what = one ? `“${one.name}”` : several({ files, folders });
    const path = one ? linkPath(one.kind, one.id) : '/media-library?view=shared';
    const title = `${from} shared ${what} with you`;
    const { rows: [schoolInfo] } = await db.query(schoolQueries.selectSchoolByCode, [job.school]);
    const schoolName = getSchoolName(job.school);
    const html = renderEmail({
      brand: schoolBrand(schoolInfo || null, schoolName),
      heading: title,
      preheader: message || MAY[level],
      content: [
        ...(message ? [paragraph(escapeHtml(message).replace(/\n/g, '<br>'))] : []),
        paragraph(escapeHtml(one?.kind === 'file' && level === 'add' ? MAY.view : MAY[level])),
        button(one ? 'Open it in SchoolMule' : 'Open Shared with me', `${process.env.FRONTEND_URL || ''}${path}`),
        signOff(schoolName),
      ].join(''),
      footer: schoolContact(schoolInfo || null, schoolName),
    });
    return {
      message: { ...schoolSender({ school: job.school, schoolInfo: schoolInfo || null, role: 'academics' }), to: [job.recipient_email], subject: title, html },
      sentContent: { files, folders, level },
      push: { category: 'messages', title, body: message || MAY[level], path },
    };
  },
};

module.exports = { KIND, queue, linkPath, mediaShareHandler };
