// services/bells/resolve.js
//
// What rings on one date. The same rule as the bell screen's own
// bellsForDate (schoolmule src/lib/bells/resolve.ts); the two must agree.
// Pure. In order: paused -> none; a one-day row -> none or its list; a
// closed date -> none; otherwise the enabled bells for that weekday. One
// bell a minute.

const byTime = (a, b) => a.timeMin - b.timeMin || a.label.localeCompare(b.label);
const onePerMinute = (bells) => [...bells].sort(byTime).filter((b, i, all) => i === 0 || all[i - 1].timeMin !== b.timeMin);

/**
 * @param {{ enabled: boolean, bells: object[], days: object[], closed: object[] }} schedule
 * @returns {{ bells: object[], reason: 'normal'|'day_change'|'silent_day'|'closed'|'paused', title?: string }}
 */
function bellsForDate(schedule, date, isoDay) {
  if (!schedule.enabled) return { bells: [], reason: 'paused' };
  const day = schedule.days.find((d) => d.date === date);
  if (day) return day.silent ? { bells: [], reason: 'silent_day' } : { bells: onePerMinute(day.bells), reason: 'day_change' };
  const closed = schedule.closed.find((c) => c.date === date);
  if (closed) return { bells: [], reason: 'closed', title: closed.title };
  return { bells: onePerMinute(schedule.bells.filter((b) => b.enabled !== false && b.days.includes(isoDay))), reason: 'normal' };
}

module.exports = { bellsForDate };
