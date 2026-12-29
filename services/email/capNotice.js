// services/email/capNotice.js
//
// Tells SchoolMule's owner, by email and push, that a trial school reached its
// daily email cap: once a Toronto day for each school. It shares owner_notices
// (and its limit on notices an hour) with the news about sign-ups in
// services/schoolSignup/emails.js, whose claim this repeats: news refused for
// the hour isn't marked, so it can still go out later that day.

const db = require('../../config/database');
const logger = require('../../logger');
const { getResend, sendSafely } = require('../../utils/emailUtils');
const { platformSender } = require('./senderIdentity');
const notifier = require('../observe/alerts/notifier');
const ownerPush = require('../observe/alerts/ownerPush');
const { withTimeout } = require('../observe/alerts/withTimeout');
const { SCHOOLMULE_BRAND, renderEmail, paragraph, finePrint, button, facts, escapeHtml } = require('../../templates/emailLayout');
const { MAX_OWNER_NOTICES_PER_HOUR, dailyEmailCap } = require('../schoolSignup/rules');

// owner_notices.kind is this followed by the school's code.
const KIND = 'email-cap:';
// The queues wait for this, and other schools' emails are in them.
const TIMEOUT_MS = 15 * 1000;

const claimNotice = `
  INSERT INTO owner_notices (kind, day)
  SELECT $1::text, (NOW() AT TIME ZONE 'America/Toronto')::date
  WHERE (SELECT count(*) FROM owner_notices WHERE sent_at > NOW() - interval '1 hour') < $2::int
  ON CONFLICT (kind, day) DO NOTHING
  RETURNING kind
`;

const selectSchool = `
  SELECT s.name, (SELECT u.email FROM users u WHERE u.user_id = s.created_by_user_id) AS founder_email
  FROM schools s WHERE s.school_code::text = $1
`;

async function tellOwner(school) {
  const { rows } = await db.query(claimNotice, [`${KIND}${school}`, MAX_OWNER_NOTICES_PER_HOUR]);
  if (!rows.length) return;
  const { rows: [{ name, founder_email: founder }] } = await db.query(selectSchool, [school]);
  const title = `${name} reached today's email limit`;
  const now = 'Its other emails wait until tomorrow. None are lost.';
  const to = notifier.recipients();
  if (to.length) {
    await sendSafely(getResend(), {
      ...platformSender('alerts'),
      to,
      subject: title,
      html: renderEmail({
        brand: SCHOOLMULE_BRAND,
        heading: title,
        preheader: now,
        content: [
          paragraph(now),
          facts([
            ['School', escapeHtml(name)],
            ...(founder ? [['Founder', escapeHtml(founder)]] : []),
            ['Limit', `${dailyEmailCap()} emails a day`],
            ['Setting', 'SELF_SERVE_DAILY_EMAIL_CAP'],
          ]),
          finePrint("The limit is for schools that made themselves and are on a trial. If this one's emails don't look right, suspend it in Observe."),
          button('Open in Observe', `${process.env.FRONTEND_URL || ''}/observe/schools`),
        ].join(''),
      }),
    }, 'Email limit notice to the owner failed to send', { school });
  }
  await ownerPush.refresh(Date.now(), { force: true });
  await ownerPush.send({ title, body: now, path: '/observe/schools', kind: 'school_email_cap' });
}

/** A school is at its daily email cap. Never throws, and never takes longer than TIMEOUT_MS. */
async function noticeEmailCap(school) {
  try {
    await withTimeout(tellOwner(school), TIMEOUT_MS, 'Email limit notice');
  } catch (err) {
    logger.error({ err, school }, 'Email limit notice to the owner failed');
  }
}

module.exports = { noticeEmailCap, KIND };
