// services/listImport/model.js
//
// One question to the AI model: OpenAI's Responses API with a strict JSON
// schema. Separate from services/openaiChat.js, which speaks Chat Completions
// and sets the reasoning effort to "none"; this model refuses that.
//
// store: false keeps OpenAI from saving the exchange as application state.
// The rules go in as a developer message, not `instructions`: from GPT-6.2 on
// only the former is billed at the cached rate when it repeats.
//
// Never throws and never logs: the question and the answer hold families'
// details, so only the reason of a failure goes back, for the sheet.

const { AI_TIMEOUT_MS, aiModel } = require('./rules');

const ENDPOINT = 'https://api.openai.com/v1/responses';
const MAX_OUTPUT_TOKENS = 12_000; // a wide sheet's mapping and the reasoning before it

const requestBody = ({ system, user, schema }) => ({
  model: aiModel(),
  store: false,
  reasoning: { effort: 'low' },
  max_output_tokens: MAX_OUTPUT_TOKENS,
  input: [{ role: 'developer', content: system }, { role: 'user', content: user }],
  text: { format: { type: 'json_schema', name: 'sheet_mapping', strict: true, schema } },
});

const PASSES = new Set([502, 503, 504]); // a gateway's error, gone in a moment

/** The answer's text, or why there is none. */
function readResponse(data) {
  if (data?.status === 'incomplete') return { reason: 'INCOMPLETE' };
  const parts = (data?.output || []).filter((item) => item.type === 'message').flatMap((item) => item.content || []);
  if (parts.some((part) => part.type === 'refusal')) return { reason: 'REFUSED' };
  try {
    return { answer: JSON.parse(parts.filter((part) => part.type === 'output_text').map((part) => part.text).join('')) };
  } catch {
    return { reason: 'BAD_ANSWER' };
  }
}

/**
 * @param {{ system: string, user: string, schema: object }} question
 * @returns {Promise<{ ok: true, answer: object, model: string, inputTokens: number, cachedInputTokens: number, outputTokens: number, ms: number }
 *   | { ok: false, reason: string, detail?: string, ms: number }>}  a failed one has its tokens too, when it used any
 */
async function askModel(question) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) return { ok: false, reason: 'NO_KEY', ms: 0 };

  const started = Date.now();
  const failed = (reason, more = {}) => ({ ok: false, reason, ...more, ms: Date.now() - started });
  const stop = new AbortController();
  const timer = setTimeout(() => stop.abort(), AI_TIMEOUT_MS);
  const ask = async () => {
    const response = await fetch(ENDPOINT, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${apiKey}` },
      body: JSON.stringify(requestBody(question)),
      signal: stop.signal,
    });
    return { response, data: await response.json().catch((err) => { if (stop.signal.aborted) throw err; return null; }) };
  };

  try {
    let got = await ask().catch((err) => { if (stop.signal.aborted) throw err; return null; });
    if (!got || PASSES.has(got.response.status)) got = await ask(); // once more, whichever it was
    const { response, data } = got;
    // OpenAI's own message can repeat what was sent, so only its code is kept.
    if (!response.ok) return failed(`HTTP_${response.status}`, typeof data?.error?.code === 'string' ? { detail: data.error.code.slice(0, 60) } : {});
    const used = {
      model: data?.model || aiModel(),
      inputTokens: data?.usage?.input_tokens || 0,
      cachedInputTokens: data?.usage?.input_tokens_details?.cached_tokens || 0,
      outputTokens: data?.usage?.output_tokens || 0,
    };
    const { answer, reason } = readResponse(data);
    return reason ? failed(reason, used) : { ok: true, answer, ...used, ms: Date.now() - started };
  } catch {
    return failed(stop.signal.aborted ? 'TIMEOUT' : 'NETWORK');
  } finally {
    clearTimeout(timer);
  }
}

module.exports = { askModel, requestBody };
