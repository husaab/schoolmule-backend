// services/assessmentMax.js
//
// An assessment's maximum can't drop below a mark already given. A score is
// checked against the maximum when it is typed, but changing the maximum
// afterwards used to be saved as it was: a project out of 20 became "out of
// 10" with its marks of 17 to 20 still there, each counting as 170% to 200%
// (2026-12-11). Classwork items and quizzes check their own edits
// (services/classroom/classworkItems.js, quizzes.js).

const SCORES_ABOVE_MAX = 'SCORES_ABOVE_MAX'

const SELECT_ABOVE = `
  SELECT a.name, n.max_score::float AS new_max, COUNT(*)::int AS above, MAX(s.score)::float AS highest
  FROM unnest($1::uuid[], $2::numeric[]) AS n(assessment_id, max_score)
  JOIN assessments a ON a.assessment_id = n.assessment_id
  JOIN student_assessments s ON s.assessment_id = a.assessment_id
  WHERE a.max_score IS DISTINCT FROM n.max_score AND s.score > n.max_score
  GROUP BY a.assessment_id, a.name, n.max_score
  ORDER BY a.name
  LIMIT 1`

/**
 * What stands in the way of these new maximums, or null.
 *
 * A maximum that isn't changing is let through, so an assessment that is
 * already wrong can still be renamed or moved.
 *
 * @param {{ query: Function }} q  the pool, or a transaction's client
 * @param {Array<{ assessmentId: string, maxScore?: number|string|null }>} changes
 * @returns {Promise<{ code: string, message: string } | null>}
 */
async function scoresAboveNewMax(q, changes) {
  const set = changes.filter((c) => Number(c.maxScore) > 0)
  if (set.length === 0) return null
  const { rows } = await q.query(SELECT_ABOVE, [set.map((c) => c.assessmentId), set.map((c) => Number(c.maxScore))])
  const hit = rows?.[0]
  if (!hit) return null
  const which = hit.above === 1
    ? `1 score on "${hit.name}" is above ${hit.new_max} (it is ${hit.highest})`
    : `${hit.above} scores on "${hit.name}" are above ${hit.new_max} (the highest is ${hit.highest})`
  return {
    code: SCORES_ABOVE_MAX,
    message: `${which}. Set the maximum score to ${hit.highest} or more, or change ${hit.above === 1 ? 'that score' : 'those scores'} first. To change how much it counts, change only its points.`,
  }
}

module.exports = { scoresAboveNewMax, SCORES_ABOVE_MAX }
