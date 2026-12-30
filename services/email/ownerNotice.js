// services/email/ownerNotice.js
//
// One piece of news for SchoolMule's owner, by email and push: a school joined,
// one of the day's sign-up limits is reached, a trial school is at its email
// cap. Once a Toronto day for each kind of news, and so many of any kind an
// hour; what is refused is dropped. It opens Observe → Schools, where all of it
// can be seen.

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

/** May this kind of news go out now? True for one caller a day. */
async function claimNotice(kind) {
  const { rows } = await db.query(claim, [kind, MAX_OWNER_NOTICES_PER_HOUR]);
  return rows.length > 0;
}

/**
 * Never throws.
 * @param {{ kind: string, title: string, heading?: string, preheader: string, content: string, push: string, pushKind: string }} news
 *   `kind` is what is told once a day; `content` is trusted HTML; `push` the notification's text
 */
async function tellOwner({ kind, title, heading = title, preheader, content, push, pushKind }) {
  try {
    if (!(await claimNotice(kind))) return;
    const to = notifier.recipients();
    if (to.length) {
      await sendSafely(getResend(), {
        ...platformSender('alerts'),
        to,
        subject: title,
        html: renderEmail({ brand: SCHOOLMULE_BRAND, heading, preheader, content: content + button('Open in Observe', `${siteUrl()}${PAGE}`) }),
      }, 'A notice to the owner failed to send', { kind });
    }
    await ownerPush.refresh(Date.now(), { force: true });
    await ownerPush.send({ title, body: push, path: PAGE, kind: pushKind });
  } catch (err) {
    logger.error({ err, kind }, 'A notice to the owner failed');
  }
}

module.exports = { tellOwner };
