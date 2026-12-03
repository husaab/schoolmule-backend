// services/invites/sendInvite.js
//
// The one way an account invitation is emailed, so an invite from Admin Panel
// → Users and one from Observe → Schools always look alike: a 7-day link to
// /reset-password?token=…&invite=1, a co-branded email in the school's name
// (From "Greenhill Islamic School" <academics@…>), subject "You're invited to
// join Greenhill Islamic School as a teacher".
//
// Throws when Resend refuses the email; the account exists either way and
// "Resend invite" recovers.

const db = require('../../config/database');
const adminUserQueries = require('../../queries/adminUser.queries');
const schoolQueries = require('../../queries/school.queries');
const { getInviteEmailHTML, inviteSubject } = require('../../templates/emailTemplate');
const { getResend, sendOrThrow } = require('../../utils/emailUtils');
const { schoolSender, platformSender } = require('../email/senderIdentity');
const { getSchoolName } = require('../../utils/schoolUtils');
const { PERSON_NAME } = require('../../queries/personName');

const selectInviterName = `SELECT ${PERSON_NAME('u')} AS name FROM users u WHERE u.user_id = $1`;

/** How the invite names the person who sent it ("Mrs. Amal Haddad"), or null. */
async function inviterName(userId) {
  if (!userId) return null;
  const { rows } = await db.query(selectInviterName, [userId]);
  return rows[0]?.name || null;
}

/**
 * @param {object} p
 * @param {object} p.user          the invited users row (user_id, email, first_name, school, role)
 * @param {string} [p.invitedBy]   the inviter's display name (Admin Panel invites)
 * @param {boolean} [p.fromPlatform] sent from Observe: "SchoolMule invited you", replies to SchoolMule
 * @param {boolean} [p.firstAdmin] the school has no administrator yet
 */
async function sendInvite({ user, invitedBy = null, fromPlatform = false, firstAdmin = false }) {
  const [{ rows: tokenRows }, { rows: schoolRows }] = await Promise.all([
    db.query(adminUserQueries.createInviteToken, [user.user_id]),
    db.query(schoolQueries.selectSchoolByCode, [user.school]),
  ]);
  const schoolInfo = schoolRows[0] || null;
  const schoolName = schoolInfo?.name || getSchoolName(user.school);

  const url = `${process.env.FRONTEND_URL}/reset-password?token=${tokenRows[0].token}&invite=1`;
  const html = getInviteEmailHTML({
    name: user.first_name,
    schoolName,
    schoolInfo,
    invitedBy,
    role: user.role,
    url,
    email: user.email,
    firstAdmin,
    fromPlatform,
  });

  const sender = schoolSender({ school: user.school, schoolInfo, role: 'academics' });
  // The first admin has no one at the school to ask yet: replies reach SchoolMule.
  if (fromPlatform) sender.replyTo = platformSender('verify').replyTo;

  await sendOrThrow(getResend(), {
    ...sender,
    to: user.email,
    subject: inviteSubject({ schoolName, role: user.role }),
    html,
  });
}

module.exports = { sendInvite, inviterName };
