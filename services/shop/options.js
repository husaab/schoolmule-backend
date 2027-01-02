// services/shop/options.js
//
// A product's options (slice 6) and who it is for, as pure functions: the
// office's options checked, a combination checked and named, the old sizes
// body read as one option, a photo kept on its choice when options change,
// and the words families and the office see ("For Grades 1 to 3 · 1 per
// student"). services/shop/variants.js saves with them.
//
// Rules this module keeps:
//   - A product has no options (one variant, "One size") or 1 to 3, each a
//     name (1 to 20 characters, unique in any case) and its values (1 to 40
//     characters, unique within the option in any case): 1 to 20 values, or
//     up to 40 when the product has only one option (the 40 sizes a product
//     could have before options).
//   - The options make at most 200 combinations (every value of each, times
//     the others).
//   - A combination's label is its values joined with " / " ("Youth M / Navy");
//     with one option it is the value itself, so a sized product reads as before.
//   - A school's grades are JK, SK and 1 to 8, and on to its highest with high
//     school on. cleanGrades knows the order; catalog.js asks what a school has.

const { GRADE_CODES } = require('../../utils/gradeRank');
const { ShopError, requiredText } = require('./common');

const MAX_OPTIONS = 3;
const MAX_OPTION_NAME = 20;
const MAX_VALUE = 40;
const MAX_VALUES = 20;
const MAX_VALUES_ONE_OPTION = 40;
const MAX_COMBINATIONS = 200;
const SEPARATOR = ' / ';
const DEFAULT_OPTION = 'Size';

const MESSAGES = Object.freeze({
  optionsList: 'Send the options as a list.',
  tooManyOptions: `A product can have up to ${MAX_OPTIONS} options.`,
  optionShape: 'Send each option with its name and its choices.',
  optionName: 'Every option needs a name.',
  optionNameLong: `Keep each option's name to ${MAX_OPTION_NAME} characters.`,
  valueLong: `Keep each choice to ${MAX_VALUE} characters.`,
  combination: 'Choose one of each option for every combination.',
  noCombination: 'Add at least one combination.',
});

const lower = (s) => String(s).toLowerCase();

/** "A product can have up to 200 combinations. This would make 240." */
const tooManyCombinations = (n) => `A product can have up to ${MAX_COMBINATIONS} combinations. This would make ${n}.`;

/** How many combinations the options make. */
const combinationCount = (options) => (options.length ? options.reduce((n, o) => n * o.values.length, 1) : 1);

/**
 * The options as the office sent them, checked: [{ name, values }] in the
 * office's order, trimmed, without HTML. Throws a ShopError (400) in the
 * product's voice.
 */
function cleanOptions(raw) {
  if (!Array.isArray(raw)) throw new ShopError(400, MESSAGES.optionsList);
  if (raw.length > MAX_OPTIONS) throw new ShopError(400, MESSAGES.tooManyOptions);
  const maxValues = raw.length === 1 ? MAX_VALUES_ONE_OPTION : MAX_VALUES;
  const names = new Map(); // lower case → as first typed
  const options = raw.map((o) => {
    if (!o || typeof o !== 'object' || Array.isArray(o)) throw new ShopError(400, MESSAGES.optionShape);
    const name = requiredText(o.name, MAX_OPTION_NAME, { empty: MESSAGES.optionName, tooLong: MESSAGES.optionNameLong });
    if (names.has(lower(name))) throw new ShopError(400, `You have two options called ${names.get(lower(name))}.`);
    names.set(lower(name), name);
    if (!Array.isArray(o.values)) throw new ShopError(400, MESSAGES.optionShape);
    if (o.values.length === 0) throw new ShopError(400, `Give ${name} at least one choice.`);
    if (o.values.length > maxValues) throw new ShopError(400, `${name} can have up to ${maxValues} choices.`);
    const seen = new Map();
    const values = o.values.map((v) => {
      if (typeof v !== 'string' && typeof v !== 'number') throw new ShopError(400, MESSAGES.optionShape);
      const value = requiredText(v, MAX_VALUE, { empty: `Every choice of ${name} needs a name.`, tooLong: MESSAGES.valueLong });
      if (seen.has(lower(value))) throw new ShopError(400, `${name} has ${seen.get(lower(value))} twice.`);
      seen.set(lower(value), value);
      return value;
    });
    return { name, values };
  });
  const n = combinationCount(options);
  if (options.length && n > MAX_COMBINATIONS) throw new ShopError(400, tooManyCombinations(n));
  return options;
}

/** The label of a combination: its values joined with " / ". */
const labelOf = (values) => values.join(SEPARATOR);

/**
 * A combination as sent, checked against the options: one value of each, in
 * the options' order, spelled as the option spells it (any case matches).
 * Answers { values, index } (index: each value's place in its option, for
 * sorting); throws when it doesn't name one value of each option.
 */
function cleanCombination(raw, options) {
  if (!Array.isArray(raw) || raw.length !== options.length) throw new ShopError(400, MESSAGES.combination);
  const values = [];
  const index = [];
  raw.forEach((v, i) => {
    const typed = typeof v === 'string' || typeof v === 'number' ? lower(String(v).trim()) : null;
    const at = typed == null ? -1 : options[i].values.findIndex((x) => lower(x) === typed);
    if (at < 0) throw new ShopError(400, MESSAGES.combination);
    values.push(options[i].values[at]);
    index.push(at);
  });
  return { values, index };
}

/** Orders combinations as the options list them: the first option's values outermost. */
const byGrid = (a, b) => {
  for (let i = 0; i < a.index.length; i += 1) if (a.index[i] !== b.index[i]) return a.index[i] - b.index[i];
  return 0;
};

/** Is `values` a combination of `options` (one value of each, as spelled)? */
const isCombination = (values, options) => Array.isArray(values) && values.length === options.length && options.length > 0
  && values.every((v, i) => options[i].values.includes(v));

/** A product's options as stored (jsonb), read safely: [] when unset or malformed. */
function optionsOf(row) {
  const raw = row && row.options;
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((o) => o && typeof o.name === 'string' && Array.isArray(o.values))
    .map((o) => ({ name: o.name, values: o.values.map(String) }));
}

/**
 * Where a photo tied to a choice goes after the options change, or null
 * (untied). Its option is found by name (any case), else in the same place
 * when the number of options didn't change (a renamed option). Its value is
 * kept when the option still has it, else it follows a rename: the
 * combinations the save kept that had the old value all have one new value
 * in that option. `kept` is [{ before: values[], after: values[] }].
 */
function retie({ optionIndex, optionValue }, { before, after, kept }) {
  const old = before[optionIndex];
  if (!old || after.length === 0) return null;
  let k = after.findIndex((o) => lower(o.name) === lower(old.name));
  if (k < 0 && after.length === before.length) k = optionIndex;
  if (k < 0) return null;
  const same = after[k].values.find((v) => lower(v) === lower(optionValue));
  if (same) return { optionIndex: k, optionValue: same };
  const moved = new Set(kept.filter((p) => p.before[optionIndex] === optionValue && p.after[k] != null).map((p) => p.after[k]));
  if (moved.size === 1) return { optionIndex: k, optionValue: [...moved][0] };
  return null;
}

// ─── Who can buy it ─────────────────────────────────────────────────

const gradeRank = (g) => GRADE_CODES.indexOf(g);
const isKindergarten = (g) => g === 'JK' || g === 'SK';

/** "a", "a and b", "a, b and c". */
function andList(items) {
  if (items.length <= 1) return items.join('');
  return `${items.slice(0, -1).join(', ')} and ${items[items.length - 1]}`;
}

/** The school's grades, checked: each one of them (else 400), once each, in the school's order. */
function cleanGrades(raw) {
  if (raw == null) return [];
  if (!Array.isArray(raw)) throw new ShopError(400, "Choose from your school's grades.");
  const out = new Set();
  for (const g of raw) {
    const grade = String(g ?? '').trim().toUpperCase();
    if (gradeRank(grade) < 0) throw new ShopError(400, "Choose from your school's grades.");
    out.add(grade);
  }
  return [...out].sort((a, b) => gradeRank(a) - gradeRank(b));
}

/**
 * The grades in words: "Grades 1 to 3", "Grade 5", "JK and SK", "Grades 1,
 * 3 and 5", "JK to Grade 2", "JK and Grades 4 to 6". '' for none.
 */
function gradePhrase(grades) {
  const sorted = [...new Set((grades || []).map(String))].filter((g) => gradeRank(g) >= 0).sort((a, b) => gradeRank(a) - gradeRank(b));
  const runs = [];
  for (const g of sorted) {
    const run = runs[runs.length - 1];
    if (run && gradeRank(g) === gradeRank(run[run.length - 1]) + 1) run.push(g);
    else runs.push([g]);
  }
  const words = [];
  const numbers = [];
  for (const run of runs) {
    const first = run[0];
    const last = run[run.length - 1];
    if (run.every(isKindergarten)) words.push(...run);
    else if (isKindergarten(first)) words.push(`${first} to Grade ${last}`);
    else if (run.length >= 3) numbers.push(`${first} to ${last}`);
    else numbers.push(...run);
  }
  if (numbers.length) words.push(numbers.length === 1 && !numbers[0].includes(' to ') ? `Grade ${numbers[0]}` : `Grades ${andList(numbers)}`);
  return andList(words);
}

/** A child's grade in words: "Grade 5", "JK"; null without one. */
const gradeWords = (grade) => {
  const g = grade == null ? '' : String(grade).trim();
  if (!g) return null;
  return /^\d+$/.test(g) ? `Grade ${g}` : g;
};

/** Is the product limited: certain grades, or a number per student or family? */
const isLimited = ({ grades, limitQty }) => (Array.isArray(grades) && grades.length > 0) || limitQty != null;

/** "For Grades 1 to 3 · 1 per student", "For Grade 5", "2 per family"; null when it isn't limited. */
function limitLine({ grades = [], limitQty = null, limitPer = null }) {
  const parts = [];
  if (grades && grades.length) parts.push(`For ${gradePhrase(grades)}`);
  if (limitQty != null && limitPer) parts.push(`${limitQty} per ${limitPer}`);
  return parts.length ? parts.join(' · ') : null;
}

/** A limit as the office sent it (after merging with the product's): both set, or neither. */
function cleanLimit(limitQty, limitPer) {
  if (limitQty != null && (!Number.isInteger(limitQty) || limitQty < 1 || limitQty > 99)) {
    throw new ShopError(400, 'Choose a limit from 1 to 99.');
  }
  if (limitPer != null && !['student', 'family'].includes(limitPer)) throw new ShopError(400, 'Choose per student or per family.');
  if ((limitQty == null) !== (limitPer == null)) throw new ShopError(400, 'Choose how many, and whether it is per student or per family.');
  return { limitQty: limitQty ?? null, limitPer: limitPer ?? null };
}

module.exports = {
  cleanOptions,
  cleanCombination,
  combinationCount,
  labelOf,
  byGrid,
  isCombination,
  optionsOf,
  retie,
  cleanGrades,
  gradePhrase,
  gradeWords,
  isLimited,
  limitLine,
  cleanLimit,
  andList,
  tooManyCombinations,
  MESSAGES,
  MAX_OPTIONS,
  MAX_OPTION_NAME,
  MAX_VALUE,
  MAX_VALUES,
  MAX_VALUES_ONE_OPTION,
  MAX_COMBINATIONS,
  SEPARATOR,
  DEFAULT_OPTION,
  GRADES: GRADE_CODES,
};
