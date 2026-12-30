// The reader: pasted words, PDFs and photos in, a TimetableSetup out, with
// the questions worth asking and what it assumed (design 7). The model only
// translates words into names and wording; everything else happens here, in
// code, in this order:
//
//   1. prepareUploads: PDFs read here, scans and photos as content parts.
//   2. One model call (readPrompt.js), retried once only when the model is
//      at fault: no JSON, or JSON that isn't shaped like a reading. A setup
//      our own code can't make valid is never sent back to the model.
//   3. toSetup: code makes the ids and resolves the names, within the caps;
//      validateSetup. An item that still doesn't validate moves to
//      `unhandled` (repair.js) and the rest of the read is kept. When that
//      can't be done, the answer is an empty setup that says so.
//   4. quotes.js: every rule's quote checked against what the person gave.
//   5. defaults.js: the template's own rules, marked as assumed.
//   6. Questions: the same name twice, a rule's strength, periods left over.
//   7. quickCheck.
//   8. plainWords.js: no em dashes in anything it says (questions, notes,
//      assumptions, the summary). Quotes stay as the person wrote them.
//
//   readSchool({ text, files, template, setup, ctx }) -> ReadResult
//     setup: the person's current setup, if any, valid or not: its names are
//            passed to the model as context (it isn't merged).
//     ctx.known: more names already in use ({ groups, people, places, activities }).
//     ctx.beforeModel(): called once before the first model call; throw to refuse.
//     ctx.onUsage(usage, attempt): after each model call that reported tokens;
//            attempt 0 is the first call, 1 the retry.
//
// Throws UploadError (400) for files it won't take and ReaderUnavailable
// (502) when the model can't be reached or answers with no JSON, twice.

const LIMITS = require('../../../config/timetableLimits');
const logger = require('../../../logger');
const { TEMPLATES, wordsFor, listText } = require('../templates');
const { validateSetup } = require('../setupSchema');
const { takenIds, findDuplicateNames } = require('../names');
const { quickCheck } = require('../quickCheck');
const { blankSetup } = require('../blank');
const { prepareUploads } = require('../files/prepareUploads');
const { ReaderUnavailable } = require('./errors');
const { newNonce, stripFences } = require('./fence');
const { askModel, hasKey } = require('./model');
const { readMessages } = require('./readPrompt');
const { toSetup, dropRepeatedRules } = require('./toSetup');
const { checkQuotes } = require('./quotes');
const { findCycle, CYCLE_REASON } = require('./cycles');
const { addDefaultRules } = require('./defaults');
const { leftoverQuestions, notAskedText } = require('./leftovers');
const { duplicateQuestions, strengthQuestions } = require('./questions');
const { repairSetup } = require('./repair');
const { plainReading } = require('./plainWords');

const MAX_QUESTIONS = 3;
const READ_MAX_TOKENS = 8000;

const EMPTY_SUMMARY =
  "We couldn't find a timetable in that. Try describing your classes, teachers and subjects, or start from a blank form.";
const NOT_A_READING =
  "We couldn't turn that into a timetable. Try describing it another way, or start from a blank form.";
const TRUNCATED = `Your files have more text than we can read at once, so we read the first ${LIMITS.MAX_FILE_TEXT_CHARS.toLocaleString('en-US')} characters.`;

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

// What a reading may hold (readPrompt.js). A reply with none of these is the model's fault.
const REPLY_KEYS = ['lessonMinutes', 'days', 'dayRanges', 'breaks', 'groups', 'people', 'places', 'activities', 'rules', 'roundRobin', 'cycle', 'unhandled', 'summary'];
const isReading = (reply) => isObj(reply) && REPLY_KEYS.some((k) => k in reply);
const nonSpace = (s) => s.replace(/\s/g, '').length;

function emptyResult(template, unhandled) {
  const setup = blankSetup(template);
  return { setup, questions: [], assumptions: [], unhandled, quickCheck: quickCheck(setup), summary: EMPTY_SUMMARY };
}

// A known name is only a spelling guide: the first 120 characters are plenty (readPrompt caps the block).
const KNOWN_NAME_CHARS = 120;

/**
 * The names in the current setup and in ctx.known, for the prompt. The setup
 * may be a half-edited draft that doesn't validate: anything that isn't a
 * list of items with a name in words is passed over.
 */
function knownNames(current, known) {
  const out = { groups: [], people: [], places: [], activities: [] };
  const nameOf = (x) => (typeof x === 'string' ? x : isObj(x) && typeof x.name === 'string' ? x.name : null);
  for (const key of Object.keys(out)) {
    const fromSetup = isObj(current) && Array.isArray(current[key]) ? current[key].map((x) => isObj(x) && nameOf(x)) : [];
    const fromCtx = isObj(known) && Array.isArray(known[key]) ? known[key].map(nameOf) : [];
    out[key] = [...new Set([...fromSetup, ...fromCtx]
      .filter((n) => typeof n === 'string')
      .map((n) => n.slice(0, KNOWN_NAME_CHARS))
      .filter((n) => n.trim()))];
  }
  return Object.values(out).some((l) => l.length) ? out : null;
}

const plural = (n, one, many) => `${n} ${n === 1 ? one : many}`;

/** "We found 10 classes, 14 teachers and 4 rules from your words, plus 1 we assumed." */
function summarise(setup) {
  const w = wordsFor(setup.template);
  const quoted = setup.rules.filter((r) => 'quote' in r.source).length;
  const assumed = setup.rules.length - quoted;
  const parts = [];
  if (setup.groups.length) parts.push(plural(setup.groups.length, w.one.groups, w.many.groups));
  if (setup.people.length) parts.push(plural(setup.people.length, w.one.people, w.many.people));
  if (!parts.length) parts.push(plural(setup.activities.length, w.one.activities, w.many.activities));
  if (quoted) parts.push(`${plural(quoted, 'rule', 'rules')} from your words`);
  const found = `We found ${listText(parts)}`;
  if (!assumed) return `${found}.`;
  return quoted ? `${found}, plus ${assumed} we assumed.` : `${found}, plus ${plural(assumed, 'rule', 'rules')} we assumed.`;
}

/** The same line once only. */
function uniqueLines(items) {
  const seen = new Set();
  return items.filter((u) => {
    const key = `${u.quote}\u0000${u.reason}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/** A model reply (a reading) made into a ReadResult. */
function build(reply, { template, text, fileTexts, fromPictures, notes }) {
  const read = toSetup(reply, { template });
  let { setup } = read;
  const { unsized, unsure } = read;
  const school = TEMPLATES[template].dayMode === 'weekday';

  // Rotating cycles: once, from the words themselves or on the model's word.
  const cycleNotes = [];
  if (school) {
    const sentence = findCycle([text, ...fileTexts.map((f) => f.text)].join('\n'));
    if (sentence !== null || read.cycle) cycleNotes.push({ quote: sentence || '', reason: CYCLE_REASON });
  }

  if (!setup.groups.length && !setup.people.length && !setup.activities.length) {
    return emptyResult(template, uniqueLines([...notes, ...cycleNotes, ...read.unhandled]));
  }

  let assumptions = [...read.assumptions];
  assumptions.push(...checkQuotes(setup, { text, fileTexts, fromPictures }));
  const repeats = dropRepeatedRules(setup);
  if (repeats.size) {
    assumptions = assumptions.filter((a) => !a.ruleId || !repeats.has(a.ruleId));
    for (const id of repeats) unsure.delete(id);
  }
  const before = new Set(setup.rules.map((r) => r.id));
  assumptions.push(...addDefaultRules(setup, unsized));
  let defaultRuleIds = setup.rules.filter((r) => !before.has(r.id)).map((r) => r.id);

  const repaired = [];
  const valid = validateSetup(setup);
  if (!valid.ok) {
    // Paths only: the messages carry the person's names.
    logger.warn({ event: 'timetable_read_invalid', paths: valid.errors.slice(0, 10).map((e) => e.path) }, 'The timetable reader made a setup that does not validate');
    const fixed = repairSetup(setup);
    if (!fixed) return emptyResult(template, [...notes, { quote: '', reason: NOT_A_READING }]);
    ({ setup } = fixed);
    repaired.push(...fixed.unhandled);
    const rules = new Set(setup.rules.map((r) => r.id));
    const lessons = new Set(setup.activities.map((a) => a.id));
    assumptions = assumptions.filter((a) => !a.ruleId || rules.has(a.ruleId));
    defaultRuleIds = defaultRuleIds.filter((id) => rules.has(id));
    for (const id of [...unsure]) if (!rules.has(id)) unsure.delete(id);
    for (const id of [...unsized]) if (!lessons.has(id)) unsized.delete(id);
  }

  // Questions: the same name twice first, then strengths, then periods left over; three at most.
  // What there's no room to ask is listed with the assumptions instead.
  const asked = [...duplicateQuestions(setup), ...strengthQuestions(setup, unsure)];
  for (const q of asked.slice(MAX_QUESTIONS)) assumptions.push(q.notAsked);
  const questions = asked.slice(0, MAX_QUESTIONS).map((q) => q.question);
  // A class that may be the same as another isn't asked about its periods: merging would change them.
  const maybeSame = new Set(findDuplicateNames(setup).filter((d) => d.list === 'groups').flatMap((d) => d.ids));
  const left = leftoverQuestions(setup, {
    unsized,
    taken: takenIds(setup),
    defaultRuleIds,
    skipGroupIds: maybeSame,
    max: MAX_QUESTIONS - questions.length,
  });
  questions.push(...left.questions);
  for (const n of left.notAsked) assumptions.push({ text: notAskedText(n) });

  return {
    setup,
    questions,
    assumptions,
    unhandled: uniqueLines([...notes, ...cycleNotes, ...read.unhandled, ...repaired]),
    quickCheck: quickCheck(setup),
    summary: summarise(setup),
  };
}

async function readSchool(args = {}) {
  return plainReading(await readAll(args));
}

async function readAll({ text = '', files = [], template = 'school', setup: current = null, ctx = {} } = {}) {
  const tpl = TEMPLATES[template] ? template : 'school';
  const pasted = stripFences(typeof text === 'string' ? text : '');
  const uploads = await prepareUploads(files);
  const fileTexts = uploads.texts.map((t) => ({ file: t.file, label: t.label, page: t.page, text: stripFences(t.text) }));
  const fromPictures = uploads.parts.some((p) => p.type !== 'text');
  const notes = uploads.truncated ? [{ quote: '', reason: TRUNCATED }] : [];

  // Too little to read: no model call.
  if (nonSpace(pasted) < LIMITS.MIN_TEXT_CHARS && !fileTexts.length && !fromPictures) return emptyResult(tpl, notes);
  if (!hasKey()) throw new ReaderUnavailable();

  const messages = readMessages({
    template: tpl,
    text: pasted,
    fileTexts,
    parts: uploads.parts,
    known: knownNames(current, ctx.known),
    nonce: newNonce(),
  });
  if (ctx.beforeModel) await ctx.beforeModel();

  let answeredJson = false;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const answer = await askModel({ messages, maxTokens: READ_MAX_TOKENS, timeoutMs: LIMITS.READ_TIMEOUT_MS });
    if (answer.usage && ctx.onUsage) await ctx.onUsage(answer.usage, attempt);
    if (answer.reason === 'no_key') throw new ReaderUnavailable();
    if (!answer.ok) continue;
    answeredJson = true;
    // Asked again only when the model is at fault; what our code makes of a reading is final.
    if (isReading(answer.json)) return build(answer.json, { template: tpl, text: pasted, fileTexts, fromPictures, notes });
  }
  if (answeredJson) return emptyResult(tpl, [...notes, { quote: '', reason: NOT_A_READING }]);
  throw new ReaderUnavailable();
}

module.exports = { readSchool, summarise, EMPTY_SUMMARY, NOT_A_READING };
