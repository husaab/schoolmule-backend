// services/assistant/guide/find.js
//
// Looks things up in the site guide (catalog.js) for the find_feature tool.
// Plain word matching: the catalogue is small, every entry lists the words
// people use for it, and the model has already turned the person's question
// into a short query.

const { ENTRIES, STAFF, FULL_ADMIN, PARENT } = require('./catalog');

const STOP = new Set(['a', 'an', 'the', 'to', 'of', 'in', 'on', 'for', 'and', 'or', 'do', 'i', 'my', 'mine', 'own', 'how', 'where', 'is', 'are', 'can', 'find', 'page', 'from', 'with', 'what', 'it',
  // Words that say nothing about which page: "all" once sent "mark all my classes" to All Messages.
  'all', 'me', 'please', 'show', 'open', 'go', 'get', 'want', 'need', 'one', 'each', 'every', 'everyone', 'there', 'this', 'that', 'we', 'our', 'you', 'your',
  // Verbs any page could take: "change my password" once went to What's New, which listed "changes".
  'change', 'update', 'edit', 'upload', 'set', 'make', 'put', 'see', 'view', 'look', 'use',
  // Words that ask about the school's data, not a page: "student count" is a number, not "who counts in the class average".
  'many', 'count', 'counts', 'number', 'total']);
/**
 * Verbs that only say what to do, but tell apart pages that both fit the rest:
 * "add a student" is Students, not Student Views; "create a form" is the Form
 * Builder, not Form Submissions. They never match a page on their own and are
 * not part of what has to be matched for a clear answer ("add a holiday" is
 * the calendar, plainly).
 */
const VERBS = new Set(['add', 'create', 'new', 'send']);
// "What's" is "whats" and "child's" is "childs" (so "child"), not a stray "s".
const wordsOf = (text) => String(text || '').toLowerCase().replace(/['\u2019]/g, '').replace(/[^a-z0-9\s-]/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));
// The person asks about their own page: "my pay" is My Attendance, not Staff Attendance.
// Modest, under 1.5 (a title word weighs 3, another word 2): a title match
// still beats the same words among an own page's others, so "my report cards"
// stays Report Cards and doesn't become My signature.
const POSSESSIVE = /\b(?:my|mine|own)\b/i;
const OWN_BOOST = 1.3;
// A page they can't open, behind one they can that matches as many of their
// words: enough to fall below an equal match, not enough to hide a page that
// is the only one matching ("the principal signature" for a teacher).
const CLOSED_PENALTY = 0.6;
// "grades" and "grade", "templates" and "template" count as the same word.
// "classes" and "class", "batches" and "batch": -es after s, x, z, ch or sh goes too.
const stem = (word) => {
  if (word.length > 4 && /(?:s|x|z|ch|sh)es$/.test(word)) return word.slice(0, -2);
  return word.length > 3 && word.endsWith('s') && !word.endsWith('ss') ? word.slice(0, -1) : word;
};

// "SchoolMule" is a name, not a longer way to say "school": "contact the school" is not "contact SchoolMule".
const PRODUCT = stem('schoolmule');

const termsOf = (entry) => ({ title: new Set(wordsOf(entry.title).map(stem)), others: new Set(entry.words.flatMap(wordsOf).map(stem)) });

/**
 * How much each word says about which page, for one audience's entries: a
 * word only one page uses ("stamp") counts fully, one many pages use
 * ("report", "student") counts less. Without it, "the stamp at the bottom of
 * report cards" went to Report Templates, which matched "report" and "card".
 */
function rarityOf(entries) {
  const pages = new Map();
  for (const entry of entries) {
    const { title, others } = termsOf(entry);
    for (const word of new Set([...title, ...others])) pages.set(word, (pages.get(word) || 0) + 1);
  }
  const n = Math.max(2, entries.length);
  return (word) => (pages.has(word) ? Math.max(0.25, Math.log(n / pages.get(word)) / Math.log(n)) : 1);
}

/**
 * How well an entry answers the query: its title counts most, then the words
 * people use for it, each by how rare the word is. A verb counts only where
 * the entry names it, never cut short. -> { score, matched } (matched: words, not verbs)
 */
function score(entry, queryWords, rarity, verbs = []) {
  const { title, others } = termsOf(entry);
  let total = 0;
  let matched = 0;
  for (const word of queryWords) {
    if (title.has(word)) total += 3 * rarity(word);
    else if (others.has(word)) total += 2 * rarity(word);
    else {
      // A word cut short ("gradeb", "timetab"); "fee" is too short to be "feedback".
      const near = word.length > 3 && word !== PRODUCT && [...title, ...others].find((known) => known.length > 3 && known !== PRODUCT && (known.startsWith(word) || word.startsWith(known)));
      if (!near) continue;
      total += rarity(near);
    }
    matched += 1;
  }
  for (const verb of verbs) {
    if (title.has(verb)) total += 3 * rarity(verb);
    else if (others.has(verb)) total += 2 * rarity(verb);
  }
  return { score: Math.round(total * 100) / 100, matched };
}

/** Whether this account can open the entry's page. `access` is req.access. */
function canOpen(entry, access) {
  if (entry.needs === PARENT) return Boolean(access && access.view === 'PARENT');
  if (!access || !access.isStaffView) return false;
  if (entry.needs === STAFF) return true;
  if (entry.needs === FULL_ADMIN) return Boolean(access.isFullAdmin);
  return entry.needs.some((key) => access.permissions.has(key));
}

/** Who can open it, said plainly, for someone who can't. */
function whoCan(entry) {
  if (entry.needs === PARENT) return 'A parent or guardian, in the parent portal';
  if (entry.needs === STAFF) return 'Any teacher or administrator';
  if (entry.needs === FULL_ADMIN) return 'A full administrator of the school';
  return 'Someone whose role includes this area, such as an administrator';
}

/** The pages only a school with Grades 9 to 12 has. */
const HIGH_SCHOOL_PAGES = ENTRIES.filter((entry) => entry.highSchool).map((entry) => entry.id);

const AUDIENCES = {
  staff: ENTRIES.filter((entry) => entry.needs !== PARENT),
  parent: ENTRIES.filter((entry) => entry.needs === PARENT),
};
// The pages one school has, and how rare each word is among them: a page it
// doesn't have must not change what it finds. A few sets in all, each worked out once.
const offeredSets = new Map();
function offered(audience, without) {
  const key = [audience, ...[...without].sort()].join(' ');
  if (!offeredSets.has(key)) {
    const entries = AUDIENCES[audience].filter((entry) => !without.includes(entry.id));
    offeredSets.set(key, { entries, rarity: rarityOf(entries) });
  }
  return offeredSets.get(key);
}

/**
 * The entries that best answer `query`, best first. A parent is shown the
 * parent portal's pages, and staff never are.
 *
 * Asked about "my" something, the person's own pages (`own`) count a little
 * more. Given `canOpen(entry)`, a page they can't open drops behind one they
 * can that matches as many of their words: a teacher's "upload my signature
 * for report cards" is their own signature, not the principal's in School
 * Assets; "the principal signature" still finds School Assets.
 *
 * `without`: the ids of pages this school doesn't have.
 * @returns {Array<{entry: object, score: number, matched: number, of: number}>}
 */
function find(query, { limit = 3, parent = false, canOpen: openable = null, without = [] } = {}) {
  const stems = [...new Set(wordsOf(query).map(stem))];
  const queryWords = stems.filter((word) => !VERBS.has(word));
  const verbs = stems.filter((word) => VERBS.has(word));
  if (queryWords.length === 0) return [];
  const audience = parent ? 'parent' : 'staff';
  const possessive = POSSESSIVE.test(String(query || ''));
  const { entries, rarity } = offered(audience, without);
  const matches = entries
    .map((entry) => ({ entry, ...score(entry, queryWords, rarity, verbs), of: queryWords.length }))
    .filter((hit) => hit.matched > 0);
  const closed = new Set(openable ? matches.filter((hit) => !openable(hit.entry)).map((hit) => hit.entry) : []);
  // The most of their words any page they can open matched.
  const bestOpen = Math.max(0, ...matches.filter((hit) => !closed.has(hit.entry)).map((hit) => hit.matched));
  const hits = matches.map((hit) => {
    let weight = possessive && hit.entry.own ? OWN_BOOST : 1;
    if (closed.has(hit.entry) && bestOpen >= hit.matched) weight *= CLOSED_PENALTY;
    return { ...hit, score: Math.round(hit.score * weight * 100) / 100 };
  });
  hits.sort((a, b) => b.score - a.score || a.entry.title.localeCompare(b.entry.title));
  // A weak echo of a strong match is noise: keep what is close to the best.
  const floor = hits.length ? Math.max(1, hits[0].score * 0.4) : 0;
  return hits.filter((hit) => hit.score >= floor).slice(0, limit);
}

/** The page to open: the class's own page when the entry has one and a class is known. */
function pathFor(entry, classId) {
  if (entry.classPath && classId) return entry.classPath.replace(':classId', classId);
  return entry.path;
}

/**
 * Whether the best hit is the answer, not one of several: a button opens it
 * only then. It has to stand out from the next, carry a distinctive word, and
 * match more than half of what was asked: "compare Math grades across all
 * classes" matched only "grades" in "Publish grades to parents", and "count
 * the students in grade 5" only "count" and "students" in "Leave a student
 * out of the class average"; both showed a button.
 */
const isClear = (hits) => {
  if (hits.length === 0) return false;
  const [best, next] = hits;
  return best.score >= 2 && best.matched * 2 > best.of && (!next || best.score > next.score);
};

module.exports = { HIGH_SCHOOL_PAGES, find, canOpen, whoCan, pathFor, isClear, stem };
