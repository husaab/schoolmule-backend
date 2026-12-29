// Fences around the person's words in a prompt. The words sit between two
// unique lines carrying a random nonce, and anything in them that could pass
// for a fence (three or more < or >) is removed first, so pasted text can
// never close its own fence or open a new one. The instruction that fenced
// text is data goes outside the fences (readPrompt.js, revisePrompt.js).

const crypto = require('crypto');

/** A fresh nonce for one request: 12 hex characters. */
const newNonce = () => crypto.randomBytes(6).toString('hex');

/**
 * The text with every run of three or more angle brackets removed, again and
 * again until none is left: "<<>>><END" loses its ">>>" and would otherwise
 * leave a new "<<<END".
 */
function stripFences(text) {
  let out = String(text == null ? '' : text);
  for (;;) {
    const next = out.replace(/<{3,}|>{3,}/g, '');
    if (next === out) return out;
    out = next;
  }
}

/** "<<<NAME_nonce>>>\ntext\n<<<END_NAME_nonce>>>". `text` must already be stripped. */
const fenced = (name, nonce, text) => `<<<${name}_${nonce}>>>\n${text}\n<<<END_${name}_${nonce}>>>`;

module.exports = { newNonce, stripFences, fenced };
