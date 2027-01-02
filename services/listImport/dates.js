// services/listImport/dates.js
//
// Birth dates as schools write them. Whether 05/06/2016 is 5 June or May 6 is
// settled by the whole column: one 25/06/2016 in it says the day comes first.
// When nothing says, the day does, as everywhere in the app
// (utils/calendarDate.js). When a column says both, only the dates that can't
// be mistaken are read: a wrong birth date is worse than none.

const { isoFromParts } = require('../../utils/calendarDate');
const { flat } = require('./profile');
const { plain } = require('./values');

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const FRENCH = { fev: 2, avr: 4, mai: 5, juin: 6, juil: 7, aou: 8 };
const FIRST_YEAR = 1950;
const EXCEL_DAY_ZERO = Date.UTC(1899, 11, 30); // a date cell that lost its format is a count of days

const NUMBERS = /^(\d{1,2})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(\d{4}|\d{2})$/;
const monthOf = (word) => FRENCH[word.slice(0, 4)] ?? FRENCH[word.slice(0, 3)] ?? (MONTHS.indexOf(word.slice(0, 3)) + 1 || null);

/**
 * @param {string[]} values everything in the column of birth dates
 * @returns {(raw: string) => string|null} 'YYYY-MM-DD', or null for what isn't a birth date
 */
function dateReader(values, now = new Date()) {
  const thisYear = now.getUTCFullYear();
  const today = now.toISOString().slice(0, 10);
  const parts = values.map((v) => NUMBERS.exec(flat(v))).filter(Boolean);
  const dayFirst = parts.some(([, a]) => Number(a) > 12);
  const monthFirst = parts.some(([, , b]) => Number(b) > 12);
  const fullYear = (text) => {
    if (text.length === 4) return Number(text);
    return 2000 + Number(text) > thisYear ? 1900 + Number(text) : 2000 + Number(text);
  };

  const read = (raw) => {
    const text = plain(flat(raw)).replace(/[t ]\d{1,2}:\d{2}.*$/, '');
    let hit = /^(\d{4})\s?[-/.]\s?(\d{1,2})\s?[-/.]\s?(\d{1,2})$/.exec(text) || /^((?:19|20)\d\d)(\d\d)(\d\d)$/.exec(text);
    if (hit) return isoFromParts(Number(hit[1]), Number(hit[2]), Number(hit[3]));
    hit = NUMBERS.exec(text);
    if (hit) {
      const [a, b, year] = [Number(hit[1]), Number(hit[2]), fullYear(hit[3])];
      if (a > 12) return isoFromParts(year, b, a);
      if (b > 12) return isoFromParts(year, a, b);
      if (dayFirst && monthFirst && a !== b) return null;
      return monthFirst && !dayFirst ? isoFromParts(year, a, b) : isoFromParts(year, b, a);
    }
    const words = text.replace(/[.,]/g, ' ').replace(/(\d)(?:st|nd|rd|th|er)\b/, '$1').split(/[\s\-/]+/).filter((w) => w && w !== 'of' && w !== 'de');
    if (words.length === 3) {
      const at = words.findIndex((w) => /^[a-z]/.test(w));
      const month = at === 0 || at === 1 ? monthOf(words[at]) : null;
      const [day, year] = words.filter((_, i) => i !== at);
      if (month && /^\d{1,2}$/.test(day) && /^(?:\d{4}|\d{2})$/.test(year)) return isoFromParts(fullYear(year), month, Number(day));
    }
    return /^\d{5}$/.test(text) ? new Date(EXCEL_DAY_ZERO + Number(text) * 86_400_000).toISOString().slice(0, 10) : null;
  };
  return (raw) => {
    const iso = read(raw);
    return iso && iso >= `${FIRST_YEAR}-01-01` && iso <= today ? iso : null;
  };
}

module.exports = { dateReader };
