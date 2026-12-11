// services/bells/alertEmail.js
//
// "The school bells aren't running", to everyone who holds `bells`, as an
// email and the same news on the app. Queued by healthWorker.js, built when
// it is sent (services/email/outbox.js): a device that has come back by then
// sends nothing. The push borrows the reminders category: a category of its
// own would need an app release for its Android channel.

const db = require('../../config/database');
const q = require('../../queries/bells.queries');
const schoolQueries = require('../../queries/school.queries');
const { recipientUsers } = require('../access/recipients');
const { schoolSender } = require('../email/senderIdentity');
const { renderEmail, schoolBrand, paragraph, button, signOff, schoolContact, escapeHtml } = require('../../templates/emailLayout');
const { getSchoolName } = require('../../utils/schoolUtils');
const { healthOf, ALERT_STATES } = require('./health');
const { bellsForDate } = require('./resolve');
const time = require('./time');
const bells = require('./bells');

const KIND = 'bell_device_alert';
const SUBJECT_TYPE = 'school_bell_device';
const PATH = '/admin-panel/bells';

/** The rows to queue: one per `bells` holder. The same trouble is one email each. */
async function alertRows(device, since) {
  const people = await recipientUsers(device.school, 'bells');
  return people.map((p) => ({
    kind: KIND,
    school: device.school,
    recipientUserId: p.userId,
    recipientEmail: p.email,
    subjectType: SUBJECT_TYPE,
    subjectId: device.device_id,
    dedupeKey: `${device.device_id}:${new Date(since).toISOString()}`,
    priority: 1,
  }));
}

/** What's wrong, in one sentence. */
function trouble(device, state, zone, today) {
  const since = device.last_seen_at ? time.momentIn(zone, new Date(device.last_seen_at), today) : null;
  if (state === 'offline') return `The bell device "${device.name}" has been offline${since ? ` since ${since}` : ''}.`;
  if (state === 'sound_blocked') return `The bell device "${device.name}" is open, but its sound is blocked.`;
  return `The bell device "${device.name}" is open, but its bells aren't started.`;
}

const bellAlertHandler = {
  async build(job, _siblings, { now = new Date() } = {}) {
    const { rows: [device] } = await db.query(q.selectDeviceForAlert, [job.subject_id]);
    if (!device) return { skip: 'Device removed' };
    const zone = time.zoneOf(device.timezone);
    const at = time.schoolNow(zone, now);
    const { state } = healthOf(device, { now, zone, today: at.date });
    if (!ALERT_STATES.has(state)) return { skip: 'Running again' };

    const schedule = await bells.loadSchedule(device.school, { now });
    const next = bellsForDate(schedule, at.date, at.isoDay).bells.find((b) => b.timeMin * 60 > at.secOfDay);
    const { rows: [schoolInfo] } = await db.query(schoolQueries.selectSchoolByCode, [device.school]);
    const schoolName = getSchoolName(device.school);
    const subject = `The school bells aren't running (${device.name})`;
    const what = `${trouble(device, state, zone, at.date)}${next ? ` The next bell is at ${time.clock(next.timeMin)}.` : ''}`;
    const fix = state === 'sound_blocked'
      ? "Tap the bell screen on that device to turn its sound on. Bells that pass before then won't ring."
      : "Open SchoolMule on that device and tap Start bells. Bells that pass while it's off won't ring.";
    const html = renderEmail({
      brand: schoolBrand(schoolInfo || null, schoolName),
      heading: "The school bells aren't running",
      preheader: what,
      content: [
        paragraph(escapeHtml(what)),
        paragraph(escapeHtml(fix)),
        button('Open School Bells', `${process.env.FRONTEND_URL || ''}${PATH}`),
        signOff(schoolName),
      ].join(''),
      footer: schoolContact(schoolInfo || null, schoolName),
    });
    return {
      message: { ...schoolSender({ school: device.school, schoolInfo: schoolInfo || null, role: 'academics' }), to: [job.recipient_email], subject, html },
      sentContent: { subject, state },
      push: { category: 'reminders', title: "The school bells aren't running", body: what, path: PATH },
    };
  },
};

module.exports = { KIND, alertRows, bellAlertHandler };
