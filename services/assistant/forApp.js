// services/assistant/forApp.js
//
// A stored conversation as the app may have it. The stores allow no word in the
// app about prices, plans or paying for SchoolMule on the website, so
// find_feature leaves Plan and billing out there (tools/staff/guide.js). A
// conversation held on the web may have said it already: read in the app, or
// gone on with there, those answers are replaced. What is stored doesn't change.

const { ENTRIES } = require('./guide/catalog');

const NEUTRAL = 'This part of SchoolMule is managed on the website.';
const { title: TITLE, path: PATH } = ENTRIES.find((entry) => entry.id === 'plan-and-billing');

/** Does it name the page, or link to it or to the prices? */
const isAbout = (value) => {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  return text.includes(TITLE) || text.includes(PATH) || /\/pricing\b/.test(text);
};
const says = (message) => message.role !== 'user' && (isAbout(message.content) || isAbout(message.display));

/**
 * @param {object[]} transcript store.transcript's messages
 * @returns {object[]} as many, in the same order: a model must still find an answer for each tool it called
 */
function forApp(transcript) {
  const turns = new Set(transcript.filter(says).map((m) => m.turnId));
  if (!turns.size) return transcript;
  // One line for the whole answer, where its last words were.
  const last = new Map();
  for (const m of transcript) if (m.role === 'assistant' && m.content && turns.has(m.turnId)) last.set(m.turnId, m.id);
  return transcript.map((m) => {
    if (!turns.has(m.turnId)) return m;
    if (m.role === 'assistant') return { ...m, content: last.get(m.turnId) === m.id ? NEUTRAL : '' };
    if (m.role === 'tool' && says(m)) return { ...m, content: JSON.stringify({ results: [], note: NEUTRAL }), display: null };
    return m;
  });
}

module.exports = { forApp, NEUTRAL };
