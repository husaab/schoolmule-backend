// services/schoolSignup/source.js
//
// Where a school that starts itself came from. Both are extras: one that can't
// be read is dropped, and never stops a school from being made.

// The answers to "How did you hear about SchoolMule?". The page's list is the
// web's lib/observeSchools.ts (HEARD_FROM); the words there and here must match.
const HEARD_FROM = {
  school: 'Another school',
  search: 'Google or another search',
  ai: 'ChatGPT or another AI',
  social: 'Facebook, LinkedIn or Reddit',
  event: 'An association or event',
  letter: 'A letter or email from SchoolMule',
  other: 'Something else',
};

// The word in a link we made, such as /start?from=ofis. Anyone can type one, so it is kept plain and short.
const FROM_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;

/** @returns {{ heardFrom: string|null, cameFrom: string|null }} what can be kept of what the page sent */
function readSource({ heardFrom, cameFrom } = {}) {
  const word = typeof cameFrom === 'string' ? cameFrom.trim().toLowerCase() : '';
  return {
    heardFrom: typeof heardFrom === 'string' && Object.hasOwn(HEARD_FROM, heardFrom) ? heardFrom : null,
    cameFrom: FROM_RE.test(word) ? word : null,
  };
}

module.exports = { HEARD_FROM, readSource };
