// The free timetable generator's public routes (no sign-in): read a
// description, change a setup in words, check a setup, and the templates.
// Answers are the value itself; refusals are { ok: false, message } (plus
// `errors` for a setup that isn't valid). Rate limits: routes/timetablePublic.routes.js.
//
// The model calls here aren't counted per person (there is no person): each
// is logged as one `timetable_ai` line with its tokens, never the text.

const logger = require('../logger');
const { readSchool } = require('../services/timetable/ai/read');
const { revise } = require('../services/timetable/ai/revise');
const { readInput, reviseInput, checkInput } = require('../services/timetable/ai/requests');
const { ReaderError } = require('../services/timetable/ai/errors');
const { questionCopy } = require('../services/timetable/ai/questions');
const { quickCheck } = require('../services/timetable/quickCheck');
const { TEMPLATES, TEMPLATE_ORDER } = require('../services/timetable/templates');

const fail = (res, status, message, extra = {}) => res.status(status).json({ ok: false, message, ...extra });

const SOMETHING_WRONG = 'Something went wrong. Try again in a minute, or start from a blank form.';

function handleError(res, err, route) {
  if (err instanceof ReaderError) return fail(res, err.status, err.message, err.errors ? { errors: err.errors } : {});
  logger.error({ err, route }, 'The timetable reader failed');
  return fail(res, 500, SOMETHING_WRONG);
}

/** One log line per model call: which route and its tokens. */
const logUsage = (route) => (usage) => {
  logger.info({ event: 'timetable_ai', route, ...usage }, 'Timetable reader model call');
};

// POST /api/timetable/read  multipart or JSON { text, template, setup? } + files
const read = async (req, res) => {
  try {
    const input = readInput(req);
    const result = await readSchool({ ...input, ctx: { onUsage: logUsage('read') } });
    return res.status(200).json(result);
  } catch (err) {
    return handleError(res, err, 'read');
  }
};

// POST /api/timetable/revise  { setup, instruction } -> { patch, summary, setup }
const reviseSetup = async (req, res) => {
  try {
    const input = reviseInput(req);
    const result = await revise({ ...input, ctx: { onUsage: logUsage('revise') } });
    return res.status(200).json(result);
  } catch (err) {
    return handleError(res, err, 'revise');
  }
};

// POST /api/timetable/check  { setup } -> { fits, items }
const check = async (req, res) => {
  try {
    const { setup } = checkInput(req);
    return res.status(200).json(quickCheck(setup));
  } catch (err) {
    return handleError(res, err, 'check');
  }
};

// The templates never change while the server runs: built once.
const TEMPLATE_LIST = Object.freeze({
  templates: TEMPLATE_ORDER.map((id) => {
    const t = TEMPLATES[id];
    return {
      id: t.id,
      title: t.title,
      labels: t.labels,
      description: t.description,
      one: t.one,
      many: t.many,
      lesson: t.lesson,
      slot: t.slot,
      dayMode: t.dayMode,
      example: t.examples[0].text,
      examples: t.examples,
      defaults: t.defaults,
      questions: questionCopy(id),
    };
  }),
});

// GET /api/timetable/templates
const templates = (req, res) => res.status(200).json(TEMPLATE_LIST);

module.exports = { read, reviseSetup, check, templates };
