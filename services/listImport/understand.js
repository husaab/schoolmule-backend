// services/listImport/understand.js
//
// Works out every sheet of a drop, asking the model about each one at the same
// time. Each question is counted against the person and the school like any
// other AI feature (services/aiUsage.js), so the daily, monthly and trial caps
// hold. Over a cap the sheet is mapped by its headings instead, and says why.

const logger = require('../../logger');
const aiUsage = require('../aiUsage');
const { AI_FEATURE } = require('./rules');
const { mapSheet } = require('./mapper');
const { askModel } = require('./model');

/** May the model be asked? Counts the question when it may. -> undefined, or why not */
async function refusalFor(who) {
  if (!process.env.OPENAI_API_KEY) return 'NO_KEY';
  const verdict = await aiUsage.start({ ...who, feature: AI_FEATURE });
  return verdict.ok ? undefined : verdict.code;
}

async function understandOne(sheet, refused, who) {
  const got = await mapSheet(sheet, { ask: askModel, refused });
  const { inputTokens, cachedInputTokens, outputTokens } = got.ai;
  if (inputTokens || outputTokens) await aiUsage.record({ ...who, feature: AI_FEATURE, inputTokens, cachedInputTokens, outputTokens });
  if (!got.ai.used && !refused) {
    // Why, never what: the question and the answer stay out of the logs.
    logger.warn({ school: who.school, reason: got.ai.reason, detail: got.ai.detail, ms: got.ai.ms }, 'List import: the model gave no usable answer; mapped by the headings');
  }
  return { ...sheet, ...got };
}

/**
 * @param {Array<{ fileName: string, sheetName: string|null, rows: string[][] }>} sheets
 * @param {{ school: string, userId: string }} who
 */
async function understand(sheets, who) {
  const refusals = [];
  for (let i = 0; i < sheets.length; i += 1) refusals.push(await refusalFor(who)); // one at a time, so the caps count each
  return Promise.all(sheets.map((sheet, i) => understandOne(sheet, refusals[i], who)));
}

module.exports = { understand };
