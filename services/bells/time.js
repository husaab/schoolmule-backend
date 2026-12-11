// services/bells/time.js
//
// School-local time for the bells. Bell times are minutes from midnight in
// the school's own time zone (schools.timezone), so everything here works on
// school-local dates ("2026-12-14") and seconds of the day. Pure.

const FALLBACK_ZONE = 'America/Toronto';
const DAYS = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

// Short names a school setting may hold. "EST" is a real zone, but it is
// UTC-5 all year, so it would ring every bell an hour late in the summer.
// Every school in production is saved as "EST".
const LOCAL_ZONES = {
  EST: 'America/Toronto', EDT: 'America/Toronto',
  CST: 'America/Winnipeg', CDT: 'America/Winnipeg',
  MST: 'America/Edmonton', MDT: 'America/Edmonton',
  PST: 'America/Vancouver', PDT: 'America/Vancouver',
};

/** The school's zone, with daylight saving, or Toronto's when it is empty or not a real zone. */
function zoneOf(timezone) {
  if (!timezone) return FALLBACK_ZONE;
  const local = LOCAL_ZONES[String(timezone).trim().toUpperCase()];
  if (local) return local;
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: timezone });
    return timezone;
  } catch {
    return FALLBACK_ZONE;
  }
}

/** ISO weekday (Monday = 1) of a "YYYY-MM-DD" date. */
const isoDayOf = (date) => new Date(`${date}T00:00:00Z`).getUTCDay() || 7;

const addDays = (date, n) => {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
};

/** Is this a real calendar date? ("2026-02-30" is not.) */
const isDate = (value) => {
  if (typeof value !== 'string' || !DATE_RE.test(value)) return false;
  const d = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(d.getTime()) && d.toISOString().slice(0, 10) === value;
};

/** { date, isoDay, secOfDay } in `zone` at the instant `at`. */
function schoolNow(zone, at = new Date()) {
  const parts = {};
  for (const p of new Intl.DateTimeFormat('en-CA', {
    timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }).formatToParts(at)) parts[p.type] = p.value;
  const date = `${parts.year}-${parts.month}-${parts.day}`;
  return { date, isoDay: isoDayOf(date), secOfDay: Number(parts.hour) * 3600 + Number(parts.minute) * 60 + Number(parts.second) };
}

/** 615 -> "10:15 a.m." */
const clock = (min) => {
  const h = Math.floor(min / 60);
  return `${h % 12 || 12}:${String(min % 60).padStart(2, '0')} ${h < 12 ? 'a.m.' : 'p.m.'}`;
};

/** An instant as school time: "9:42 a.m.", or "Fri, Dec 11, 9:42 a.m." when it isn't on `today`. */
function momentIn(zone, at, today) {
  const t = schoolNow(zone, at);
  const time = clock(Math.floor(t.secOfDay / 60));
  if (t.date === today) return time;
  const day = new Intl.DateTimeFormat('en-CA', { timeZone: 'UTC', weekday: 'short', month: 'short', day: 'numeric' })
    .format(new Date(`${t.date}T00:00:00Z`));
  return `${day}, ${time}`;
}

/**
 * The dates in [from, to] with no ordinary bells: closed in the school
 * calendar, or outside every school year the school has set up. A school
 * with no school years at all is never "outside".
 * @param {{ from: string, to: string, closures: {title: string, start: string, end: string}[],
 *   years: {start: string, end: string}[] }} input
 * @returns {{ date: string, reason: 'calendar'|'outside_year', title: string }[]}
 */
function closedDates({ from, to, closures, years }) {
  const out = [];
  for (let date = from; date <= to; date = addDays(date, 1)) {
    const closure = closures.find((c) => c.start <= date && date <= c.end);
    if (closure) out.push({ date, reason: 'calendar', title: closure.title });
    else if (years.length > 0 && !years.some((y) => y.start <= date && date <= y.end)) {
      out.push({ date, reason: 'outside_year', title: 'Outside the school year' });
    }
  }
  return out;
}

module.exports = { FALLBACK_ZONE, DAYS, zoneOf, schoolNow, isoDayOf, addDays, isDate, clock, momentIn, closedDates };
