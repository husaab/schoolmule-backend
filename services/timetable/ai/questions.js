// The reader's other questions, each answer a patch that applies to the
// setup it returned (option 0 is the suggestion: the web uses it when the
// person doesn't answer). Pure.
//
//   duplicateQuestions(setup)        -> "Is Ms. Khan (Math) the same person as Ms Khan (Art)?"
//   strengthQuestions(setup, unsure) -> '"Quran should be in the morning": is this a must, or a preference?'
//     each -> [{ question, notAsked }]: notAsked is the assumption to list when there's no room to ask
//   questionCopy(template)           -> the question wording, for GET /templates

const { findDuplicateNames } = require('../names');
const { TEMPLATES, wordsFor, listText } = require('../templates');
const { QUESTION_COPY } = require('./leftovers');

const LIST_WORDS = {
  people: () => ({ same: 'the same person as', yes: 'Same person', no: 'Different people', all: 'the same person' }),
  groups: (w) => ({ same: `the same ${w.one.groups} as`, yes: `Same ${w.one.groups}`, no: `Different ${w.many.groups}`, all: `the same ${w.one.groups}` }),
  places: (w) => ({ same: `the same ${w.one.places} as`, yes: `Same ${w.one.places}`, no: `Different ${w.many.places}`, all: `the same ${w.one.places}` }),
};
const STRENGTH = { prefer: 'Prefer: kept when possible', must: 'Must: never broken' };

// Where each list's ids are used: [path to the list in the setup item, list?].
const uses = (setup, list) => {
  const out = [];
  const field = { people: 'peopleIds', groups: 'groupIds', places: 'placeIds' }[list];
  setup.activities.forEach((a, i) => {
    if (list === 'places') {
      if (a.placeId) out.push({ path: `/activities/${i}/placeId`, value: a.placeId, single: true });
    } else out.push({ path: `/activities/${i}/${field}`, value: a[field] });
  });
  setup.rules.forEach((r, i) => {
    if (Array.isArray(r.target[field])) out.push({ path: `/rules/${i}/target/${field}`, value: r.target[field] });
  });
  if (list === 'groups') {
    setup.days.forEach((d, di) =>
      d.breaks.forEach((b, bi) => {
        if (Array.isArray(b.groupIds)) out.push({ path: `/days/${di}/breaks/${bi}/groupIds`, value: b.groupIds });
      }));
  }
  if (setup.pairings && Array.isArray(setup.pairings[field])) out.push({ path: `/pairings/${field}`, value: setup.pairings[field] });
  return out;
};

/**
 * The patch that makes `drop` the same as `keep` everywhere, then removes
 * `drop`. One element at a time, never a whole list, so it still applies
 * (rebasePatch) after other answers changed the same lists: `keep` is added
 * at the end of a list that lacks it, then each `drop` is removed. Removals
 * come last, highest index first, and the items themselves last of all.
 */
function mergePatch(setup, list, keep, drop) {
  const gone = new Set(drop);
  const adds = [];
  const removes = [];
  for (const use of uses(setup, list)) {
    if (use.single) {
      if (gone.has(use.value)) adds.push({ op: 'replace', path: use.path, value: keep });
      continue;
    }
    if (!use.value.some((id) => gone.has(id))) continue;
    if (!use.value.includes(keep)) adds.push({ op: 'add', path: `${use.path}/-`, value: keep });
    for (let k = use.value.length - 1; k >= 0; k -= 1) {
      if (gone.has(use.value[k])) removes.push({ op: 'remove', path: `${use.path}/${k}` });
    }
  }
  const indexes = drop.map((id) => setup[list].findIndex((x) => x.id === id)).filter((i) => i >= 0).sort((a, b) => b - a);
  const items = indexes.map((i) => ({ op: 'remove', path: `/${list}/${i}` }));
  return [...adds, ...removes, ...items];
}

function duplicateQuestions(setup) {
  const w = wordsFor(setup.template);
  const questions = [];
  for (const dup of findDuplicateNames(setup)) {
    const words = LIST_WORDS[dup.list];
    if (!words) continue;
    const wording = words(w);
    const items = dup.ids.map((id) => setup[dup.list].find((x) => x.id === id)).filter(Boolean);
    if (items.length < 2) continue;
    const named = items.map((x) => (x.role ? `${x.name} (${x.role})` : x.name));
    const text = items.length === 2
      ? `Is ${named[0]} ${wording.same} ${named[1]}?`
      : `Are ${listText(named)} ${wording.all}?`;
    questions.push({
      question: {
        id: `same-${dup.list}-${items[0].id}`,
        text,
        options: [
          { label: wording.yes, patch: mergePatch(setup, dup.list, items[0].id, items.slice(1).map((x) => x.id)) },
          { label: wording.no, patch: [] },
        ],
      },
      notAsked: { text: `We kept ${listText(items.map((x) => x.name))} apart for now.` },
    });
  }
  return questions;
}

function strengthQuestions(setup, unsure) {
  const questions = [];
  setup.rules.forEach((rule, i) => {
    if (!unsure.has(rule.id)) return;
    const words = 'quote' in rule.source ? rule.source.quote.replace(/[.!?]+$/, '') : rule.text;
    questions.push({
      question: {
        id: `strength-${rule.id}`,
        text: `"${words}": is this a must, or a preference?`,
        ruleId: rule.id,
        options: [
          { label: STRENGTH.prefer, patch: [] },
          { label: STRENGTH.must, patch: [{ op: 'replace', path: `/rules/${i}/strength`, value: 'must' }] },
        ],
      },
      notAsked: { ruleId: rule.id, text: 'We kept this as a preference for now.' },
    });
  });
  return questions;
}

/** The questions' wording, with {placeholders}, for the web's review screen. */
function questionCopy(template) {
  const t = TEMPLATES[template] || TEMPLATES.school;
  const w = wordsFor(t.id);
  const people = LIST_WORDS.people();
  return {
    leftover: t.id === 'school' ? QUESTION_COPY : null,
    leftoverOptions: t.id === 'school'
      ? { study: 'Make them study periods', free: 'Leave them free', spread: 'Spread them over the core subjects: {counts}' }
      : null,
    samePerson: `Is {a} ${people.same} {b}?`,
    sameGroup: `Is {a} ${LIST_WORDS.groups(w).same} {b}?`,
    samePlace: `Is {a} ${LIST_WORDS.places(w).same} {b}?`,
    strength: '"{quote}": is this a must, or a preference?',
    strengthOptions: STRENGTH,
  };
}

module.exports = { duplicateQuestions, strengthQuestions, questionCopy, mergePatch };
