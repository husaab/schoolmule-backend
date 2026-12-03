// services/schools/defaults.js
//
// What a brand-new school starts with: the current school year (September to
// June) and Al Haadi's two terms in it, so the gradebook, reports and
// messaging (which all need a current term) work from the first sign-in. The
// principal can change the dates in School Settings.
//
// Al Haadi's 2026-2027 terms: Term 1 Sep 2 to Jan 31, Term 2 Feb 1 to Jun 30.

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

/**
 * Term 1 and Term 2 of `year` (from defaultYear). The term that holds today is
 * the current one; before Term 1 starts (July, August) Term 1 is.
 */
function defaultTerms(year, now = new Date()) {
  const [first, second] = year.label.split('-').map(Number);
  const terms = [
    { name: 'Term 1', startDate: `${first}-09-02`, endDate: `${second}-01-31` },
    { name: 'Term 2', startDate: `${second}-02-01`, endDate: `${second}-06-30` },
  ];
  const today = torontoDay(now);
  const current = terms.findIndex((t) => today >= t.startDate && today <= t.endDate);
  const active = current === -1 ? (today > terms[1].endDate ? 1 : 0) : current;
  return terms.map((t, i) => ({ ...t, isActive: i === active }));
}

module.exports = { defaultYear, defaultTerms, torontoDay };
