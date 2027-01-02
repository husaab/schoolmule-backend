// Ids and names in a timetable setup. Pure.
//
// slugId is the web's slugId (schoolmule src/lib/timetable/edits.ts) line for
// line, so the backend and the Check screen make the same id from the same
// name. Keep the two in step.

/** "Mr. O'Neil" -> "mr-o-neil", then "mr-o-neil-2" when that is taken. Never changes `taken`. */
function slugId(name, taken = new Set(), fallback = 'item') {
  const base =
    String(name == null ? '' : name)
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40)
      .replace(/-+$/, '') || fallback;
  if (!taken.has(base)) return base;
  let n = 2;
  while (taken.has(`${base}-${n}`)) n += 1;
  return `${base}-${n}`;
}

const list = (v) => (Array.isArray(v) ? v : []);

/** Every id in the setup, so a new one never clashes with any of them. */
function takenIds(setup) {
  const s = setup || {};
  return new Set([
    ...list(s.days).map((d) => d.id),
    ...list(s.days).flatMap((d) => list(d.breaks).map((b) => b.id)),
    ...list(s.groups).map((g) => g.id),
    ...list(s.people).map((p) => p.id),
    ...list(s.places).map((p) => p.id),
    ...list(s.activities).map((a) => a.id),
    ...list(s.rules).map((r) => r.id),
  ]);
}

// Two names are the same when they differ only in case, accents or vowel
// marks, punctuation or spacing. Letters and digits of every script count,
// so two people called "محمد" or "王老师" are found too. (slugId stays ASCII,
// to match the web's ids.)
const nameKey = (name) =>
  String(name == null ? '' : name)
    .normalize('NFKD')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();

// Activities are left out: "Math" for every grade is many lessons, not a duplicate.
const NAMED_LISTS = ['groups', 'people', 'places'];

/**
 * Names that appear more than once in one list, such as two people called
 * "Ms. Khan". Each becomes a question for the user; nothing is merged.
 * Returns [{ list, name, ids }], in setup order.
 */
function findDuplicateNames(setup) {
  const out = [];
  for (const key of NAMED_LISTS) {
    const seen = new Map();
    for (const item of list(setup && setup[key])) {
      const k = nameKey(item && item.name);
      if (!k) continue;
      const entry = seen.get(k);
      if (entry) entry.ids.push(item.id);
      else seen.set(k, { list: key, name: item.name, ids: [item.id] });
    }
    for (const entry of seen.values()) if (entry.ids.length > 1) out.push(entry);
  }
  return out;
}

module.exports = { slugId, takenIds, findDuplicateNames, nameKey };
