// services/schools/defaults.js
//
// What a brand-new school starts with: the current school year (September to
// June) and its terms, as many as they said at /start (two, as Al Haadi has,
// when nobody was asked), so the gradebook, reports and messaging (which all
// need a current term) work from the first sign-in. The principal can change
// the dates in School Settings.

// The calendar day in Toronto, where every school is today. Never toISOString:
// that is the UTC day, a day ahead on a weekday evening.
const torontoDay = (now) => {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Toronto', year: 'numeric', month: '2-digit', day: '2-digit' })
      .formatToParts(now).map((p) => [p.type, p.value]),
  );
  return `${parts.year}-${parts.month}-${parts.day}`;
};

/**
 * The school year a school created on `now` starts in: from July on it is the
 * year beginning that September, before July the one that began last September.
 * -> { label: '2026-2027', startDate: '2026-09-02', endDate: '2027-06-30' }
 */
function defaultYear(now = new Date()) {
  const today = torontoDay(now);
  const [y, m] = today.split('-').map(Number);
  const first = m >= 7 ? y : y - 1;
  return { label: `${first}-${first + 1}`, startDate: `${first}-09-02`, endDate: `${first + 1}-06-30` };
}

const DEFAULT_TERM_COUNT = 2;

// The last day of each term but the last, which ends with the year: [month, day].
// /start shows the same dates (the web's lib/schoolStart.ts): change both.
const TERM_ENDS = Object.freeze({
  2: [[1, 31]],
  3: [[12, 31], [3, 31]],
  4: [[11, 15], [1, 31], [4, 15]],
});

/** Can a school start with this many terms? */
const isTermCount = (n) => Number.isInteger(n) && Object.hasOwn(TERM_ENDS, n);

const dayAfter = (date) => new Date(Date.parse(`${date}T00:00:00Z`) + 86400000).toISOString().slice(0, 10);

/**
 * Term 1, Term 2 and so on of `year` (from defaultYear). The one that holds
 * today is the current one; before Term 1 starts (July, August) Term 1 is.
 */
function defaultTerms(year, now = new Date(), count = DEFAULT_TERM_COUNT) {
  const [first, second] = year.label.split('-').map(Number);
  const two = (n) => String(n).padStart(2, '0');
  const ends = [...TERM_ENDS[count].map(([m, d]) => `${m >= 9 ? first : second}-${two(m)}-${two(d)}`), year.endDate];
  const terms = ends.map((endDate, i) => ({ name: `Term ${i + 1}`, startDate: i ? dayAfter(ends[i - 1]) : year.startDate, endDate }));
  const today = torontoDay(now);
  const after = terms.filter((t) => today >= t.startDate).length;
  const active = Math.max(after - 1, 0);
  return terms.map((t, i) => ({ ...t, isActive: i === active }));
}

module.exports = { defaultYear, defaultTerms, isTermCount, torontoDay, DEFAULT_TERM_COUNT };
