// services/listImport/people.js
//
// Who a list means by "Ms. Khan", beside a class or a student. Pure, and strict:
// a class in the wrong hands is worse than one that has to be made by hand.
//
// Everybody counts whom the words could mean: every staff account of the
// school, teaching or not, archived or waiting, and every row of the staff
// lists, also one that was left out. Only when that is one person, and the list
// says it in one of three ways, is it an answer:
//
//   an email
//   a full name       first and last as they are, whatever the capitals and accents
//   a title and a last name
//
// Nothing is ever a near match.

const { flat } = require('./profile');
const { readPersonName, nameKey, SEVERAL_NAMES } = require('./values');

const TITLES = 'mr|mrs|ms|miss|mme|mlle|mx|dr|prof|sr|br|sister|brother|imam|sheikh|shaykh|ustadh\\w*|ustaz\\w*';
const HONORIFIC = new RegExp(`^(?:${TITLES})(?:\\.\\s*|\\s+)(?=\\S)|^m\\.\\s*`, 'i');
// What an account may carry (users.honorific).
const KEPT = { mr: 'Mr.', ms: 'Ms.', mrs: 'Mrs.', dr: 'Dr.' };

/** "Ms. Amina Test" -> { honorific: 'Ms.', titled: true, rest: 'Amina Test' } */
function splitHonorific(raw) {
  const text = flat(raw);
  const [found] = HONORIFIC.exec(text) || [''];
  return { honorific: KEPT[found.trim().replace('.', '').toLowerCase()] ?? null, titled: found !== '', rest: text.slice(found.length).trim() };
}

/** A person's name out of one cell: { first, last, honorific, titled }. "Khan, Ms. Sara" as well. @param {string|null} [order] the sheet's nameOrder */
function readStaffName(raw, order) {
  const start = splitHonorific(raw);
  const { firstName, lastName } = readPersonName(start.rest, order);
  const inside = splitHonorific(firstName);
  const titled = inside.rest ? inside : { ...inside, titled: false, rest: firstName };
  return { first: titled.rest, last: lastName, honorific: start.honorific ?? titled.honorific, titled: start.titled || titled.titled };
}

const keysOf = ({ first, last }) => ({ first: nameKey(first), last: nameKey(last), whole: nameKey(`${first ?? ''} ${last ?? ''}`) });
/** One email, two names: the same person? The same first name, and the same last name or none on one side. */
const isSamePerson = (person, name) => {
  const given = keysOf(name);
  return person.names.some((n) => (n.whole !== '' && n.whole === given.whole) || (n.first !== '' && n.first === given.first && (!n.last || !given.last || n.last === given.last)));
};
const address = (email) => String(email ?? '').trim().toLowerCase();

/**
 * Everybody a list could mean.
 * @param {Array<{ id, first, last, email, teaches, archived }>} accounts  every staff account of the school
 */
function staffDirectory(accounts) {
  const everyone = accounts.map((account) => ({ account, names: [keysOf(account)], email: address(account.email), row: false, leftOut: false }));

  /**
   * A row of a staff list. Another row for the same person, or their account's
   * own, is them again, and brought in if either is.
   * @param {{ first, last, email }} name
   * @param {{ planned?: object, account?: string }} [as]  the account it will make, or whose it is; neither: it was left out
   */
  const add = (name, { planned = null, account = null } = {}) => {
    const email = address(name.email);
    const known = account ? everyone.find((p) => p.account?.id === account) : everyone.find((p) => p.row && email && p.email === email && isSamePerson(p, name));
    const leftOut = !planned && !account;
    if (known) {
      known.names.push(keysOf(name));
      if (planned) Object.assign(known, { planned, leftOut: false });
      return;
    }
    everyone.push({ planned, names: [keysOf(name)], email, row: true, leftOut });
  };
  const byAccount = (id) => everyone.find((p) => p.account?.id === id);
  /** The person the lists bring in with this email, if there is one. */
  const planned = (email) => everyone.find((p) => p.planned && p.email === address(email));

  /**
   * @returns {{ person: { id, first, last, … } | { planned } } | { why: 'NOBODY'|'SEVERAL'|'LEFT_OUT'|'ARCHIVED'|'NOT_TEACHING' }}
   */
  const find = (raw) => {
    const typed = flat(raw);
    const only = (meant) => {
      if (!meant.length) return { why: 'NOBODY' };
      if (meant.some((p) => p.leftOut)) return { why: meant.length > 1 && !typed.includes('@') ? 'SEVERAL' : 'LEFT_OUT' };
      if (meant.length > 1) return { why: 'SEVERAL' };
      const [{ account, planned: made }] = meant;
      if (made) return { person: { planned: made } };
      if (account.archived) return { why: 'ARCHIVED' };
      return account.teaches ? { person: account } : { why: 'NOT_TEACHING' };
    };
    if (typed.includes('@')) return only(everyone.filter((p) => p.email !== '' && p.email === address(typed)));
    if (SEVERAL_NAMES.test(typed)) return { why: 'NOBODY' };

    const { first, last, titled } = readStaffName(typed);
    const { whole } = keysOf({ first, last });
    if (!whole) return { why: 'NOBODY' };
    if (/,/.test(readPersonName(typed).name)) return { why: 'NOBODY' }; // more than one comma: not a name we can read
    const inFields = /[,\u060C\uFF0C\uFE50\u3001]/.test(typed);
    const [one, other] = [nameKey(first), nameKey(last)];
    const fits = (n) => {
      if (inFields) return n.first === one && n.last === other ? 'full' : null;
      if (n.whole === whole) return n.first && n.last ? 'full' : 'part';
      return n.last === whole ? 'last' : null;
    };
    const how = new Map();
    for (const person of everyone) for (const n of person.names) { const fit = fits(n); if (fit && how.get(person) !== 'full') how.set(person, fit); }
    const found = only([...how.keys()]);
    const [fit] = how.values();
    // One person, but a last name with no title, or half a name, could be anything.
    return how.size === 1 && fit !== 'full' && !(titled && fit === 'last') ? { why: 'NOBODY' } : found;
  };

  return { add, byAccount, planned, find };
}

module.exports = { staffDirectory, splitHonorific, readStaffName, isSamePerson };
