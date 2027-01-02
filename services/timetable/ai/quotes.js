// Every rule the reader keeps says where it came from. A quote counts only
// when it is in what the person gave us, word for word: spacing and line
// breaks may differ, and curly quotes match straight ones, but case must
// match. A rule whose quote isn't found is kept, marked as read rather than
// quoted, and listed with the assumptions. Pure.
//
//   findQuote(quote, { text, fileTexts }) -> { quote } | { quote, file, page } | null
//   checkQuotes(setup, { text, fileTexts, fromPictures }) -> assumptions [{ ruleId, text }]  (changes setup.rules' sources)

const ASSUMED_FROM_TEXT = 'We read this from your description.';
const ASSUMED_FROM_FILE = 'We read this from your file.';
// Shorter than this, a "quote" proves nothing (a word like "Math" is in every paste).
const MIN_QUOTE_CHARS = 8;

/** Text as compared: NFC, straight quotes and hyphens, single spaces. Case is kept. */
const normalise = (s) =>
  String(s == null ? '' : s)
    .normalize('NFC')
    .replace(/[\u2018\u2019\u201A\u201B\u2032\u0060\u00B4]/g, "'")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2010-\u2015\u2212]/g, '-')
    .replace(/\s+/g, ' ')
    .trim();

function findQuote(quote, { text = '', fileTexts = [] } = {}) {
  const q = normalise(quote);
  if (q.replace(/\s/g, '').length < MIN_QUOTE_CHARS) return null;
  if (normalise(text).includes(q)) return { quote: String(quote).replace(/\s+/g, ' ').trim() };
  for (const t of fileTexts) {
    if (normalise(t.text).includes(q)) return { quote: String(quote).replace(/\s+/g, ' ').trim(), file: t.file, page: t.page };
  }
  return null;
}

/**
 * Check the quote of every rule that has one, against the text the model saw.
 * Rules already marked as assumed are left alone. Returns the new assumptions.
 */
function checkQuotes(setup, { text = '', fileTexts = [], fromPictures = false } = {}) {
  const assumptions = [];
  for (const rule of setup.rules) {
    if (!rule.source || rule.source.assumed !== undefined) continue;
    const found = findQuote(rule.source.quote, { text, fileTexts });
    if (found) {
      rule.source = found;
      continue;
    }
    // Words from a scan or a photo can't be checked here: say it was read from the file.
    const why = fromPictures ? ASSUMED_FROM_FILE : ASSUMED_FROM_TEXT;
    rule.source = { assumed: why };
    assumptions.push({ ruleId: rule.id, text: why });
  }
  return assumptions;
}

module.exports = { findQuote, checkQuotes, normalise, ASSUMED_FROM_TEXT, ASSUMED_FROM_FILE };
