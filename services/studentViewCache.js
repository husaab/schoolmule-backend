// services/studentViewCache.js
//
// A Student View's result, kept for a few minutes. Evaluating a view reads
// every class of every term it covers, and one visit asks for it several
// times over (the page, then each certificate download, preview and email),
// so those reuse one answer.
//
// The key holds the view's criteria and updated_at, so editing a view never
// answers from an older one. Grades change without the view changing, so an
// answer is only kept for TTL_MS: the page says when it was worked out and
// offers Refresh (`fresh`), which works it out again. One server process, one
// cache: a second process simply works its own out.

const { evaluateView } = require('./studentViewEvaluator');

const TTL_MS = 5 * 60 * 1000;
const MAX_ENTRIES = 300;

/** key → { at: epoch ms, students?: [], pending?: Promise } */
const entries = new Map();

const keyOf = (view) =>
  [view.view_id, view.school, new Date(view.updated_at || 0).getTime(), JSON.stringify(view.criteria ?? null)].join('|');

function prune(now) {
  for (const [key, entry] of entries) {
    if (!entry.pending && now - entry.at > TTL_MS) entries.delete(key);
  }
  // Oldest first (a Map keeps insertion order).
  while (entries.size > MAX_ENTRIES) entries.delete(entries.keys().next().value);
}

/**
 * The view's qualifying students, from the last few minutes when there is
 * such an answer, else worked out now.
 * @param {object} view a student_views row
 * @param {{ fresh?: boolean }} [options] `fresh`: work it out again
 * @returns {Promise<{ students: object[], evaluatedAt: string, cached: boolean }>}
 */
async function evaluateViewCached(view, { fresh = false } = {}) {
  const key = keyOf(view);
  const now = Date.now();
  const hit = entries.get(key);
  if (hit && !fresh) {
    // Two requests at once share one evaluation.
    if (hit.pending) return hit.pending;
    if (now - hit.at <= TTL_MS) return { students: hit.students, evaluatedAt: new Date(hit.at).toISOString(), cached: true };
  }

  const pending = evaluateView(view).then(
    (students) => {
      const at = Date.now();
      entries.delete(key);
      entries.set(key, { at, students });
      prune(at);
      return { students, evaluatedAt: new Date(at).toISOString(), cached: false };
    },
    (err) => {
      // A failure is never kept: the next request tries again.
      if (entries.get(key)?.pending === pending) entries.delete(key);
      throw err;
    },
  );
  entries.set(key, { at: now, pending });
  return pending;
}

/** Forget everything (tests), or one view's answers. */
function clear(viewId = null) {
  if (!viewId) return entries.clear();
  for (const key of [...entries.keys()]) if (key.startsWith(`${viewId}|`)) entries.delete(key);
}

module.exports = { evaluateViewCached, clear, TTL_MS };
