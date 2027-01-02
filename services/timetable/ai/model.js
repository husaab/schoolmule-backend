// One call to the model for the timetable reader: one JSON object back, at a
// low temperature, with a time limit. Never throws; the caller decides what
// to retry.
//
//   askModel({ messages, maxTokens, timeoutMs }) ->
//     { ok: true, json, usage } | { ok: false, reason: 'no_key' | 'unavailable' | 'not_json', usage }
//
// `usage` is { inputTokens, outputTokens, cachedInputTokens }, or null when
// OpenAI sent none. `json` is whatever the answer parsed to; checking its
// shape is the caller's job.

const logger = require('../../../logger');
const { openaiChat } = require('../../openaiChat');

const TEMPERATURE = 0.1;

const usageOf = (data) => {
  const u = data && data.usage;
  if (!u) return null;
  return {
    inputTokens: Number(u.prompt_tokens) || 0,
    outputTokens: Number(u.completion_tokens) || 0,
    cachedInputTokens: Number(u.prompt_tokens_details && u.prompt_tokens_details.cached_tokens) || 0,
  };
};

/** The answer as JSON: the whole text, or the part from its first "{" to its last "}". */
function parseJson(text) {
  if (typeof text !== 'string') return { ok: false };
  try {
    return { ok: true, value: JSON.parse(text) };
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start < 0 || end <= start) return { ok: false };
    try {
      return { ok: true, value: JSON.parse(text.slice(start, end + 1)) };
    } catch {
      return { ok: false };
    }
  }
}

/** Whether the backend has an OpenAI key at all. */
const hasKey = () => Boolean(process.env.OPENAI_API_KEY);

async function askModel({ messages, maxTokens, timeoutMs }) {
  const apiKey = process.env.OPENAI_API_KEY;
  if (!apiKey) {
    logger.warn('OPENAI_API_KEY is not set on the backend: the timetable reader is unavailable');
    return { ok: false, reason: 'no_key', usage: null };
  }
  let data;
  try {
    const response = await openaiChat(apiKey, {
      messages,
      maxTokens,
      temperature: TEMPERATURE,
      responseFormat: { type: 'json_object' },
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!response.ok) {
      logger.warn({ status: response.status }, 'The timetable reader got an error from OpenAI');
      return { ok: false, reason: 'unavailable', usage: null };
    }
    data = await response.json();
  } catch (err) {
    logger.warn({ err: err && err.name, message: err && err.message }, 'The timetable reader could not reach OpenAI');
    return { ok: false, reason: 'unavailable', usage: null };
  }
  const usage = usageOf(data);
  const content = data && data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
  const parsed = parseJson(content);
  if (!parsed.ok) return { ok: false, reason: 'not_json', usage };
  return { ok: true, json: parsed.value, usage };
}

module.exports = { askModel, hasKey, parseJson, TEMPERATURE };
