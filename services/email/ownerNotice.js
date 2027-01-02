// services/email/ownerNotice.js
//
// One piece of news for SchoolMule's owner, by email and push: a school joined,
// one of the day's sign-up limits is reached, a trial school is at its email
// cap. Once a Toronto day for each kind of news, and so many of any kind an
// hour; what is refused is dropped, unless it is urgent (a school is being
// charged twice), which the hour's limit doesn't hold back. It opens Observe →
// Schools, where all of it can be seen.

const db = require('../../config/database');
const logger = require('../../logger');
const { getResend, sendSafely } = require('../../utils/emailUtils');
const { siteUrl } = require('../../utils/siteQr');
const { platformSender } = require('./senderIdentity');
const notifier = require('../observe/alerts/notifier');
const ownerPush = require('../observe/alerts/ownerPush');
const { SCHOOLMULE_BRAND, renderEmail, button } = require('../../templates/emailLayout');
const { MAX_OWNER_NOTICES_PER_HOUR } = require('../schoolSignup/rules');

const PAGE = '/observe/schools';

// One statement says whether this news may go out and marks it as sent, so two
// servers with the same news can't both get it. News refused for the hour isn't
// marked.
const claim = `
  INSERT INTO owner_notices (kind, day)
  SELECT $1::text, (NOW() AT TIME ZONE 'America/Toronto')::date
  WHERE (SELECT count(*) FROM owner_notices WHERE sent_at > NOW() - interval '1 hour') < $2::int
  ON CONFLICT (kind, day) DO NOTHING
  RETURNING kind
`;

const NO_LIMIT = 2_147_483_647;

/** May this kind of news go out now? True for one caller a day. */
async function claimNotice(kind, urgent) {
  const { rows } = await db.query(claim, [kind, urgent ? NO_LIMIT : MAX_OWNER_NOTICES_PER_HOUR]);
  return rows.length > 0;
}

/**
 * Never throws.
 * @param {{ kind: string, title: string, heading?: string, preheader: string, content: string, push: string, pushKind: string, urgent?: boolean }} news
 *   `kind` is what is told once a day; `content` is trusted HTML; `push` the notification's text
 * @returns {Promise<boolean>} whether it went out now
 */
async function tellOwner({ kind, title, heading = title, preheader, content, push, pushKind, urgent = false }) {
  try {
    if (!(await claimNotice(kind, urgent))) return false;
    let emailed = true;
    const to = notifier.recipients();
    if (to.length) {
      emailed = await sendSafely(getResend(), {
        ...platformSender('alerts'),
        to,
        subject: title,
        html: renderEmail({ brand: SCHOOLMULE_BRAND, heading, preheader, content: content + button('Open in Observe', `${siteUrl()}${PAGE}`) }),
      }, 'A notice to the owner failed to send', { kind });
    }
    await ownerPush.refresh(Date.now(), { force: true });
    await ownerPush.send({ title, body: push, path: PAGE, kind: pushKind });
    return emailed;
  } catch (err) {
    logger.error({ err, kind }, 'A notice to the owner failed');
    return false;
  }
}

module.exports = { tellOwner };
