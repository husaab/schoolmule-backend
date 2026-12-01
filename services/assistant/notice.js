// services/assistant/notice.js
//
// The notice people read before Muley's first answer: what it sends to
// OpenAI, and that it can be wrong (Apple 5.1.2(i)). Teachers and admins share
// one text (STAFF), parents have their own (PARENT). The words live in the
// clients (web and app: lib/muley/notice.ts); these numbers say which text is
// current. Change the text there, bump its number here and there, and everyone
// reads it once more before their next question.

const db = require('../../config/database');
const queries = require('../../queries/assistant.queries');

const NOTICE_VERSIONS = Object.freeze({ STAFF: 1, PARENT: 1 });

/** The notice a person's active view reads: ADMIN and TEACHER share STAFF. */
const noticeView = (view) => (view === 'PARENT' ? 'PARENT' : 'STAFF');

const currentVersion = (view) => NOTICE_VERSIONS[noticeView(view)];

/** Whether the person has accepted their view's current notice. */
async function accepted(userId, view) {
  const { rows } = await db.query(queries.selectNoticeAcceptance, [userId, noticeView(view), currentVersion(view)]);
  return rows.length > 0;
}

/**
 * Records that the person pressed Continue on `version`, the notice their
 * client showed. Anything but the current version is refused, so a client
 * with older words can't accept the current ones.
 */
async function accept(userId, view, version) {
  if (version !== currentVersion(view)) {
    const error = new Error('That notice is out of date.');
    error.code = 'NOTICE_OUTDATED';
    throw error;
  }
  await db.query(queries.insertNoticeAcceptance, [userId, noticeView(view), version]);
}

module.exports = { NOTICE_VERSIONS, noticeView, currentVersion, accepted, accept };
