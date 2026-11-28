// Progress report feedback with every field filled in (grades 1-8).
//
// When the school requires it (report_comment_limits.require_complete, on
// unless turned off), a student's progress report feedback saves only once
// Core Standards, Work Habits, Behavior and the comment are all filled in. A
// goals-and-comment class (classes.progress_comments_only) asks for its one
// rating, stored as work habits, and the comment. Clearing every field is
// allowed: it removes the student's feedback rather than saving a partial one.
//
// The web's twin is src/lib/commentRules.ts (missingProgressFields,
// progressIncomplete); both read a rating as filled when it is non-blank text
// and a comment when it has a word.

const { countWords } = require('../../utils/wordCount');

const FIELDS = ['coreStandards', 'workHabit', 'behavior', 'comment'];
const COMMENTS_ONLY_FIELDS = ['workHabit', 'comment'];

/** The fields a class's progress report feedback asks for. */
const requiredFields = (commentsOnly) => (commentsOnly ? COMMENTS_ONLY_FIELDS : FIELDS);

const filled = (field, value) =>
  field === 'comment' ? countWords(value) > 0 : typeof value === 'string' && value.trim() !== '';

/** The required fields this entry leaves blank. */
const missingFields = (entry, commentsOnly) => requiredFields(commentsOnly).filter((f) => !filled(f, entry && entry[f]));

/** Some of the required fields are filled in and some are not. */
const incomplete = (entry, commentsOnly) => {
  const missing = missingFields(entry, commentsOnly).length;
  return missing > 0 && missing < requiredFields(commentsOnly).length;
};

const MESSAGE = {
  full: 'Fill in Core Standards, Work Habits, Behavior and the comment before saving.',
  commentsOnly: 'Pick a rating and write the comment before saving.',
};

/** What a refused save says. */
const incompleteMessage = (commentsOnly) => (commentsOnly ? MESSAGE.commentsOnly : MESSAGE.full);

module.exports = { FIELDS, requiredFields, missingFields, incomplete, incompleteMessage };
