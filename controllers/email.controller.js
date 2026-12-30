// src/controllers/email.controller.js
const logger = require('../logger');
const { getContactEmailHTML, getTicketEmailHTML } = require('../templates/emailTemplate');
const { getResend, sendOrThrow } = require('../utils/emailUtils');
const { platformSender } = require('../services/email/senderIdentity');
const { getSchoolName } = require('../utils/schoolUtils');

// The website's contact form and the app's Help and contact page both go to the
// address people are shown, with a blind copy to the support inbox
// (SUPPORT_EMAIL) so it reaches the founder too.
const CONTACT_INBOX = 'info@schoolmule.ca';
const toSchoolMule = () => {
  const copy = process.env.SUPPORT_EMAIL;
  return { to: CONTACT_INBOX, bcc: copy && copy.toLowerCase() !== CONTACT_INBOX ? copy : undefined };
};

// What the message is about, as the page's own words (the web's and the app's
// lib/supportContact.ts). App builds from before 'question' send 'other' and
// 'feature_request'; a topic not listed here is written as it came.
const TOPICS = {
  bug_report: "Something isn't working",
  question: 'Question',
  account_issue: 'Account',
  feature_request: 'Idea',
  other: 'Other',
};

async function sendContactEmail(req, res) {
  const { name, email, message } = req.body;
  if (!name || !email || !message) {
    return res.status(400).json({ success:false, message:'Missing name, email or message' });
  }

  const html = getContactEmailHTML({ name, email, message });

  try {
    // Reply-To is the visitor, so a reply from either inbox goes straight back to them.
    await sendOrThrow(getResend(), {
      ...platformSender('contact', { replyTo: email }),
      ...toSchoolMule(),
      subject: `SchoolMule Contact Form: ${name}`,
      html
    });
  } catch (error) {
    // A visitor's message is lost if this fails, so make the failure visible.
    logger.error({ err: error, email }, 'Contact form email failed to send');
    return res.status(500).json({ success:false, message:'Your message could not be sent. Please try again in a moment.' });
  }

  return res.status(200).json({ success:true, message:'Contact email sent' });
}

/**
 * POST /api/email/ticket
 * Authenticated users only: Help and contact (/support), web and app.
 * Body: { issueType, description, contactEmail }. Who it is from (name, role,
 * school, account email) is the session's: older clients also send `username`
 * and `school`, which are ignored.
 */
async function sendTicketEmail(req, res) {
  const { issueType, contactEmail } = req.body;
  const description = String(req.body.description ?? '').trim();
  if (!issueType || !description || !contactEmail) {
    return res.status(400).json({ success: false, message: 'Missing fields' });
  }
  // An address that can't be replied to comes back without a Reply-To.
  const sender = platformSender('support', { replyTo: contactEmail });
  if (!sender.replyTo) {
    return res.status(400).json({ success: false, message: 'Enter an email address we can reply to.' });
  }

  const { username, role, email: accountEmail } = req.user;
  const school = getSchoolName(req.user.school);
  const topic = TOPICS[issueType] || String(issueType);

  try {
    await sendOrThrow(getResend(), {
      ...sender,
      ...toSchoolMule(),
      subject: `${topic}: ${username}, ${school}`,
      html: getTicketEmailHTML({ username, role, school, topic, description, contactEmail, accountEmail }),
    });
  } catch (error) {
    logger.error({ err: error, school: req.user.school, username }, 'Support ticket email failed to send');
    return res.status(500).json({ success: false, message: 'Your message could not be sent. Please try again in a moment.' });
  }

  return res.status(200).json({ success: true, message: 'Support ticket submitted' });
}

module.exports = {
  sendContactEmail,
  sendTicketEmail,
};
