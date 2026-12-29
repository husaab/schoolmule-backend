// Fences around the person's words in a prompt. The words sit between two
// unique lines carrying a random nonce, and anything in them that could pass
// for a fence (three or more < or >) is removed first, so pasted text can
// never close its own fence or open a new one. The instruction that fenced
// text is data goes outside the fences (readPrompt.js, revisePrompt.js).

const crypto = require('crypto');

/** A fresh nonce for one request: 12 hex characters. */
const newNonce = () => crypto.randomBytes(6).toString('hex');

/**
 * The text with every run of three or more angle brackets, of either kind,
 * removed. One pass is enough: a removed run is a longest run, so what was
 * on either side of it isn't a bracket, and joining the two never makes a new
 * run ("<<>>><END" loses "<<>>><" whole). Linear in the text's length.
 */
const stripFences = (text) => String(text == null ? '' : text).replace(/[<>]{3,}/g, '');

/** "<<<NAME_nonce>>>\ntext\n<<<END_NAME_nonce>>>". `text` must already be stripped. */
const fenced = (name, nonce, text) => `<<<${name}_${nonce}>>>\n${text}\n<<<END_${name}_${nonce}>>>`;

module.exports = { newNonce, stripFences, fenced };
