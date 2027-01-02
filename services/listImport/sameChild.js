// services/listImport/sameChild.js
//
// Which rows of the student lists are about one child, which student who is
// here a row is, and who may be the same as whom. Pure.
//
// One name can stand on every row of a list. So nothing here compares each row
// with every other: children of one name are told apart by their OEN and their
// birth date alone, and are looked up by those.

const { flat } = require('./profile');
const { SEVERAL_NAMES, plain, nameKey, readPersonName } = require('./values');

// ── One child ───

const digits = (text) => String(text ?? '').normalize('NFKC').replace(/[\u0660-\u0669\u06F0-\u06F9]/g, (d) => d.charCodeAt(0) & 0xf); // Arabic and Persian ones
/** An OEN as it was written, or '' for a blank: "N/A", "TBD", "?", "000 000 000". A ".0" is a spreadsheet's, not the school's. */
const writtenOen = (text) => {
  const value = flat(text).replace(/^([\p{Nd}\s-]+)\.0+$/u, '$1');
  return /^(?:na|none|nil|null|no|new|notyet|notavailable|pending|applied(?:for)?|unknown|tb[acd]|x+|0*)$/i.test(digits(value).replace(/[^\p{L}\p{N}]+/gu, '')) ? '' : value;
};
/** The OEN as it is compared, whatever a school writes in that column: "S-1001" and "s 1001" are one, "0012" is "12". null for a blank. */
const oenKey = (text) => plain(digits(writtenOen(text))).replace(/[^\p{L}\p{N}]+/gu, '').replace(/^0+(?=.)/, '') || null;
const looksLikeOen = (text) => /^\d{9}$/.test(digits(text).replace(/[\s.-]/g, ''));
/**
 * Whose name this is: the words in the order they are written, a "Last, First"
 * turned round first. A name kept at the school is read the same way, or
 * "Ali, Omar" would be Ali Omar. One with more commas is only ever itself.
 */
const whose = (raw) => { const { name } = readPersonName(raw); return name.includes(',') ? plain(name) : nameKey(name) || plain(name); };
const inOrder = (name) => name.split(' ').sort().join(' ');
/** Does an OEN or a birth date say these are two children? A missing one says nothing. */
const contradicts = (a, b) => Boolean((a.oen && b.oen && a.oen !== b.oen) || (a.born && b.born && a.born !== b.born));
/** Does one of them say it is the same child? */
const agrees = (a, b) => !contradicts(a, b) && Boolean((a.oen && b.oen) || (a.born && b.born));
/** What two rows about one child know together. */
const together = (a, b) => ({ oen: a.oen || b.oen, born: a.born || b.born });

/**
 * What tells one child from another. `words`: those of the name, in any order;
 * `odd`: the cell may be about two; `unread`: there is a birth date, and we can't read it.
 */
const childOf = ({ name, grade, oen, born, written = name, unread = false }) => {
  const own = whose(name);
  return { name: own, words: inOrder(own), grade, oen: oenKey(oen), born: born || null, odd: SEVERAL_NAMES.test(flat(written)), unread };
};

const addTo = (map, key, item) => { if (map.has(key)) map.get(key).push(item); else map.set(key, [item]); };
const listsBy = (items, keyOf) => { const map = new Map(); for (const item of items) { const key = keyOf(item); if (key) addTo(map, key, item); } return map; };
const NONE = Object.freeze([]);
/** The two marks of a child as one key; neither has a "|" in it. */
const marksOf = ({ oen, born }) => `${oen ?? ''}|${born ?? ''}`;
const nameInGrade = (child) => `${child.grade}|${child.name}`;

// ── Is the child here already? ───

/**
 * Children of one name, by their marks. A lookup gives those whom an OEN or a
 * birth date doesn't make another child, as lists: `told` share one of the two,
 * `silent` share neither. `unread`: only with those who have no birth date.
 */
function byMarks(children) {
  const [both, byOen, byBorn] = [listsBy(children, marksOf), listsBy(children, (c) => c.oen || '-'), listsBy(children, (c) => c.born || '-')];
  const at = (map, key) => map.get(key) || NONE;
  return ({ oen, born }, unread = false) => {
    if (unread) return oen ? { told: [at(both, `${oen}|`)], silent: [at(both, '|')] } : { told: [], silent: [at(byBorn, '-')] };
    if (oen && born) return { told: [at(both, `${oen}|${born}`), at(both, `${oen}|`), at(both, `|${born}`)], silent: [at(both, '|')] };
    if (oen) return { told: [at(byOen, oen)], silent: [at(byOen, '-')] };
    if (born) return { told: [at(byBorn, born)], silent: [at(byBorn, '-')] };
    return { told: [], silent: [children] };
  };
}
const lookups = (children, keyOf) => new Map([...listsBy(children, keyOf)].map(([key, list]) => [key, byMarks(list)]));
const nobody = () => ({ told: [], silent: [] });
/** Whether there is one, or more than one: the first two of these lists. */
const firstTwo = (lists) => { const out = []; for (const list of lists) for (const child of list) if (out.push(child) === 2) return out; return out; };

/**
 * Says of each row whether its child is at the school already:
 *   here      { studentId, holdsOen }: certainly this student, or studentId null for "somebody like them": not brought in, and said
 *   repeats   true: another row stands for that student, and this is the same child again
 *   heldBy    the students whose OEN it carries, when it is none of theirs
 * Certain: the name agrees in the order written, and nothing says otherwise or can't be read.
 */
function matchStudents(rows, here) {
  const byOen = listsBy(here, (s) => s.oen);
  const present = here.filter((s) => !s.archived);
  const whole = present.filter((s) => !s.odd);
  const theirOen = new Set(present.filter((s) => s.oen).map((s) => `${s.oen}|${s.words}`)); // their OEN, their words
  const named = lookups(present, nameInGrade);
  const [sureByOen, sureByName] = [lookups(whole, (s) => s.oen && `${s.oen}|${s.name}`), lookups(whole, nameInGrade)];

  const claims = new Map(); // a student who is here -> the rows that are certainly them
  for (const r of rows) {
    const { child } = r;
    const holders = byOen.get(child.oen) || NONE;
    const own = holders.length > 0 && theirOen.has(`${child.oen}|${child.words}`);
    if (!own) {
      if (holders.length) r.heldBy = holders;
      // An OEN that is somebody else's is a mistake on the row, and doesn't say this is another child.
      const { told, silent } = (named.get(nameInGrade(child)) || nobody)(r.heldBy ? { ...child, oen: null } : child);
      if (![...told, ...silent].some((list) => list.length)) continue;
    }
    const sure = child.odd ? undefined : own ? sureByOen.get(`${child.oen}|${child.name}`) : sureByName.get(nameInGrade(child));
    const { told, silent } = (sure || nobody)(child, child.unread);
    const [agreeing, certain] = [firstTwo(told), firstTwo([...told, ...silent])];
    const found = certain.length === 1 ? certain[0] : agreeing.length === 1 ? agreeing[0] : null;
    r.here = { studentId: found?.id ?? null, holdsOen: Boolean(found?.oen) && found.oen === child.oen };
    if (found) addTo(claims, found, r);
  }

  // One row stands for a student: the one whose OEN or birth date says so, wherever it is in the file.
  for (const [student, claimed] of claims) {
    const first = claimed.find((r) => agrees(student, r.child)) || claimed[0];
    let known = together(first.child, student);
    for (const r of claimed) {
      if (r === first) continue;
      const theirs = r.child.oen && r.child.oen === student.oen;
      if (!theirs && contradicts(known, r.child)) {
        // Two children of one name. When nothing says which of them is here, nobody can tell.
        r.here = null;
        if (!agrees(student, first.child)) first.here.studentId = null;
      } else {
        r.repeats = true;
        known = together(known, r.child);
      }
    }
  }
}

// ── Is it one child twice in the lists? ───

/** The OENs that two different children of the lists carry: by the name in the order written, the birth date or the grade, or a cell about two of them. */
function contestedOens(rows) {
  const out = new Set();
  for (const [oen, carriers] of listsBy(rows, (r) => r.child.oen)) {
    const different = (of) => new Set(carriers.map((r) => r.child[of]).filter(Boolean)).size > 1;
    const forTwo = carriers.length > 1 && carriers.some((r) => r.child.odd);
    if (forTwo || different('name') || different('born') || different('grade')) out.add(oen);
  }
  return out;
}

/**
 * The children of one name and grade, as the lists bring them. One is added
 * only when its OEN or birth date tells it from all the others, and what a
 * child is known by is never changed, only filled in: so any two are told
 * apart for good, and at most one has a given pair of marks, or has neither.
 */
function namesakes() {
  const all = [];
  const places = new Map(); // child -> its place in `all`
  const [byPair, byOen, byBorn] = [new Map(), new Map(), new Map()]; // marks -> the first place with them
  const without = { oen: 0, born: 0 }; // where to look for the first child without one: it only ever moves on
  const note = (map, key, place) => { if (key && !(map.get(key) < place)) map.set(key, place); };
  const mark = (child, place) => { byPair.set(marksOf(child), place); note(byOen, child.oen, place); note(byBorn, child.born, place); };
  const pair = (oen, born) => { const place = byPair.get(`${oen}|${born}`); return place !== undefined && marksOf(all[place]) === `${oen}|${born}` ? place : undefined; };
  const firstWithout = (what) => { while (all[without[what]]?.[what]) without[what] += 1; return without[what]; };
  return {
    /** The first who may be this child, or undefined. */
    find({ oen, born }) {
      const found = oen && born ? [pair(oen, born), pair(oen, ''), pair('', born), pair('', '')]
        : oen ? [byOen.get(oen), firstWithout('oen')] : born ? [byBorn.get(born), firstWithout('born')] : [0];
      return all[Math.min(...found.filter((place) => place !== undefined))];
    },
    add(child) { places.set(child, all.push(child) - 1); mark(child, all.length - 1); },
    /** An OEN or a birth date of one of them was filled in. */
    filledIn(child) { if (places.has(child)) mark(child, places.get(child)); },
  };
}

/**
 * Which rows are about a child the lists have had already, taken in their order.
 *   look(row, contested)  -> { again, given, known }: `known` is the child, with what every row about them
 *                         says, and `given` the OEN a new student gets
 *   isHere(child)         has this OEN, and is at the school already
 */
function repeatsIn() {
  const byName = new Map();
  const owners = new Map(); // an OEN -> the child of the lists who has it: no two get one
  const filled = new Map(); // an OEN -> the children who have it from a row that repeats them
  const look = ({ child: from, heldBy }, contested) => {
    // Somebody else's OEN, or one that two children carry, is not given. It still tells this row from another.
    const given = heldBy || contested.has(from.oen) ? null : from.oen;
    const child = { ...from };
    if (!byName.has(nameInGrade(child))) byName.set(nameInGrade(child), namesakes());
    const alike = byName.get(nameInGrade(child));
    // Nobody of another name or birth date carries an OEN that is given: whoever has it is this child.
    const known = owners.get(given)
      ?? (child.odd ? undefined : filled.get(given)?.find((other) => other.name === child.name && !contradicts(other, child)) ?? alike.find(child));
    if (known) {
      Object.assign(known, together(known, child));
      alike.filledIn(known);
      if (given && !filled.get(given)?.includes(known)) addTo(filled, given, known);
      return { again: true, given, known };
    }
    if (given) owners.set(given, child);
    if (!child.odd) alike.add(child);
    return { again: false, given, known: child };
  };
  return { look, isHere: (child) => owners.set(child.oen, child) };
}

// ── Who may be the same as whom? ───

const MAX_WORDS = 8; // of a name, when it is looked for inside others

/** "Omar A. Test" and "Omar Test" with one birth date or OEN: { mark: { words of a name: Set of where the other is } } */
function partsOfEachOther(sets) {
  const found = new Map();
  for (const [mark, bySet] of sets) {
    if (bySet.size < 2) continue;
    const uses = new Map(); // a word only one name has can't be in another
    for (const set of bySet.keys()) for (const word of new Set(set.split(' '))) uses.set(word, (uses.get(word) || 0) + 1);
    const links = new Map();
    const link = (set, wheres) => { if (!links.has(set)) links.set(set, new Set()); for (const where of wheres) links.get(set).add(where); };
    for (const [set, wheres] of bySet) {
      const words = [...new Set(set.split(' '))];
      const shared = words.filter((word) => uses.get(word) > 1).slice(0, MAX_WORDS);
      for (let some = 3; some < 2 ** shared.length; some += 1) { // every choice of two or more of them
        const part = shared.filter((_, i) => some & (1 << i));
        if (part.length < 2 || part.length === words.length) continue;
        const other = part.join(' ');
        if (bySet.has(other)) { link(set, bySet.get(other)); link(other, wheres); }
      }
    }
    found.set(mark, links);
  }
  return found;
}

/**
 * Who a new student may be the same as: names that are alike and share the
 * grade, or the birth date or OEN in any grade. Not said: a middle initial with
 * nothing else in common.
 * @param {Array} children  students here ({ id }, some archived) and rows of the lists ({ row })
 * @returns {(child) => { where: 'school'|'archived'|'lists', link: 'name'|'order'|'link' }|null}  for one of `children`
 */
function alikeAmong(children) {
  const tally = new Map();
  const count = (...key) => tally.get(key.join('|')) || 0; // the name comes last in a key, and is all that may have a "|" in it
  const add = (...key) => tally.set(key.join('|'), count(...key) + 1);
  const whereOf = (child) => (child.row ? 'lists' : child.archived ? 'archived' : 'school');
  const shared = ({ oen, born }) => [born && `born ${born}`, oen && `oen ${oen}`].filter(Boolean);
  const setOf = ({ words }) => { const set = [...new Set(words.split(' '))]; return set.length > 1 ? set.join(' ') : words; };

  const sets = new Map(); // a birth date or an OEN -> the words of a name -> where
  for (const child of children) {
    const [where, set] = [whereOf(child), setOf(child)];
    add(where, child.grade, 'name', child.name);
    add(where, child.grade, 'words', child.words);
    for (const mark of shared(child)) {
      add(where, mark, 'set', set);
      add(where, mark, child.grade, child.words);
      if (!sets.has(mark)) sets.set(mark, new Map());
      if (!sets.get(mark).has(set)) sets.get(mark).set(set, new Set());
      sets.get(mark).get(set).add(where);
    }
  }
  const parts = partsOfEachOther(sets);

  return (child) => {
    const [mine, set, marks] = [whereOf(child), setOf(child), shared(child)];
    for (const where of ['school', 'archived', 'lists']) {
      const sameName = count(where, child.grade, 'name', child.name);
      if (sameName > (mine === where ? 1 : 0)) return { where, link: 'name' }; // more than the child itself
      if (count(where, child.grade, 'words', child.words) > sameName) return { where, link: 'order' };
      if (marks.some((mark) => count(where, mark, 'set', set) > count(where, mark, child.grade, child.words) || parts.get(mark)?.get(set)?.has(where))) return { where, link: 'link' };
    }
    return null;
  };
}

module.exports = { writtenOen, looksLikeOen, childOf, listsBy, matchStudents, contestedOens, repeatsIn, alikeAmong };
