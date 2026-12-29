// services/assessmentMax.js
//
// Changing an assessment's maximum after marks are in changes every one of
// those grades, and lowering it below a mark makes that mark count for more
// than 100%: a project out of 20 became "out of 10" with its marks of 17 to 20
// still there (2026-12-11). So the teacher is asked first.
//
// A save says how it stands in `maxChange`:
//   'ask'        refused with CONFIRM_MAX_CHANGE and what would change, when any
//                maximum in it changes on an assessment that has marks;
//   'confirmed'  the teacher read that and chose to go ahead;
//   nothing      a client from before the question existed: refused with
//                SCORES_ABOVE_MAX only when a mark would end up above.
//
// Classwork items and quizzes check their own edits
// (services/classroom/classworkItems.js, quizzes.js).

const audit = require('./audit/auditLog')

const SCORES_ABOVE_MAX = 'SCORES_ABOVE_MAX'
const CONFIRM_MAX_CHANGE = 'CONFIRM_MAX_CHANGE'

// The grade engine reads a missing maximum as 100, so that is what it was.
const SELECT_CHANGES = `
  SELECT a.assessment_id, a.name, a.parent_assessment_id IS NOT NULL AS in_category,
         COALESCE(NULLIF(a.max_score, 0), 100)::float AS old_max, n.max_score::float AS new_max,
         COUNT(*)::int AS marks, COUNT(*) FILTER (WHERE s.score > n.max_score)::int AS above,
         MAX(s.score)::float AS highest
  FROM unnest($1::uuid[], $2::numeric[]) AS n(assessment_id, max_score)
  JOIN assessments a ON a.assessment_id = n.assessment_id
  JOIN student_assessments s ON s.assessment_id = a.assessment_id AND s.score IS NOT NULL
  WHERE COALESCE(NULLIF(a.max_score, 0), 100) <> n.max_score
  GROUP BY a.assessment_id, n.max_score
  ORDER BY a.sort_order NULLS FIRST, a.name`

const refusal = (c) => {
  const one = c.above === 1
  const which = one
    ? `1 score on "${c.name}" is above ${c.newMax} (it is ${c.highest})`
    : `${c.above} scores on "${c.name}" are above ${c.newMax} (the highest is ${c.highest})`
  return `${which}. Set the maximum score to ${c.highest} or more, or change ${one ? 'that score' : 'those scores'} first. To change how much it counts, change only its points.`
}

/**
 * The maximums this save changes on assessments that already have marks, and
 * what stands in its way (null when it may go ahead). A maximum that isn't
 * changing is left out, so one that is already wrong can still be renamed.
 *
 * @param {{ query: Function }} q  the pool, or a transaction's client
 * @param {Array<{ assessmentId: string, maxScore?: number|string|null }>} updates
 * @param {'ask'|'confirmed'|undefined} maxChange
 */
async function checkMaxChange(q, updates, maxChange) {
  const set = updates.filter((u) => Number(u.maxScore) > 0)
  if (set.length === 0) return { changes: [], blocked: null }
  const { rows } = await q.query(SELECT_CHANGES, [set.map((u) => u.assessmentId), set.map((u) => Number(u.maxScore))])
  const changes = (rows ?? []).map((r) => ({
    assessmentId: r.assessment_id,
    name: r.name,
    inCategory: r.in_category,
    oldMax: r.old_max,
    newMax: r.new_max,
    marks: r.marks,
    above: r.above,
    highest: r.highest,
  }))
  const over = changes.find((c) => c.above > 0)
  let blocked = null
  if (maxChange === 'ask' && changes.length > 0) {
    blocked = { code: CONFIRM_MAX_CHANGE, message: over ? refusal(over) : `"${changes[0].name}" already has marks out of ${changes[0].oldMax}.`, data: { changes } }
  } else if (maxChange !== 'confirmed' && over) {
    blocked = { code: SCORES_ABOVE_MAX, message: refusal(over), data: { changes } }
  }
  return { changes, blocked }
}

/** Keeps what each maximum was before: nothing else remembers it. Never throws. */
async function recordMaxChanges(req, changes) {
  for (const c of changes) {
    await audit.record({
      ...audit.actorOf(req),
      action: 'assessment.max_score',
      entityType: 'assessment',
      entityId: c.assessmentId,
      summary: `Maximum score of "${c.name}" changed from ${c.oldMax} to ${c.newMax} with ${c.marks} ${c.marks === 1 ? 'mark' : 'marks'} in${c.above > 0 ? `, ${c.above} above it` : ''}`,
      changes: [{ key: 'max_score', label: 'Maximum score', before: c.oldMax, after: c.newMax }],
    })
  }
}

module.exports = { checkMaxChange, recordMaxChanges, SCORES_ABOVE_MAX, CONFIRM_MAX_CHANGE }
