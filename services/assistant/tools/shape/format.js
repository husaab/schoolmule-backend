// services/assistant/tools/shape/format.js
//
// Days as people read them, for the words Muley's cards and changes carry
// (a card's subtitle, a change's title in Admin Panel → Muley activity).
// Table cells are not formatted here: they carry the ISO day and a column
// `format`, and the web and the app format them (lib/muley/format.ts).
//
// A day is a calendar day (YYYY-MM-DD), read at noon UTC and written in UTC,
// so it never moves to the day before or after.

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/;

const at = (iso) => new Date(`${iso}T12:00:00Z`);
const real = (iso) => typeof iso === 'string' && ISO_DAY.test(iso) && !Number.isNaN(at(iso).getTime());

const WITH_WEEKDAY = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' });
const WITH_WEEKDAY_YEAR = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric', year: 'numeric' });
const SHORT = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric' });
const SHORT_YEAR = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', month: 'short', day: 'numeric', year: 'numeric' });

const otherYear = (iso, today) => real(today) && iso.slice(0, 4) !== today.slice(0, 4);

/** "Mon, Nov 30"; with the year ("Mon, Nov 30, 2025") when it isn't today's year. Anything not a day comes back as given. */
function dayLabel(iso, today) {
  if (!real(iso)) return iso;
  return (otherYear(iso, today) ? WITH_WEEKDAY_YEAR : WITH_WEEKDAY).format(at(iso));
}

/** "Nov 23 – Nov 29" (a single day reads as dayLabel). */
function rangeLabel(from, to, today) {
  if (!real(from) || !real(to)) return [from, to].filter(Boolean).join(' – ');
  if (from === to) return dayLabel(from, today);
  const short = (iso) => (otherYear(iso, today) ? SHORT_YEAR : SHORT).format(at(iso));
  return `${short(from)} – ${short(to)}`;
}

module.exports = { dayLabel, rangeLabel };
