// services/listImport/decode.js
//
// The bytes of a .csv as text. Excel still writes one in the encoding of the
// computer it runs on, and nothing in the file says which: "محمد" from an
// Arabic Windows is "ãÍãÏ" to a Western one. So where it isn't UTF-8, it is
// read as Arabic, Western and Cyrillic, and the one whose words look like words
// is taken. Where none clearly does, it is read as Western, and that is said.

// The letters that aren't plain a to z, in a word as each alphabet writes them.
const ARABIC = /^[\p{Script=Arabic}\p{M}]+$/u;
const CYRILLIC = /^(?:\p{Lu}?\p{Ll}+|\p{Lu}+)$/u; // "ЗбУбЗг" is Arabic, misread
const CYRILLIC_ONLY = /^\p{Script=Cyrillic}+$/u;
const ODD_WESTERN = /[ÐÞðþ]|\p{Ll}[À-ÖØ-ÞŽŠŒŸ]/u; // Turkish or Polish more often than Icelandic, and a capital inside a word
const isPlain = (ch) => ch < '\x80';
/** "Hélène", "Çelik": at least half of it is plain a to z. "ãÍãÏ" is Arabic, misread. */
const looksWestern = (word) => /^\p{Script=Latin}+$/u.test(word) && !ODD_WESTERN.test(word) && [...word].filter(isPlain).length * 2 >= [...word].length;
const looksRight = {
  'windows-1256': (word) => ARABIC.test(word),
  'windows-1252': looksWestern,
  'windows-1251': (word) => CYRILLIC_ONLY.test(word) && CYRILLIC.test(word),
};

const SURE = 0.9; // of the letters that tell
const CLEARLY = 0.3; // more than the next best
const LOOK_AT = 200_000; // characters from the start: enough to tell, in little time

/** How much of what isn't plain a to z reads as words of this encoding: 0 to 1, or null when no word has any. */
function scoreOf(encoding, text) {
  let [good, bad] = [0, 0];
  // Letters, and the signs a misreading leaves among them ("Paw³owski", "HÃ©lÃ¨ne"). Quotes and dashes are the same in all three.
  for (const [word] of text.matchAll(/[\p{L}\p{M}\p{No}©¬¿¡¢£¤¥¦§¨ª¯°±´¶º¸×÷\u0080-\u009f\ufffd]+/gu)) {
    const telling = [...word].filter((ch) => !isPlain(ch)).length;
    if (!telling || !/\p{L}/u.test(word)) continue; // "½" by itself
    if (looksRight[encoding](word)) good += telling;
    else if (encoding !== 'windows-1256' || !looksWestern(word)) bad += telling; // an Arabic Windows writes "café" too, and it says nothing
  }
  return good + bad ? good / (good + bad) : null;
}

/**
 * @param {Buffer} buffer
 * @returns {{ text: string, unsure: boolean }|null}  null when it isn't text; `unsure`: its letters may be wrong
 */
function decodeText(buffer) {
  const as = (encoding, options) => new TextDecoder(encoding, options).decode(buffer);
  if (buffer[0] === 0xff && buffer[1] === 0xfe) return { text: as('utf-16le'), unsure: false };
  if (buffer[0] === 0xfe && buffer[1] === 0xff) return { text: as('utf-16be'), unsure: false };
  if (buffer.includes(0) || /^(?:PK\u0003\u0004|%PDF-|\{\\rtf|\xd0\xcf\x11\xe0)/.test(buffer.toString('latin1', 0, 8))) return null;
  try {
    return { text: as('utf-8', { fatal: true }), unsure: false };
  } catch { /* one of the others */ }
  const western = as('windows-1252');
  const read = Object.keys(looksRight).map((encoding) => {
    const text = encoding === 'windows-1252' ? western : as(encoding);
    return { text, score: scoreOf(encoding, text.slice(0, LOOK_AT)) };
  });
  if (read.find(({ text }) => text === western).score === null) return { text: western, unsure: false }; // curly quotes, a dash
  const [best, next] = read.sort((a, b) => b.score - a.score);
  return best.score >= SURE && best.score - next.score >= CLEARLY ? { text: best.text, unsure: false } : { text: western, unsure: true };
}

module.exports = { decodeText };
