const { couldBeTheSame } = require('../../../../services/guardians/sameName');

it.each([
  ['Layla Test', 'layla  TEST'], ['L. Testman', 'Layla Testman'], ['Layla Test', 'Layla Sample'], ['Sami Testman', 'Layla Testman'],
  ['', 'Layla Test'], ['Layla Test', null], ['Hélène Test', 'Helene Sample'], ['Li Wu', 'Li Wu'],
])('%s and %s may be one person, or one household', (a, b) => expect(couldBeTheSame(a, b)).toBe(true));

it.each([['Bob Sample', 'Layla Testman'], ['Omar Al Test', 'Huda Al Sample'], ['Omar Abu Test', 'Huda Abu Sample'], ['Mrs Test', 'Mrs Sample']])(
  '%s and %s have nothing in common', (a, b) => expect(couldBeTheSame(a, b)).toBe(false));
