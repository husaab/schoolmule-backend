// "Change anything": the person types a change ("Sr. Maryam only works
// mornings"), the model proposes a patch to the setup, and code decides
// whether it stands. The reply is untrusted: its shape is checked, anything
// outside the schema is dropped, clock times become minutes, new rules get
// the typed words as their source, and the patch must apply and leave a
// valid setup. A reply that doesn't is sent back once with what was wrong.
//
//   revise({ setup, instruction, ctx }) -> { patch, summary, setup }
//     setup: a valid TimetableSetup (the route checks); never changed.
//     ctx.beforeModel(), ctx.onUsage(usage, attempt): as in read.js.
//
// Throws ReviseFailed (422) after two replies that don't work, and
// ReaderUnavailable (502) when the model can't be reached or answers with
// no JSON, twice.

const LIMITS = require('../../../config/timetableLimits');
const { validateSetup, KEYS, PARAM_KEYS, TARGET_KEYS } = require('../setupSchema');
const { applyPatch } = require('../patch');
const { slugId, takenIds } = require('../names');
const { listText } = require('../templates');
const { ReaderUnavailable, ReviseFailed } = require('./errors');
const { newNonce } = require('./fence');
const { askModel, hasKey } = require('./model');
const { reviseMessages } = require('./revisePrompt');
const { parseTime } = require('./toSetup');

const MAX_STEPS = 60;
const REVISE_MAX_TOKENS = 4000;
const OPS = new Set(['add', 'replace', 'remove']);
const ITEM_KEYS = { days: KEYS.day, groups: KEYS.group, people: KEYS.person, places: KEYS.place, activities: KEYS.activity, rules: KEYS.rule };
const ID_FALLBACK = { days: 'day', groups: 'group', people: 'person', places: 'place', activities: 'lesson', rules: 'rule' };
const NOTHING = 'Nothing changed. Try saying it another way.';
const UPDATED = 'Updated your setup.';
const MAX_SUMMARY = 200;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);
const pick = (v, keys) => {
  const out = {};
  if (!isObj(v)) return out;
  for (const k of keys) if (Object.prototype.hasOwnProperty.call(v, k) && v[k] !== undefined) out[k] = v[k];
  return out;
};

/** "08:30" in a startMin or endMin becomes 510, at any depth. */
function fromClock(value, key) {
  if ((key === 'startMin' || key === 'endMin') && typeof value === 'string') {
    const min = parseTime(value);
    return min === null ? value : min;
  }
  if (Array.isArray(value)) return value.map((v) => fromClock(v));
  if (isObj(value)) {
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (k === '__proto__') continue;
      out[k] = fromClock(v, k);
    }
    return out;
  }
  return value;
}

function cleanRule(v, instruction) {
  const rule = pick(v, ['id', 'kind', 'strength', 'weight', 'text']);
  rule.target = pick(v.target, TARGET_KEYS);
  const keys = PARAM_KEYS[rule.kind] || [];
  rule.params = pick(v.params, keys);
  if (Array.isArray(rule.params.windows)) rule.params.windows = rule.params.windows.map((w) => pick(w, KEYS.window));
  // The words typed are the rule's source, whatever the model wrote.
  rule.source = { quote: instruction };
  if (rule.kind === 'load' && rule.params.maxSparesPerDay !== undefined) rule.strength = 'must';
  return rule;
}

function cleanDay(v) {
  const day = pick(v, KEYS.day);
  if (Array.isArray(day.ranges)) day.ranges = day.ranges.map((r) => pick(r, KEYS.range));
  if (Array.isArray(day.breaks)) day.breaks = day.breaks.map((b) => pick(b, KEYS.break));
  return day;
}

/**
 * The model's patch, cleaned: only add/replace/remove steps with a path and
 * (for add and replace) a value; whole items cut to the schema's fields with
 * an id that is theirs; times in minutes. Returns { patch } or { problem }.
 */
function cleanPatch(raw, setup, instruction) {
  if (!isObj(raw) || !Array.isArray(raw.patch)) {
    return { problem: 'Your answer needs a "patch" list of steps.' };
  }
  if (raw.patch.length > MAX_STEPS) return { problem: `Use at most ${MAX_STEPS} steps.` };
  const taken = takenIds(setup);
  const patch = [];
  for (const [i, step] of raw.patch.entries()) {
    if (!isObj(step) || !OPS.has(step.op) || typeof step.path !== 'string' || !step.path.startsWith('/')) {
      return { problem: `Step ${i + 1} needs "op" (add, replace or remove) and a "path" that starts with "/".` };
    }
    if (step.op === 'remove') {
      patch.push({ op: 'remove', path: step.path });
      continue;
    }
    if (!Object.prototype.hasOwnProperty.call(step, 'value')) return { problem: `Step ${i + 1} needs a "value".` };
    const lastKey = step.path.split('/').pop();
    let value = fromClock(step.value, lastKey);

    const item = /^\/(days|groups|people|places|activities|rules)\/(-|\d+)$/.exec(step.path);
    const rulePart = /^\/rules\/(\d+)\/(target|params|source)$/.exec(step.path);
    if (item) {
      const [, list, at] = item;
      if (!isObj(value)) return { problem: `Step ${i + 1} must give a whole item for ${step.path}.` };
      value = list === 'rules' ? cleanRule(value, instruction) : list === 'days' ? cleanDay(value) : pick(value, ITEM_KEYS[list]);
      // A new item, or one that takes another item's id, gets an id of its own.
      const own = step.op === 'replace' && setup[list][Number(at)] ? setup[list][Number(at)].id : null;
      if (typeof value.id !== 'string' || !value.id || (value.id !== own && taken.has(value.id))) {
        value.id = slugId(value.name || value.label || value.text || ID_FALLBACK[list], taken, ID_FALLBACK[list]);
      }
      taken.add(value.id);
    } else if (rulePart) {
      const rule = setup.rules[Number(rulePart[1])];
      if (rulePart[2] === 'target') value = pick(value, TARGET_KEYS);
      // A rule changed in substance takes the words typed as its source.
      if (rulePart[2] === 'source') value = { quote: instruction };
      if (rulePart[2] === 'params' && rule) {
        value = pick(value, PARAM_KEYS[rule.kind] || []);
        if (Array.isArray(value.windows)) value.windows = value.windows.map((w) => pick(w, KEYS.window));
      }
    }
    patch.push({ op: step.op, path: step.path, value });
  }
  return { patch };
}

/** The patch applied and checked: { setup } or { problem } in words the model can act on. */
function tryPatch(setup, patch) {
  let next;
  try {
    next = applyPatch(setup, patch);
  } catch (err) {
    // A PatchError names the path; anything else is a step of the wrong shape.
    return { problem: `${err && err.message ? err.message : 'A step could not be applied'}. That path isn't in the setup.` };
  }
  const valid = validateSetup(next);
  if (!valid.ok) return { problem: valid.errors.slice(0, 5).map((e) => e.message).join(' ') };
  return { setup: next };
}

const ruleText = (r) => (r && typeof r.text === 'string' && r.text.trim()) || 'a rule';

/** The texts of the rules a list of remove steps takes away, in order. */
function removedRules(setup, patch) {
  const rules = [...setup.rules];
  const texts = [];
  for (const step of patch) {
    const i = Number(/^\/rules\/(\d+)$/.exec(step.path)[1]);
    texts.push(ruleText(rules[i]));
    rules.splice(i, 1);
  }
  return texts;
}

function sanitiseSummary(text) {
  if (typeof text !== 'string') return '';
  const line = text
    .replace(/\s*[\u2014\u2013]\s*/g, ', ')
    .replace(/\s+/g, ' ')
    .replace(/^[,\s]+|[,\s]+$/g, '')
    .trim();
  return line.length > MAX_SUMMARY ? `${line.slice(0, MAX_SUMMARY - 3).trimEnd()}...` : line;
}

/** "Added a rule: X", "Removed a rule: X", or the model's own words, made plain. */
function summarise(setup, patch, modelSummary) {
  if (!patch.length) return NOTHING;
  if (patch.every((s) => s.op === 'add' && /^\/rules\/(-|\d+)$/.test(s.path))) {
    const texts = patch.map((s) => ruleText(s.value));
    return texts.length === 1 ? `Added a rule: ${texts[0]}` : `Added ${texts.length} rules: ${listText(texts)}`;
  }
  if (patch.every((s) => s.op === 'remove' && /^\/rules\/\d+$/.test(s.path))) {
    const texts = removedRules(setup, patch);
    return texts.length === 1 ? `Removed a rule: ${texts[0]}` : `Removed ${texts.length} rules: ${listText(texts)}`;
  }
  return sanitiseSummary(modelSummary) || UPDATED;
}

async function revise({ setup, instruction, ctx = {} }) {
  const words = String(instruction || '').replace(/\s+/g, ' ').trim().slice(0, LIMITS.MAX_INSTRUCTION_CHARS);
  if (!hasKey()) throw new ReaderUnavailable();
  const messages = reviseMessages({ setup, instruction: words, nonce: newNonce() });
  if (ctx.beforeModel) await ctx.beforeModel();

  let answeredJson = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await askModel({ messages, maxTokens: REVISE_MAX_TOKENS, timeoutMs: LIMITS.REVISE_TIMEOUT_MS });
    if (answer.usage && ctx.onUsage) await ctx.onUsage(answer.usage, attempt);
    if (answer.reason === 'no_key') throw new ReaderUnavailable();
    if (!answer.ok) continue;
    answeredJson = true;
    const cleaned = cleanPatch(answer.json, setup, words);
    const applied = cleaned.problem ? cleaned : tryPatch(setup, cleaned.patch);
    if (!applied.problem) {
      return { patch: cleaned.patch, summary: summarise(setup, cleaned.patch, answer.json.summary), setup: applied.setup };
    }
    // Once more, with what was wrong.
    messages.push(
      { role: 'assistant', content: JSON.stringify(answer.json) },
      { role: 'user', content: `That patch didn't work: ${applied.problem} Answer again with the whole corrected patch.` },
    );
  }
  if (answeredJson) throw new ReviseFailed();
  throw new ReaderUnavailable();
}

module.exports = { revise, summarise, sanitiseSummary, cleanPatch };
