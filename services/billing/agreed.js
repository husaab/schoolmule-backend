// services/billing/agreed.js
//
// A plan agreed between SchoolMule's owner and a school that was here before
// sign-up opened (a founder school): so much a month from this month, nothing in
// those two, so much from that one. The owner writes it down in Observe
// (agreedActions.js) and the school only ever sees it. Here is all there is to
// work out about it, and nothing is asked or written.
//
// Terms are a list, in order, of { from: '2027-01', monthlyCents: 7500 }, null
// for a stretch that isn't billed. Each counts until the next.
//
// A month is billed on its 1st, at BILLING_HOUR in UTC: 9 or 10 in the morning in
// Toronto, so it is the 1st there summer and winter, and after the daily look
// (worker.js) has made sure that Stripe has the right price. The money is taken
// about an hour later.

const { torontoNow } = require('../staffCheckIn/clock');
const { CUSTOM_MIN_CENTS, CUSTOM_MAX_CENTS } = require('./rules');
const { badInput } = require('./refusals');

const BILLING_HOUR = 14;
const MAX_TERMS = 24;
const MAX_YEARS_AHEAD = 5;
const MONTH = /^20\d\d-(0[1-9]|1[0-2])$/;

const partsOf = (month) => month.split('-').map(Number);
/** The Toronto month an instant is in: '2027-01'. */
const monthOf = (at) => torontoNow(new Date(at)).date.slice(0, 7);
function addMonths(month, n) {
  const [year, m] = partsOf(month);
  const count = year * 12 + m - 1 + n;
  return `${Math.floor(count / 12)}-${String((count % 12) + 1).padStart(2, '0')}`;
}
/** When a month is billed, in Stripe's seconds. */
const anchorOf = (month) => { const [year, m] = partsOf(month); return Date.UTC(year, m - 1, 1, BILLING_HOUR) / 1000; };

/** What a month costs: 0 when it isn't billed, or is before the first. */
const centsIn = (terms, month) => terms.filter((t) => t.from <= month).at(-1)?.monthlyCents ?? 0;

/**
 * Terms as the owner sent them, checked, in order and without a line that
 * changes nothing.
 * @param {unknown} input
 * @returns {{ from: string, monthlyCents: number|null }[]}
 */
function readTerms(input, now = new Date()) {
  if (!Array.isArray(input) || !input.length) throw badInput('Enter a monthly price and the month it starts.');
  if (input.length > MAX_TERMS) throw badInput(`Enter up to ${MAX_TERMS} changes of price.`);
  const last = addMonths(monthOf(now), MAX_YEARS_AHEAD * 12);
  const terms = input.map((line, i) => {
    const { from, monthlyCents } = line ?? {};
    if (typeof from !== 'string' || !MONTH.test(from)) throw badInput('Enter each month as a year and a month, like 2027-01.');
    if (from > last) throw badInput(`Enter months up to ${MAX_YEARS_AHEAD} years from now.`);
    if (i > 0 && from <= input[i - 1].from) throw badInput('Enter the months in order, each one once.');
    const priced = Number.isInteger(monthlyCents) && monthlyCents >= CUSTOM_MIN_CENTS && monthlyCents <= CUSTOM_MAX_CENTS;
    if (!priced && monthlyCents !== null) throw badInput('Enter a monthly price from $1 to $80,000, or not billed.');
    return { from, monthlyCents };
  });
  if (terms[0].monthlyCents === null) throw badInput('The first month needs a price. Start billing from the first month that is billed.');
  return terms.filter((t, i) => i === 0 || t.monthlyCents !== terms[i - 1].monthlyCents);
}

/**
 * Months on end at one price, from a month to the last one the terms speak of.
 * @param {string} from
 * @param {{ from: string }[]} terms
 * @param {(month: string) => number} cents
 * @returns {{ from: string, until: string|null, cents: number }[]} `until`: the month it no longer counts; null for the last
 */
function stretches(from, terms, cents) {
  const [last] = [addMonths(from, 1), terms.at(-1).from].sort().reverse();
  const out = [];
  for (let month = from; month <= last; month = addMonths(month, 1)) {
    if (out.at(-1)?.cents === cents(month)) continue;
    if (out.length) out.at(-1).until = month;
    out.push({ from: month, until: null, cents: cents(month) });
  }
  return out;
}

/**
 * What a school that adds its card now is charged, and when. The month that is
 * going on is charged whole and at once; the ones before it never: nobody agreed
 * to a card being charged for months in one go. Nor is one that Stripe has an
 * invoice for already (`billed`), from a plan that was stopped or given up.
 */
function fromNow(terms, now, billed = new Set()) {
  const today = monthOf(now);
  // On the 1st, before the hour: the month Stripe is in is still the last one.
  const first = anchorOf(today) * 1000 <= now.getTime() ? today : addMonths(today, -1);
  return stretches(first, terms, (month) => (month < today || (month === today && billed.has(month)) ? 0 : centsIn(terms, month)));
}

/** What is charged as soon as the card is added, before tax. */
const dueAtOnce = (terms, now, billed) => fromNow(terms, now, billed)[0].cents;

/** The next 1st on which anything is charged, as a day to name; null when nothing ever is again. */
function nextCharge(terms, now = new Date()) {
  const today = monthOf(now);
  const first = anchorOf(today) * 1000 > now.getTime() ? today : addMonths(today, 1);
  const [last] = [first, terms.at(-1).from].sort().reverse();
  for (let month = first; month <= last; month = addMonths(month, 1)) {
    if (centsIn(terms, month)) return { on: `${month}-01`, monthlyCents: centsIn(terms, month) };
  }
  return null;
}

/** The months before `since`, the first one a card was there for, that were to be billed and weren't. */
function missedMonths(terms, since) {
  const out = [];
  for (let month = terms[0].from; month < since; month = addMonths(month, 1)) if (centsIn(terms, month)) out.push(month);
  return out;
}

// ── In words, for the emails ────────────────────────────────────────────────

const named = (month, options = { month: 'long', year: 'numeric' }) => new Date(`${month}-15T12:00:00Z`).toLocaleDateString('en-CA', { timeZone: 'UTC', ...options });
const monthName = (month) => named(month);
const dollars = (cents) => `$${(cents / 100).toLocaleString('en-CA', { minimumFractionDigits: cents % 100 ? 2 : 0 })}`;

/** "July and August 2027", "July to September 2027", "December 2027 and January 2028" */
function span(from, until) {
  const last = addMonths(until, -1);
  if (last === from) return monthName(from);
  const first = from.slice(0, 4) === last.slice(0, 4) ? named(from, { month: 'long' }) : monthName(from);
  return `${first} ${addMonths(from, 1) === last ? 'and' : 'to'} ${monthName(last)}`;
}

/** "$75 a month from January 2027. Not billed in July and August 2027. $150 a month from September 2027." */
const inWords = (terms) => terms.map(({ from, monthlyCents }, i) => {
  if (monthlyCents !== null) return `${dollars(monthlyCents)} a month from ${monthName(from)}.`;
  const next = terms[i + 1]?.from;
  return next ? `Not billed ${addMonths(from, 2) < next ? 'from' : 'in'} ${span(from, next)}.` : `Not billed from ${monthName(from)} on.`;
}).join(' ');

module.exports = { MAX_TERMS, monthOf, addMonths, anchorOf, centsIn, readTerms, stretches, fromNow, dueAtOnce, nextCharge, missedMonths, inWords, monthName, dollars };
