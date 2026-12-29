// The reader's request bodies, checked the same way for the public routes and
// their in-app twins. Each returns the clean input or throws a ReaderError
// with the status and plain message to answer with. A multipart form sends
// `setup` as a JSON string; a JSON body sends it as an object.
//
//   readInput(req)   -> { text, template, setup, files }
//   reviseInput(req) -> { setup, instruction }
//   checkInput(req)  -> { setup }

const LIMITS = require('../../../config/timetableLimits');
const { TEMPLATES, TEMPLATE_ORDER, listText } = require('../templates');
const { validateSetup } = require('../setupSchema');
const { ReaderError } = require('./errors');

const isObj = (v) => v !== null && typeof v === 'object' && !Array.isArray(v);

class InvalidSetup extends ReaderError {
  constructor(errors) {
    const messages = errors.map((e) => e.message);
    super(messages[0] || "That setup can't be read.", 400);
    this.errors = messages;
  }
}

const UNREADABLE_SETUP = "That setup can't be read.";

function parseSetup(raw) {
  if (raw === undefined || raw === null || raw === '') return null;
  let value = raw;
  if (typeof raw === 'string') {
    try {
      value = JSON.parse(raw);
    } catch {
      throw new ReaderError(UNREADABLE_SETUP, 400);
    }
  }
  if (!isObj(value)) throw new ReaderError(UNREADABLE_SETUP, 400);
  return value;
}

const TOO_BIG = 'This setup is too big to work with here.';
const TOO_DEEP = 'This setup is too complicated to read.';

/** The length of the setup as JSON. Nesting too deep to write out (JSON.parse reads it, stringify can't) is a 400. */
function jsonLength(setup) {
  try {
    return JSON.stringify(setup).length;
  } catch (err) {
    if (err instanceof RangeError) throw new ReaderError(TOO_DEEP, 400);
    throw err;
  }
}

/** A setup object of at most MAX_REVISE_SETUP_CHARS of JSON, or null when none was sent. */
function cappedSetup(raw) {
  const setup = parseSetup(raw);
  if (setup && jsonLength(setup) > LIMITS.MAX_REVISE_SETUP_CHARS) throw new ReaderError(TOO_BIG, 413);
  return setup;
}

/** A setup that must be there and be valid, at most MAX_REVISE_SETUP_CHARS of JSON. */
function validSetup(raw) {
  const setup = cappedSetup(raw);
  if (!setup) throw new ReaderError(UNREADABLE_SETUP, 400);
  const valid = validateSetup(setup);
  if (!valid.ok) throw new InvalidSetup(valid.errors);
  return setup;
}

function readInput(req) {
  const body = isObj(req.body) ? req.body : {};
  const text = body.text === undefined || body.text === null ? '' : body.text;
  if (typeof text !== 'string') throw new ReaderError('Paste your description as text.', 400);
  if (text.length > LIMITS.MAX_TEXT_CHARS) {
    throw new ReaderError(`Paste up to ${LIMITS.MAX_TEXT_CHARS.toLocaleString('en-US')} characters.`, 413);
  }
  const template = body.template === undefined || body.template === '' ? 'school' : body.template;
  if (typeof template !== 'string' || !Object.prototype.hasOwnProperty.call(TEMPLATES, template)) {
    throw new ReaderError(`Pick a kind of schedule: ${listText(TEMPLATE_ORDER.map((id) => TEMPLATES[id].title.toLowerCase()))}.`, 400);
  }
  // The current setup is only a spelling guide for its names, so a half-edited
  // draft is fine: it only has to be an object, within the size cap.
  const setup = cappedSetup(body.setup);
  const files = Array.isArray(req.files) ? req.files : [];
  return { text, template, setup, files };
}

function reviseInput(req) {
  const body = isObj(req.body) ? req.body : {};
  const instruction = typeof body.instruction === 'string' ? body.instruction.trim() : '';
  if (!instruction) throw new ReaderError('Type the change you want.', 400);
  if (instruction.length > LIMITS.MAX_INSTRUCTION_CHARS) {
    throw new ReaderError(`Keep the change to ${LIMITS.MAX_INSTRUCTION_CHARS.toLocaleString('en-US')} characters.`, 413);
  }
  return { setup: validSetup(body.setup), instruction };
}

function checkInput(req) {
  const body = isObj(req.body) ? req.body : {};
  return { setup: validSetup(body.setup) };
}

module.exports = { readInput, reviseInput, checkInput, InvalidSetup };
