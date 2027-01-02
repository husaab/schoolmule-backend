// services/guardians/sameName.js
//
// An address is typed by hand, and one wrong letter can be another family's.
// Where a typed address turns out to be somebody's account, the names say if it
// can be who was meant. Pure.

const { nameKey } = require('../listImport/values');

// Parts many unrelated names share. Shorter ones ("al", "de") don't count either.
const PARTICLES = new Set(['abu', 'bin', 'bint', 'ibn', 'der', 'van', 'von', 'mrs', 'miss']);
const wordsOf = (key) => key.split(' ').filter((word) => word.length > 2 && !PARTICLES.has(word));

/**
 * Could these be one person, or two of one household who share an address? They
 * are written alike, or have a name in common. A name nobody wrote says nothing
 * against it.
 */
function couldBeTheSame(a, b) {
  const [one, other] = [nameKey(a), nameKey(b)];
  if (!one || !other || one === other) return true;
  const words = new Set(wordsOf(one));
  return wordsOf(other).some((word) => words.has(word));
}

module.exports = { couldBeTheSame };
