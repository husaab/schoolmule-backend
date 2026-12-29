// services/schoolSignup/emails.js
//
// The emails of a self-serve sign-up, all in SchoolMule's own voice and all
// sent at once (the email queues need a school):
//   sendCode           the 6-digit code that proves an address
//   sendAccountExists  to an address that already has an account, instead of a code
//   sendWelcome        to the founder, once the school exists
//   noticeOwner        to SchoolMule's owner (email and push), once the school exists
//   noticeCap          to the owner too, when one of the day's limits is reached
//
// The first two go to an address someone typed on a public page, so they carry
// nothing that person typed: a name there would let anyone send their own
// words to a stranger from our address. The code is never in a subject:
// subjects are logged.

const db = require('../../config/database');
const logger = require('../../logger');
const adminUserQueries = require('../../queries/adminUser.queries');
const { getResend, sendOrThrow, sendSafely } = require('../../utils/emailUtils');
const { siteUrl } = require('../../utils/siteQr');
const { platformSender } = require('../email/senderIdentity');
const { tellOwner } = require('../email/ownerNotice');
const {
  COLORS, SCHOOLMULE_BRAND, renderEmail, paragraph, finePrint, button, buttonRow, bigCode, facts, escapeHtml,
} = require('../../templates/emailLayout');
const { CODE_TTL_MINUTES, TRIAL_DAYS, SIZE_LABELS, maxCodesPerDay, maxSchoolsPerDay } = require('./rules');

const appUrl = (path) => `${siteUrl()}${path}`;
/** An address as people say it: "schoolmule.ca/signup/maplegrove". */
const spoken = (path) => appUrl(path).replace(/^https?:\/\//, '');
const link = (label, path) => `<a href="${escapeHtml(appUrl(path))}" target="_blank" style="color:${COLORS.button};">${escapeHtml(label)}</a>`;

/** Throws when the email is refused: without it the person is stuck. */
const sendCode = ({ to, code }) => sendOrThrow(getResend(), {
  ...platformSender('verify'),
  to,
  subject: 'Your SchoolMule code',
  html: renderEmail({
    brand: SCHOOLMULE_BRAND,
    heading: 'Confirm your email',
    preheader: `Your code works for ${CODE_TTL_MINUTES} minutes.`,
    content: [
      paragraph('Type this code on the page where you started your school:'),
      bigCode(code),
      finePrint(`It works for ${CODE_TTL_MINUTES} minutes. SchoolMule will never ask you for it by phone or email. If you didn't ask for a code, you can ignore this email: nothing happens without it.`),
    ].join(''),
  }),
});

/** Throws when the email is refused, like sendCode, so the two can't be told apart. */
const sendAccountExists = ({ to }) => sendOrThrow(getResend(), {
  ...platformSender('verify'),
  to,
  subject: 'You already have a SchoolMule account',
  html: renderEmail({
    brand: SCHOOLMULE_BRAND,
    heading: 'You already have an account',
    preheader: 'Sign in with this email address instead.',
    content: [
      paragraph('Someone asked to start a new school on SchoolMule with this email address. It already has an account, so there is no code to type: sign in instead.'),
      button('Sign in', appUrl('/login')),
      paragraph(`Can't remember your password? ${link('Choose a new one', '/forgot-password')}.`),
      finePrint("Each email address belongs to one school. To start another school, use a different address. If this wasn't you, you can ignore this email."),
    ].join(''),
  }),
});

const NEXT_STEPS = (linkName) => [
  ['Add your students', 'Their names and grades are enough to begin.'],
  ['Invite your staff', 'Each person gets an email to set up their account.'],
  ['Share your sign-up page', `Staff and parents ask to join at ${link(spoken(`/signup/${linkName}`), `/signup/${linkName}`)}, and you approve each one.`],
].map(([title, text], i) => paragraph(`<strong>${i + 1}. ${title}</strong><br>${text}`)).join('');

/**
 * The founder's welcome. Someone who used a code has no password yet, and the
 * sign-in page has no codes, so theirs also carries a link to choose one.
 * Never throws; true when it was sent.
 */
async function sendWelcome({ user, school }) {
  const linkName = school.code.toLowerCase();
  try {
    const buttons = [{ label: 'Open SchoolMule', url: appUrl('/get-started') }];
    let nextTime = `Next time, sign in with Continue with Google as ${escapeHtml(user.email)}.`;
    if (!user.google_sub) {
      const { rows: [{ token }] } = await db.query(adminUserQueries.createInviteToken, [user.user_id]);
      buttons.push({ label: 'Choose a password', url: appUrl(`/reset-password?token=${token}`) });
      nextTime = `Choose a password so you can sign in next time, with ${escapeHtml(user.email)}. That link works for 7 days. After that, use "Forgot password" on the sign-in page to get a new one.`;
    }
    return await sendSafely(getResend(), {
      ...platformSender('notification'),
      to: user.email,
      subject: `${school.name} is ready`,
      html: renderEmail({
        brand: SCHOOLMULE_BRAND,
        heading: `${school.name} is ready`,
        preheader: 'Three things to do next.',
        content: [
          paragraph(`Hi ${escapeHtml(user.first_name)},`),
          paragraph(`<strong>${escapeHtml(school.name)}</strong> is on SchoolMule, free for ${TRIAL_DAYS} days. Three things to do next:`),
          NEXT_STEPS(linkName),
          buttonRow(buttons),
          finePrint(nextTime),
        ].join(''),
      }),
    }, 'School welcome email failed to send', { school: school.code });
  } catch (err) {
    logger.error({ err, school: school.code }, 'School welcome email failed');
    return false;
  }
}

/** A school joined. Observe lists the ones past the hour's limit. */
const noticeOwner = ({ user, school }) => tellOwner({
  kind: `school:${school.code}`,
  pushKind: 'school_signup',
  title: `New school: ${school.name}`,
  heading: `${school.name} joined`,
  preheader: `Made on the website by ${user.email}.`,
  content: paragraph('A school signed itself up on the website.') + facts([
    ['School', escapeHtml(school.name)],
    ['Link name', escapeHtml(school.code.toLowerCase())],
    ['Founder', escapeHtml(user.email)],
    ['Students', escapeHtml(SIZE_LABELS[school.sizeBand])],
    ['Grades', escapeHtml((school.gradesOffered || []).join(', '))],
  ]),
  push: `${user.email}, ${SIZE_LABELS[school.sizeBand]} students`,
});

const CAPS = {
  codes: {
    title: "Today's limit on sign-up codes is reached",
    now: 'Nobody new can get a code by email until tomorrow. Continue with Google still works.',
    setting: 'SELF_SERVE_MAX_CODES_PER_DAY',
    limit: maxCodesPerDay,
  },
  schools: {
    title: "Today's limit on new schools is reached",
    now: 'The website says you are not taking new schools online until tomorrow, and offers a demo instead.',
    setting: 'SELF_SERVE_MAX_SCHOOLS_PER_DAY',
    limit: maxSchoolsPerDay,
  },
};

/** One of the day's limits is reached. @param {'codes'|'schools'} cap */
const noticeCap = (cap) => {
  const { title, now, setting, limit } = CAPS[cap];
  return tellOwner({
    kind: `cap:${cap}`,
    pushKind: 'school_signup',
    title,
    preheader: now,
    content: paragraph(now) + facts([['Limit', `${limit()} a day`], ['Setting', setting]])
      + finePrint('Check in Observe that the sign-ups look real before you raise it.'),
    push: now,
  });
};

module.exports = { sendCode, sendAccountExists, sendWelcome, noticeOwner, noticeCap };
