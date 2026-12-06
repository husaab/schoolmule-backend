// services/assistant/tools/staff/term.js
//
// The term "this term" means for Muley's staff tools: the school's active
// term, else the one today falls in. Read through the person's own token.

const { ToolError } = require('../../errors');

/** { id, name } of the current term; NO_TERM when the school has none set up. */
async function currentTerm(ctx) {
  for (const routeId of ['activeTerm', 'currentTerm']) {
    try {
      const { data } = await ctx.read(routeId);
      if (data && data.termId) return { id: data.termId, name: data.name || 'This term' };
    } catch (err) {
      if (!(err instanceof ToolError) || err.code !== 'NOT_FOUND') throw err;
    }
  }
  throw new ToolError('NO_TERM', 'The school has no current term set up, so there are no term results to read yet.');
}

/** The current term, or null when the school has none (for tools that work without one). */
const currentTermOrNull = (ctx) => currentTerm(ctx).catch((err) => {
  if (err instanceof ToolError && err.code === 'NO_TERM') return null;
  throw err;
});

module.exports = { currentTerm, currentTermOrNull };
