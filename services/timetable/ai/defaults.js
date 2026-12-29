// The template's own rules (templates.js defaultRules), added to what the
// reader found and marked as assumed. Lessons whose count the description
// didn't give (`unsized`, stored as 1 for now) are left out of them, since
// "at most once a day" can't be judged on a count nobody gave. Pure.
//
//   addDefaultRules(setup, unsized) -> assumptions [{ ruleId, text }]  (appends to setup.rules)
//   defaultRuleOps(setup, next, unsized, ruleIds) -> patch ops that bring those rules in line with `next`

const { TEMPLATES } = require('../templates');
const { slugId, takenIds } = require('../names');

const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);

function computeDefaults(setup, unsized) {
  const t = TEMPLATES[setup.template] || TEMPLATES.school;
  const view = { ...setup, activities: setup.activities.filter((a) => !unsized.has(a.id)) };
  return t.defaultRules(view);
}

function addDefaultRules(setup, unsized) {
  const assumptions = [];
  for (const rule of computeDefaults(setup, unsized)) {
    // The model already read the same rule from the text: keep that one.
    if (setup.rules.some((r) => r.kind === rule.kind && sameJson(r.params, rule.params))) continue;
    const taken = takenIds(setup);
    const id = taken.has(rule.id) ? slugId(rule.id, taken, 'rule') : rule.id;
    setup.rules.push({ ...rule, id });
    assumptions.push({ ruleId: id, text: rule.source.assumed });
  }
  return assumptions;
}

/**
 * After an answer changes counts, the template's rules may no longer match
 * (a subject now more often than there are days can't be "once a day").
 * The ops that bring each of `ruleIds` in line with `next`: a new target and
 * wording, or removing it when it no longer applies to anything.
 */
function defaultRuleOps(setup, next, unsized, ruleIds) {
  const ops = [];
  const fresh = computeDefaults(next, unsized);
  // Highest index first, so a remove never moves a rule still to come.
  const indexes = ruleIds
    .map((id) => setup.rules.findIndex((r) => r.id === id))
    .filter((i) => i >= 0)
    .sort((a, b) => b - a);
  for (const i of indexes) {
    const rule = setup.rules[i];
    const now = fresh.find((r) => r.kind === rule.kind && sameJson(r.params, rule.params));
    if (!now) {
      ops.push({ op: 'remove', path: `/rules/${i}` });
      continue;
    }
    if (!sameJson(now.target, rule.target)) ops.push({ op: 'replace', path: `/rules/${i}/target`, value: now.target });
    if (now.text !== rule.text) ops.push({ op: 'replace', path: `/rules/${i}/text`, value: now.text });
  }
  return ops;
}

module.exports = { addDefaultRules, defaultRuleOps };
