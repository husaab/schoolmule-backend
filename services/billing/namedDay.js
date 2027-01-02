// services/billing/namedDay.js
//
// The one rule for every day SchoolMule names to a person about their school's
// bill ("Update your card by January 6", "Your plan ends on December 31"): the
// day is a day in Toronto, everything works to the end of it, and what follows
// begins at the midnight after. Deadlines are made here and nowhere else.

const { torontoNow, instantAt, addDays } = require('../staffCheckIn/clock');

const torontoDay = (at) => torontoNow(new Date(at)).date;

/**
 * The Toronto day an instant falls on, or the one `n` days after it.
 * @param {Date|number|string} at
 * @param {number} [n]
 * @returns {{ day: string, last: number, over: number }} `day` as it is named (2027-01-06), its `last`
 *   millisecond, and the midnight it is `over`
 */
function namedDay(at, n = 0) {
  const day = addDays(torontoDay(at), n);
  const over = instantAt(addDays(day, 1), 0).getTime();
  return { day, last: over - 1, over };
}

/** For what ends at an instant and not with a day: nobody was told a day. */
const atOnce = (at) => ({ day: torontoDay(at), last: at, over: at });

/** The later of two; either may be null. */
const later = (a, b) => (!a || (b && b.over > a.over) ? b : a);

/** Whole days from now to a named day: 0 on the day itself. */
const daysUntil = (day, now) => Math.round((Date.parse(day) - Date.parse(torontoDay(now))) / 86_400_000);

module.exports = { namedDay, atOnce, later, daysUntil, dayAfter: (day) => addDays(day, 1) };
