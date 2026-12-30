// Backend school utilities for normalizing school names

const nameCache = require('../services/schools/nameCache');

// Only the fallback when the schools table can't be read: names come from
// schools.name, through services/schools/nameCache.js. A new school needs no
// entry here.
const schoolDisplayNames = {
  PLAYGROUND: 'Playground School',
  ALHAADIACADEMY: 'Al Haadi Academy',
  JCC: 'Jaffari Community Centre',
  ALZAHRAINSTITUTE: 'Al-Zahra Institute',
  PETERBOROUGHMONTESSORI: 'Peterborough Montessori',
  BLISSCARMANPS: 'Bliss Carman Public School',
  GREENHILLISLAMICSCHOOL: 'Greenhill Islamic School',
};

/**
 * Convert a School enum value into its user-friendly display name: the
 * school's own name, else the built-in one, else the raw enum capitalized and
 * spaced.
 */
function getSchoolName(raw) {
  const name = nameCache.lookup(raw);
  if (name) return name;
  if (schoolDisplayNames[raw]) {
    return schoolDisplayNames[raw];
  }
  // fallback: e.g. "MY_SCHOOL_ENUM" "My School Enum"
  return raw
    .toLowerCase()
    .split(/[_\s]+/)
    .map(w => w.charAt(0).toUpperCase() + w.slice(1))
    .join(' ');
}

module.exports = {
  schoolDisplayNames,
  getSchoolName
};