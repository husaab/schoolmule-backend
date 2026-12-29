// services/listImport/people.js
//
// Who a list means by "Ms. Haddad": finding a teacher by the name or email a
// school wrote beside a class or a student. Pure. It answers only when exactly
// one person fits; two Khalils and no first name is nobody.

const { normalizeName } = require('../import/matching');
const { flat } = require('./profile');
const { readPersonName } = require('./values');

const HONORIFIC = /^(?:mr|mrs|ms|miss|mme|mlle|mx|dr|prof|sr|br|sister|brother|imam|sheikh|shaykh|ustadh\w*|ustaz\w*)\.?\s+|^m\.\s*/i;
// What an account may carry (users.honorific).
const KEPT = { mr: 'Mr.', ms: 'Ms.', mrs: 'Mrs.', dr: 'Dr.' };

/** "Ms. Amina Test" -> { honorific: 'Ms.', rest: 'Amina Test' } */
function splitHonorific(raw) {
  const text = flat(raw);
  const [found] = HONORIFIC.exec(text) || [''];
  return { honorific: KEPT[found.trim().replace('.', '').toLowerCase()] ?? null, rest: text.slice(found.length).trim() };
}

/**
 * @param {Array<{ first: string, last: string, email: string }>} people  teaching staff, those a drop will make included
 * @returns {{ find(raw: string): object|null, alias(name: string, person: object): void }}
 */
function staffIndex(people) {
  const entries = people.map((person) => ({ person, first: normalizeName(person.first), last: normalizeName(person.last), full: normalizeName(`${person.first} ${person.last}`) }));
  const only = (fits) => {
    const found = new Set(entries.filter(fits).map((e) => e.person));
    return found.size === 1 ? [...found][0] : null;
  };

  const find = (raw) => {
    const typed = flat(raw);
    if (typed.includes('@')) return only((e) => e.person.email?.toLowerCase() === typed.toLowerCase());
    const name = normalizeName(readPersonName(splitHonorific(typed).rest).name);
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
  const alias = (name, person) => { entries.push({ person, first: '', last: '', full: normalizeName(name) }); };
  return { find, alias };
}

module.exports = { staffIndex, splitHonorific };
