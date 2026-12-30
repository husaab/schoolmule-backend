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
//   a full name        first and last as they are, whatever the capitals and accents
//   a title and words  "Ms. Khan", "Mr. Garcia Lopez": everybody counts with those words
//                      anywhere in their name, and the title never picks one of them
//
// Nothing is ever a near match, and nobody whose account is archived or waits
// for approval is given anything.

const { flat } = require('./profile');
const { readPersonName, nameKey, SEVERAL_NAMES } = require('./values');

const TITLES = 'mr|mrs|ms|miss|mx|sir|madam|mme|madame|mlle|mademoiselle|monsieur|dr|prof|professor|rev|sr|sis|sister|br|bro|brother|imam|sheik|sheikha?|shaykha?|ustadh\\w*|ustaz\\w*|maulana|moulana|mufti';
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

const keysOf = ({ first, last }) => { const whole = nameKey(`${first ?? ''} ${last ?? ''}`); return { first: nameKey(first), last: nameKey(last), whole, spaced: ` ${whole} ` }; };
/** "sara hadley" and "sarah hadley": one letter more, less or other, or two turned round. */
function oneLetterApart(a, b) {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let at = 0;
  while (a[at] === b[at]) at += 1; // they differ, so this ends
  const [restA, restB] = [a.slice(at), b.slice(at)];
  if (a.length !== b.length) return a.length > b.length ? restA.slice(1) === restB : restB.slice(1) === restA;
  return restA.slice(1) === restB.slice(1) || (restA[0] === restB[1] && restA[1] === restB[0] && restA.slice(2) === restB.slice(2));
}
/** One email, two names: the same person? The same first name, and the same last name or none in the list. */
const isSamePerson = (person, name) => {
  const given = keysOf(name);
  return person.names.some((n) => (n.whole !== '' && n.whole === given.whole) || (n.first !== '' && n.first === given.first && (!given.last || n.last === given.last)));
};
const address = (email) => String(email ?? '').trim().replace(/^mailto:/i, '').toLowerCase();
/** Why an account can't be given anything, or null. */
const stateOf = (account) => (account?.archived ? 'ARCHIVED' : account?.waiting ? 'WAITING' : null);

/**
 * Everybody a list could mean.
 * @param {Array<{ id, first, last, email, teaches, archived, waiting }>} accounts  every staff account of the school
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
    const known = account ? everyone.find((p) => p.account?.id === account) : everyone.find((p) => email && p.email === email && isSamePerson(p, name));
    const leftOut = !planned && !account;
    if (known) {
      known.names.push(keysOf(name));
      if (planned) Object.assign(known, { planned, leftOut: false });
      return;
    }
    everyone.push({ planned, names: [keysOf(name)], email, row: true, leftOut });
  };
  const byAccount = (id) => everyone.find((p) => p.account?.id === id);
  /** Somebody with an account of exactly this name, or of nearly this name: { exactly, name }, or null. */
  const like = (name) => {
    const { whole } = keysOf(name);
    const accounts = everyone.filter((p) => p.account && p.names[0].whole !== '');
    const same = accounts.find((p) => p.names[0].whole === whole) ?? accounts.find((p) => oneLetterApart(p.names[0].whole, whole));
    return same ? { exactly: same.names[0].whole === whole, name: `${same.account.first ?? ''} ${same.account.last ?? ''}`.trim() } : null;
  };
  /** The person the lists bring in with this email, if there is one. */
  const planned = (email) => everyone.find((p) => p.planned && p.email === address(email));

  /**
   * @returns {{ person: { id, first, last, … } | { planned } } | { why: 'NOBODY'|'SEVERAL'|'LEFT_OUT'|'ARCHIVED'|'WAITING'|'NOT_TEACHING' }}
   */
  const find = (raw) => {
    const typed = flat(raw).replace(/^mailto:\s*/i, '');
    const only = (meant) => {
      if (!meant.length) return { why: 'NOBODY' };
      // An account that can't be used, and perhaps its own row in the list under the same name: that is the reason.
      const [stuck, ...others] = meant.filter((p) => stateOf(p.account));
      const itsOwn = (p) => p === stuck || (p.leftOut && p.names.some((n) => n.whole === stuck.names[0].whole));
      if (stuck && !others.length && meant.every(itsOwn)) return { why: stateOf(stuck.account) };
      if (meant.some((p) => p.leftOut) && (meant.length === 1 || typed.includes('@'))) return { why: 'LEFT_OUT' };
      if (meant.length > 1) return { why: 'SEVERAL' };
      const [{ account, planned: made }] = meant;
      if (made) return { person: { planned: made } };
      return account.teaches ? { person: account } : { why: 'NOT_TEACHING' };
    };
    if (typed.includes('@')) return only(everyone.filter((p) => p.email !== '' && p.email === address(typed)));
    if (SEVERAL_NAMES.test(typed)) return { why: 'NOBODY' };

    const { first, last, titled } = readStaffName(typed);
    const { whole } = keysOf({ first, last });
    if (!whole || /,/.test(readPersonName(typed).name)) return { why: 'NOBODY' }; // more than one comma: not a name we can read
    const named = (fits) => everyone.filter((p) => p.names.some(fits));
    if (/[,\u060C\uFF0C\uFE50\u3001]/.test(typed)) { // "Khan, Sara" says which is which
      const [one, other] = [nameKey(first), nameKey(last)];
      return only(named((n) => n.first === one && n.last === other));
    }
    if (titled) return only(named((n) => n.spaced.includes(` ${whole} `)));
    // A last name or half a name may be anybody's: it makes a full name doubtful, and is no answer by itself.
    const meant = named((n) => n.whole === whole || n.last === whole);
    return meant.length === 1 && !meant[0].names.some((n) => n.whole === whole && n.first && n.last) ? { why: 'NOBODY' } : only(meant);
  };

  return { add, byAccount, like, planned, find };
}

module.exports = { staffDirectory, splitHonorific, readStaffName, isSamePerson };
