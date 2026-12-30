// services/finance/statements/period.js
//
// A tuition statement's period: a from-month and a to-month ('YYYY-MM',
// inclusive) inside one school year, and the one way it is written out.
// "September to December 2026", "November 2026", "September 2026 to June
// 2027". The web and the app copy these words in lib/tuitionStatements.ts;
// a test on each side pins the same strings.

const MONTHS_LONG = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];
const MONTHS_SHORT = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const MONTH_RE = /^(\d{4})-(0[1-9]|1[0-2])$/;

const isMonthKey = (v) => typeof v === 'string' && MONTH_RE.test(v);
const split = (key) => [Number(key.slice(0, 4)), Number(key.slice(5, 7))];

/** '2026-09' → 'September 2026'. */
function monthLabel(key) {
  const [y, m] = split(key);
  return `${MONTHS_LONG[m - 1]} ${y}`;
}

/** '2026-09' → 'September'. */
const monthName = (key) => MONTHS_LONG[split(key)[1] - 1];

/** '2026-09' → 'Sep 2026'. */
function monthShortLabel(key) {
  const [y, m] = split(key);
  return `${MONTHS_SHORT[m - 1]} ${y}`;
}

/** "November 2026", "September to December 2026", "September 2026 to June 2027". */
function periodLabel(from, to) {
  if (from === to) return monthLabel(from);
  const [fy, fm] = split(from);
  const [ty, tm] = split(to);
  if (fy === ty) return `${MONTHS_LONG[fm - 1]} to ${MONTHS_LONG[tm - 1]} ${ty}`;
  return `${monthLabel(from)} to ${monthLabel(to)}`;
}

/** The file name's short form: "Nov 2026", "Sep-Dec 2026", "Sep 2026-Jun 2027". */
function periodShort(from, to) {
  if (from === to) return monthShortLabel(from);
  const [fy, fm] = split(from);
  const [ty, tm] = split(to);
  if (fy === ty) return `${MONTHS_SHORT[fm - 1]}-${MONTHS_SHORT[tm - 1]} ${ty}`;
  return `${monthShortLabel(from)}-${monthShortLabel(to)}`;
}

/** The year's months from `from` to `to`, inclusive. */
const monthsIn = (months, from, to) => months.filter((m) => m >= from && m <= to);

/**
 * Checks a period against the school year's months (ledger.monthKeys).
 * @returns {{ from: string, to: string, months: string[], label: string, short: string } | { error: string }}
 */
function resolvePeriod(input, months) {
  const from = input?.from;
  const to = input?.to;
  if (!isMonthKey(from) || !isMonthKey(to)) return { error: 'Choose a from month and a to month' };
  if (from > to) return { error: 'The from month must come before the to month' };
  if (!months.includes(from) || !months.includes(to)) return { error: 'Choose months inside this school year' };
  return { from, to, months: monthsIn(months, from, to), label: periodLabel(from, to), short: periodShort(from, to) };
}

module.exports = { MONTHS_LONG, isMonthKey, monthLabel, monthName, monthShortLabel, periodLabel, periodShort, monthsIn, resolvePeriod };
