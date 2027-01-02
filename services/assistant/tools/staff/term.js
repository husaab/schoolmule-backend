// services/assistant/tools/staff/term.js
//
// The term "this term" means for Muley's staff tools: the school's active
// term, else the one today falls in. Read through the person's own token.

const { ToolError } = require('../../errors');
const { isSecondary } = require('../../../../utils/gradeRank');

/**
 * { id, name } of the current term; NO_TERM when the school has none set up.
 * `highSchool`: the same for Grades 9 to 12, when those have terms of their own.
 */
async function currentTerm(ctx) {
  for (const routeId of ['activeTerm', 'currentTerm']) {
    try {
      const { data } = await ctx.read(routeId);
      if (data && data.termId) {
        const own = data.highSchoolTerm;
        return { id: data.termId, name: data.name || 'This term', ...(own && { highSchool: { id: own.termId, name: own.name } }) };
      }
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

/** Every term that is on now: one, or two where the high school has its own. */
const termsNow = (term) => [term, term?.highSchool].filter(Boolean);
/** The term that is on for a grade ("10"). */
const termForGrade = (term, grade) => (term?.highSchool && isSecondary(grade) ? term.highSchool : term);
const termNames = (terms) => terms.map((t) => t.name).join(' and ');

module.exports = { currentTerm, currentTermOrNull, termsNow, termForGrade, termNames };
