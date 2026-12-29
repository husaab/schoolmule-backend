// The template's own rules (templates.js defaultRules), added to what the
// reader found and marked as assumed. Lessons whose count the description
// didn't give (`unsized`, stored as 1 for now) are left out of them, since
// "at most once a day" can't be judged on a count nobody gave. Pure.
//
//   addDefaultRules(setup, unsized) -> assumptions [{ ruleId, text }]  (appends to setup.rules)
//   defaultRuleAdds(setup, next, unsized, ruleIds) -> patch ops adding the lessons those rules now cover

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
 * After an answer gives counts to lessons that had none, they can join the
 * template's rules ("at most once a day"). The ops that add each lesson now
 * covered to the rule's target, one element at a time, so answers about
 * other classes add theirs too. Nothing is ever taken out of a target: an
 * empty target means every lesson, and one answer can't see another's.
 */
function defaultRuleAdds(setup, next, unsized, ruleIds) {
  const ops = [];
  const fresh = computeDefaults(next, unsized);
  setup.rules.forEach((rule, i) => {
    if (!ruleIds.includes(rule.id) || !Array.isArray(rule.target.activityIds)) return;
    const now = fresh.find((r) => r.kind === rule.kind && sameJson(r.params, rule.params));
    if (!now || !Array.isArray(now.target.activityIds)) return;
    for (const id of now.target.activityIds) {
      if (!rule.target.activityIds.includes(id)) ops.push({ op: 'add', path: `/rules/${i}/target/activityIds/-`, value: id });
    }
  });
  return ops;
}

module.exports = { addDefaultRules, defaultRuleAdds };
