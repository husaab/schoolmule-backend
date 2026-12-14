// services/staffCheckIn/reminders.js
//
// Which check-in reminders are due right now. Two kinds, each at most once
// a person a day:
//   - morning: the person's expected time plus the school's grace has
//     passed, and they haven't checked in or said they're absent. Worded
//     "You're at school…" when SchoolMule already saw them on the school
//     network today.
//   - leaving: the school's leaving-reminder time has passed and they are
//     still checked in.
// A reminder more than STALE_AFTER late (the server was down, the worker was
// just switched on) is skipped: "you're 10 minutes late" at 2 p.m. helps no
// one. Pure.

const STALE_AFTER = { morning: 3 * 60, leaving: 2 * 60 };

const TEXT = {
  morning: { title: 'Check in', body: "You haven't checked in yet today." },
  morningSeen: { title: 'Check in', body: "You're at school but haven't checked in yet." },
  leaving: { title: 'Check out', body: "You're still checked in. Check out when you leave." },
};

const due = (minute, at, kind) => at !== null && at !== undefined && minute >= at && minute - at <= STALE_AFTER[kind];

/**
 * @param minute    the Toronto minute of the day now
 * @param settings  { graceMinutes, morningReminder, leavingMinute }
 * @param people    [{ userId, expectedMinute, summary, seen }] — only people working today
 * @param sent      Set of `${userId}:${kind}` already sent today
 * @returns [{ userId, kind, title, body }]
 */
function dueReminders({ minute, settings, people, sent }) {
  const out = [];
  for (const p of people) {
    const { summary } = p;
    const morningAt = p.expectedMinute === null ? null : p.expectedMinute + settings.graceMinutes;
    if (
      settings.morningReminder &&
      summary.status === 'none' &&
      !sent.has(`${p.userId}:morning`) &&
      due(minute, morningAt, 'morning')
    ) {
      out.push({ userId: p.userId, kind: 'morning', ...(p.seen ? TEXT.morningSeen : TEXT.morning) });
    }
    if (summary.status === 'in' && !sent.has(`${p.userId}:leaving`) && due(minute, settings.leavingMinute, 'leaving')) {
      out.push({ userId: p.userId, kind: 'leaving', ...TEXT.leaving });
    }
  }
  return out;
}

module.exports = { dueReminders, STALE_AFTER, TEXT };
