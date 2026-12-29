// services/listImport/people.js
//
// Who a list means by "Ms. Haddad": finding a teacher by the name or email a
// school wrote beside a class or a student. Pure. It answers only when exactly
// one person fits; two Khalils and no first name is nobody.

const { flat } = require('./profile');
const { readPersonName, nameKey } = require('./values');
const { isNearName } = require('../import/matching');

const HONORIFIC = /^(?:mr|mrs|ms|miss|mme|mlle|mx|dr|prof|sr|br|sister|brother|imam|sheikh|shaykh|ustadh\w*|ustaz\w*)\.?\s+|^m\.\s*/i;
const NOBODY = Symbol('more than one');
// What an account may carry (users.honorific).
const KEPT = { mr: 'Mr.', ms: 'Ms.', mrs: 'Mrs.', dr: 'Dr.' };

/** "Ms. Amina Test" -> { honorific: 'Ms.', rest: 'Amina Test' } */
function splitHonorific(raw) {
  const text = flat(raw);
  const [found] = HONORIFIC.exec(text) || [''];
  return { honorific: KEPT[found.trim().replace('.', '').toLowerCase()] ?? null, rest: text.slice(found.length).trim() };
}

/**
 * Two names on one email: could they be one person? The same words in any
 * order or some of them, an initial, a small slip, or one first name with
 * another last name (somebody who married). Not two first names on one last
 * name: Omar and Sara Khan share an address, not an account.
 */
function couldBeOnePerson(a, b) {
  const [one, two] = [a, b].map((name) => nameKey(readPersonName(splitHonorific(name).rest).name).split(' ').filter(Boolean));
  if (!one.length || !two.length) return true; // nothing to go by
  const [few, many] = one.length <= two.length ? [one, two] : [two, one];
  if (few.every((word) => many.includes(word)) || isNearName(a, b)) return true;
  const alike = (x, y) => x === y || ((x.length === 1 || y.length === 1) && x[0] === y[0]);
  return alike(one[0], two[0]) && (one[0].length > 1 && two[0].length > 1 ? true : one[one.length - 1] === two[two.length - 1]);
}

/**
 * @param {Array<{ first: string, last: string, email: string }>} people  teaching staff, those a drop will make included
 * @returns {{ find(raw: string): object|null, alias(name: string, person: object): void, without(name: string): void }}
 */
function staffIndex(people) {
  const entries = people.map((person) => ({ person, first: nameKey(person.first), last: nameKey(person.last), full: nameKey(`${person.first} ${person.last}`) }));
  const only = (fits) => {
    const found = new Set(entries.filter(fits).map((e) => e.person));
    return found.size === 1 ? [...found][0] : found.size ? NOBODY : null; // two of them: no use asking in another way
  };

  const look = (raw) => {
    const typed = flat(raw);
    if (typed.includes('@')) return only((e) => e.person.email?.toLowerCase() === typed.toLowerCase());
    const name = nameKey(readPersonName(splitHonorific(typed).rest).name);
    if (!name) return null;
    const words = name.split(' ');
    const sorted = [...words].sort().join(' ');
    const [firstWord, lastWord] = [words[0], words[words.length - 1]];
    return only((e) => e.full === name)
      ?? only((e) => e.full.split(' ').sort().join(' ') === sorted)
      ?? only((e) => e.last === name)
      ?? (words.length === 1 ? only((e) => e.first === name) : null)
      ?? (words.length === 2 && firstWord.length === 1 ? only((e) => e.last === lastWord && e.first.startsWith(firstWord)) : null)
      // "Amina Layla Haddad" on one list, "Amina Haddad" on the account.
      ?? (words.length > 1 && firstWord.length > 1 ? only((e) => e.full.split(' ')[0] === firstWord && e.full.split(' ').pop() === lastWord) : null);
  };
  /** The same person under the name another list used. */
  const alias = (name, person) => { entries.push({ person, first: '', last: '', full: nameKey(name) }); };
  /** Somebody of this name works there and has no account: "Ms. Khan" may be them, and isn't the other Khan. */
  const without = (name) => {
    const { firstName, lastName } = readPersonName(name);
    const full = nameKey(name);
    if (!entries.some((e) => e.full === full)) entries.push({ person: { missing: name }, first: nameKey(firstName), last: nameKey(lastName), full });
  };
  const find = (raw) => { const found = look(raw); return found === NOBODY || found?.missing ? null : found; };
  return { find, alias, without };
}

module.exports = { staffIndex, splitHonorific, couldBeOnePerson };
