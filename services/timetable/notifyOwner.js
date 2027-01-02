// Tells the platform owner (PLATFORM_OWNER_EMAILS) about the free timetable
// generator, through the shared Resend helper:
//
//   notifyOwner('new_workspace', workspace)   someone saved their work
//   notifyOwner('move_request', workspace)    a school wants to move into SchoolMule
//   notifyOwner('want_more', workspace)       someone wants more free timetables
//   notifyOwner('daily_cap_reached', payload) the public daily build cap was hit
//
// The payload may be a workspace row (snake_case) or its view (camelCase).
// Only the school or organization name, the person, their role, their email
// and the template are read from it (and, for the daily cap, `limit`): never
// the setup, the token or the IP. Callers pass leadOf(row), not the row.
// It resolves true when the email was sent and false otherwise; it never
// throws, so a failed notification is logged and never fails the request.

const logger = require('../../logger');
const { getResend, sendOrThrow } = require('../../utils/emailUtils');
const { platformSender } = require('../email/senderIdentity');
const { withTimeout } = require('../observe/alerts/withTimeout');
const { ownerEmails } = require('../../middleware/requirePlatformOwner');
const { ownerEmail, OWNER_KINDS } = require('../../templates/timetableEmails');

const KINDS = Object.freeze([...OWNER_KINDS]);
const SEND_TIMEOUT_MS = 15 * 1000;

// One line of plain text, at most 200 characters: no line breaks reach a subject.
const clean = (value) => {
  if (typeof value !== 'string') return null;
  const s = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s ? s.slice(0, 200) : null;
};

const first = (payload, ...keys) => keys.map((k) => payload[k]).find((v) => typeof v === 'string' && v.trim()) ?? null;

/** The only fields an owner email may carry. */
function leadOf(payload = {}) {
  const p = payload && typeof payload === 'object' ? payload : {};
  return {
    schoolName: clean(first(p, 'schoolName', 'school_name', 'orgName')),
    personName: clean(first(p, 'personName', 'person_name', 'contactName')),
    role: clean(first(p, 'role')),
    email: clean(first(p, 'email')),
    template: clean(first(p, 'template')),
    // daily_cap_reached: the cap that was reached, a whole number only.
    limit: Number.isInteger(p.limit) && p.limit > 0 ? p.limit : null,
  };
}

async function notifyOwner(kind, payload) {
  try {
    if (!KINDS.includes(kind)) {
      logger.warn({ kind }, 'Unknown timetable owner notification');
      return false;
    }
    const to = ownerEmails();
    if (!to.length) {
      logger.warn({ kind }, 'No PLATFORM_OWNER_EMAILS to tell about the timetable generator');
      return false;
    }
    const { subject, html, text } = ownerEmail(kind, leadOf(payload));
    await withTimeout(sendOrThrow(getResend(), { ...platformSender('notification'), to, subject, html, text }), SEND_TIMEOUT_MS);
    return true;
  } catch (err) {
    // The error's own words can name the lead's address: keep only its kind.
    logger.error({ kind, errName: err && err.name, resend: err && err.resend && err.resend.name }, 'Timetable owner notification failed');
    return false;
  }
}

module.exports = { notifyOwner, KINDS, leadOf };
