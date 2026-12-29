// services/email/capNotice.js
//
// Tells SchoolMule's owner that a trial school reached its daily email cap.

const db = require('../../config/database');
const logger = require('../../logger');
const { tellOwner } = require('./ownerNotice');
const { paragraph, finePrint, facts, escapeHtml } = require('../../templates/emailLayout');
const { dailyEmailCap } = require('../schoolSignup/rules');

const selectSchool = `
  SELECT s.name, (SELECT u.email FROM users u WHERE u.user_id = s.created_by_user_id) AS founder_email
  FROM schools s WHERE s.school_code::text = $1
`;

/** A school is at its daily email cap. Never throws. */
async function noticeEmailCap(school) {
  try {
    const { rows: [{ name, founder_email: founder }] } = await db.query(selectSchool, [school]);
    const now = 'Its other emails wait until tomorrow. None are lost.';
    await tellOwner({
      kind: `email-cap:${school}`,
      title: `${name} reached today's email limit`,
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
      ].join(''),
      push: now,
      pushKind: 'school_email_cap',
    });
  } catch (err) {
    logger.error({ err, school }, 'Email limit notice to the owner failed');
  }
}

module.exports = { noticeEmailCap };
