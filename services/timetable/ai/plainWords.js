// What the reader tells the person, with no em dashes: the product's copy
// has none, and the model (or a name it read) may bring one in. One place,
// for everything the read hands back in words.
//
//   withoutEmDashes(text)  " — " becomes ". " before a new sentence (a capital
//                          letter), ", " otherwise; "8—9" becomes "8-9"; one at
//                          either end goes
//   plainReading(result)   the ReadResult with its questions (text and option
//                          labels), assumptions, unhandled reasons and summary
//                          made plain. Quotes stay as the person wrote them,
//                          and the setup itself isn't touched.

const EM = '\u2014';

function withoutEmDashes(text) {
  if (typeof text !== 'string' || !text.includes(EM)) return text;
  return text
    .replace(/(\d)\s*\u2014\s*(\d)/g, '$1-$2')
    .replace(/^[\s\u2014]+|[\s\u2014]+$/g, '')
    .replace(/([.!?])\s*\u2014\s*/g, '$1 ')
    .replace(/[\s,;:]*\u2014\s*(?=\p{Lu})/gu, '. ')
    .replace(/[\s,;:]*\u2014\s*/g, ', ');
}

const list = (v) => (Array.isArray(v) ? v : []);
const plain = withoutEmDashes;

function plainReading(result) {
  if (!result || typeof result !== 'object') return result;
  return {
    ...result,
    questions: list(result.questions).map((q) => ({
      ...q,
      text: plain(q.text),
      ...(Array.isArray(q.options) ? { options: q.options.map((o) => ({ ...o, label: plain(o.label) })) } : {}),
    })),
    assumptions: list(result.assumptions).map((a) => ({ ...a, text: plain(a.text) })),
    unhandled: list(result.unhandled).map((u) => ({ ...u, reason: plain(u.reason) })),
    summary: plain(result.summary),
  };
}

module.exports = { withoutEmDashes, plainReading };
