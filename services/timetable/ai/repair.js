// When a read makes a setup that doesn't validate, the items at fault are
// left out and listed in `unhandled`, so the rest of the read survives. Pure.
//
//   repairSetup(setup) -> { setup, unhandled: [{ quote, reason }], dropped: { rules, activities } } | null
//
// Each validateSetup error is mapped by its path to one item:
//   /rules/i/...                 the rule goes
//   /activities/i/<optional>     that setting goes (minutes, maxPerDay, placeId, parallelGroup)
//   /activities/i/...            the lesson goes, and leaves the rules that named it;
//                                a rule left naming none of its lessons goes too, never
//                                widened to every lesson
//   /days/d/breaks/b/...         the break goes
//   /people/i/<optional>         that setting goes (role, maxPerDay, maxPerWeek, maxDaysPerWeek)
//   /pairings/...                the round robin goes
// Repeated until it validates (one fix can show another: a break gone leaves
// a rule naming it). Null when an error isn't about one such item, or it
// still doesn't validate after a few rounds.

const { validateSetup } = require('../setupSchema');

const ROUNDS = 5;
const ACTIVITY_OPTIONAL = new Set(['minutes', 'maxPerDay', 'placeId', 'parallelGroup']);
const PERSON_OPTIONAL = new Set(['role', 'maxPerDay', 'maxPerWeek', 'maxDaysPerWeek']);

const clone = (v) => JSON.parse(JSON.stringify(v));
const quoteOf = (rule) => (rule.source && typeof rule.source.quote === 'string' && rule.source.quote) || rule.text || '';

/** The fix for one error path, or null when it isn't about one item. */
function fixFor(path) {
  const k = path.split('/').slice(1);
  const at = (i) => (/^\d+$/.test(k[i] || '') ? Number(k[i]) : null);
  if (k[0] === 'rules' && at(1) !== null) return { type: 'rule', i: at(1) };
  if (k[0] === 'activities' && at(1) !== null) {
    if (k.length === 3 && ACTIVITY_OPTIONAL.has(k[2])) return { type: 'field', list: 'activities', i: at(1), field: k[2] };
    return { type: 'activity', i: at(1) };
  }
  if (k[0] === 'days' && at(1) !== null && k[2] === 'breaks' && at(3) !== null) return { type: 'break', d: at(1), b: at(3) };
  if (k[0] === 'people' && at(1) !== null && k.length === 3 && PERSON_OPTIONAL.has(k[2])) {
    return { type: 'field', list: 'people', i: at(1), field: k[2] };
  }
  if (k[0] === 'pairings') return { type: 'pairings' };
  return null;
}

function oneRound(setup, errors, unhandled, dropped) {
  const fixes = [];
  for (const e of errors) {
    const fix = fixFor(e.path);
    if (!fix) return false;
    fixes.push({ ...fix, message: e.message });
  }
  const seen = new Set();
  const once = (key) => !seen.has(key) && seen.add(key);

  // Settings first: they don't move any index.
  for (const f of fixes.filter((x) => x.type === 'field')) {
    const item = setup[f.list][f.i];
    if (item && once(`${f.list}/${f.i}/${f.field}`)) {
      delete item[f.field];
      unhandled.push({ quote: item.name || '', reason: f.message });
    }
  }
  if (fixes.some((x) => x.type === 'pairings') && setup.pairings) {
    const f = fixes.find((x) => x.type === 'pairings');
    delete setup.pairings;
    unhandled.push({ quote: '', reason: f.message });
  }

  // Breaks, highest index first on each day.
  const breaks = fixes.filter((x) => x.type === 'break' && once(`b/${x.d}/${x.b}`)).sort((a, b) => b.b - a.b);
  for (const f of breaks) {
    const day = setup.days[f.d];
    const gone = day && Array.isArray(day.breaks) ? day.breaks.splice(f.b, 1)[0] : null;
    if (gone) unhandled.push({ quote: (gone && gone.label) || '', reason: f.message });
  }

  // Lessons, then rules: a lesson gone can leave a rule naming nothing.
  const activityIdx = [...new Set(fixes.filter((x) => x.type === 'activity').map((x) => x.i))];
  const ruleIdx = new Set(fixes.filter((x) => x.type === 'rule').map((x) => x.i));
  const goneIds = new Set();
  for (const i of activityIdx) {
    const a = setup.activities[i];
    if (!a) continue;
    if (a && typeof a.id === 'string') goneIds.add(a.id);
    const f = fixes.find((x) => x.type === 'activity' && x.i === i);
    unhandled.push({ quote: (a && a.name) || '', reason: f.message });
  }
  if (goneIds.size) {
    setup.rules.forEach((rule, i) => {
      if (!rule || ruleIdx.has(i)) return;
      for (const holder of [rule.target, rule.params]) {
        for (const key of ['activityIds', 'beforeActivityIds']) {
          if (!holder || !Array.isArray(holder[key])) continue;
          const had = holder[key].length;
          holder[key] = holder[key].filter((id) => !goneIds.has(id));
          // Empty means everyone: a rule that loses all it named goes.
          if (had && !holder[key].length) {
            ruleIdx.add(i);
            unhandled.push({ quote: quoteOf(rule), reason: 'We left this rule out, because what it was about was left out.' });
          }
        }
      }
    });
  }
  for (const i of [...ruleIdx].sort((a, b) => b - a)) {
    const rule = setup.rules[i];
    if (!rule) continue;
    const f = fixes.find((x) => x.type === 'rule' && x.i === i);
    if (f) unhandled.push({ quote: quoteOf(rule), reason: f.message });
    setup.rules.splice(i, 1);
    if (typeof rule.id === 'string') dropped.rules.push(rule.id);
  }
  for (const i of activityIdx.sort((a, b) => b - a)) {
    if (setup.activities[i]) setup.activities.splice(i, 1);
  }
  dropped.activities.push(...goneIds);
  return true;
}

function repairSetup(input) {
  const setup = clone(input);
  const unhandled = [];
  const dropped = { rules: [], activities: [] };
  for (let round = 0; round <= ROUNDS; round += 1) {
    const valid = validateSetup(setup);
    if (valid.ok) return { setup, unhandled, dropped };
    if (round === ROUNDS || !oneRound(setup, valid.errors, unhandled, dropped)) return null;
  }
  return null;
}

module.exports = { repairSetup };
