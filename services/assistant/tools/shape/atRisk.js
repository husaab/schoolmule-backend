// services/assistant/tools/shape/atRisk.js
//
// Who may need attention, scored exactly as the web scores it everywhere a
// person sees it (the dashboard's "Students to check in on", Analytics'
// at-risk watchlist, a student's profile): schoolmule/src/lib/analyticsUtils.ts
// computeAtRiskScore. Keep the two in step, or Muley and the dashboard will
// name different students.
//
// Four bands of 0–25 each: the overall grade, attendance, missing work and
// the change since a compared term (Muley compares none, as the dashboard
// doesn't, so it adds 0). Moderate from 30, high from 60.

/** -> { score, tier: 'high' | 'moderate' | 'low', flags } */
function atRisk({ gradePercent, attendancePercent, missingWorkCount, trajectoryDelta = 0 }) {
  const flags = [];
  let score = 0;

  const g = gradePercent;
  if (g !== null && g !== undefined) {
    if (g < 50) { score += 25; flags.push('grade'); }
    else if (g < 60) { score += 20; flags.push('grade'); }
    else if (g < 70) { score += 14; flags.push('grade'); }
    else if (g < 75) score += 7;
  }

  const a = attendancePercent;
  if (a !== null && a !== undefined) {
    if (a < 70) { score += 25; flags.push('attendance'); }
    else if (a < 75) { score += 20; flags.push('attendance'); }
    else if (a < 80) { score += 14; flags.push('attendance'); }
    else if (a < 85) score += 7;
  }

  const m = missingWorkCount || 0;
  if (m >= 5) { score += 25; flags.push('missing'); }
  else if (m >= 3) { score += 18; flags.push('missing'); }
  else if (m >= 2) { score += 10; flags.push('missing'); }
  else if (m >= 1) score += 5;

  const t = trajectoryDelta;
  if (t <= -15) { score += 25; flags.push('declining'); }
  else if (t <= -8) { score += 15; flags.push('declining'); }
  else if (t <= -3) score += 7;

  return { score, tier: score >= 60 ? 'high' : score >= 30 ? 'moderate' : 'low', flags };
}

module.exports = { atRisk };
