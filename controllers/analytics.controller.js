// controllers/analytics.controller.js
//
// Teacher analytics endpoints. School ALWAYS comes from req.user.school
// (the JWT) — never from a query param — so analytics can never leak
// across schools. `?engine=` is accepted for older clients and ignored.
// (default null_skip; see services/analyticsEngine.js for the difference).

const db = require('../config/database');
const q = require('../queries/analytics.queries');
const logger = require('../logger');
const { can } = require('../services/access/access');
const engine = require('../services/analyticsEngine');
const { buildStudentTermDetail } = require('../services/studentTermDetail');
const { cellState } = require('../services/gradeEngine');
const classStats = require('../services/classStats');
const stats = require('../utils/statsUtils');
const { isEffectivelyModified } = require('../utils/modifiedMark');

const { COUNTED, EVERYONE } = classStats.POOL;

// ────────────────────────────────────────────────────────────────────
// Helpers
// ────────────────────────────────────────────────────────────────────

/** Natural ordering for grade levels ('1'..'8'; JK/SK never appear here). */
function gradeSortKey(g) {
  const n = parseInt(g, 10);
  return Number.isNaN(n) ? 999 : n;
}

/**
 * Per-student overall averages grouped by grade level.
 * Returns Map<gradeLevel, Array<{ studentId, studentName, overallAvg }>>
 * (students with no graded work anywhere are listed with overallAvg=null
 * but excluded from the numeric aggregates).
 */
function groupStudentsByGrade(matrix) {
  const byGrade = new Map();
  for (const cross of matrix.students.values()) {
    const overallAvg = engine.overallAvgForStudent(cross);
    if (!byGrade.has(cross.gradeLevel)) byGrade.set(cross.gradeLevel, []);
    byGrade.get(cross.gradeLevel).push({
      studentId: cross.studentId,
      studentName: cross.studentName,
      overallAvg: stats.round1(overallAvg),
      missingCount: cross.classes.reduce((s, c) => s + c.missingCount, 0),
      notYetGradedCount: cross.classes.reduce((s, c) => s + (c.notYetGradedCount || 0), 0),
      classCount: cross.classes.length,
    });
  }
  return byGrade;
}

/**
 * A class's own figures (the counted pool), plus what staff see beside them:
 * the average with everyone in it and how many students are left out.
 */
function classFigures(cls) {
  return {
    classAvg: classStats.classAverage(cls, COUNTED),
    classMedian: classStats.classMedian(cls, COUNTED),
    classAvgAll: classStats.classAverage(cls, EVERYONE),
    leftOutCount: classStats.leftOutCount(cls),
  };
}

/** Shape the byGrade section of the overview response. */
function buildByGrade(matrix) {
  const byGrade = groupStudentsByGrade(matrix);
  const out = [];
  for (const [grade, students] of byGrade.entries()) {
    const pcts = students.map((s) => s.overallAvg).filter((p) => p != null);
    out.push({
      grade,
      studentCount: students.length,
      stats: stats.summarize(pcts),
      histogram: stats.histogram(pcts),
      students: students.sort((a, b) => (b.overallAvg ?? -1) - (a.overallAvg ?? -1)),
    });
  }
  return out.sort((a, b) => gradeSortKey(a.grade) - gradeSortKey(b.grade));
}

/** Shape the bySubject section of the overview response. */
function buildBySubject(matrix) {
  const bySubject = new Map(); // subject -> { classes: [], studentPcts: [] }
  for (const cls of matrix.classes.values()) {
    const subject = cls.subject || 'Unspecified';
    if (!bySubject.has(subject)) bySubject.set(subject, { classes: [], studentPcts: [] });
    const entry = bySubject.get(subject);
    entry.classes.push({
      classId: cls.classId,
      grade: cls.grade,
      teacherName: cls.teacherName,
      studentCount: cls.students.size,
      // How many students have a grade in the class (the roll-up's pool), so a
      // grade's subject average can be weighted by it (Muley's get_subject_averages).
      gradedCount: classStats.everyonePcts(cls).length,
      ...classFigures(cls),
      termId: cls.termId,
    });
    // The subject's own figures count every student (roll-up).
    entry.studentPcts.push(...classStats.everyonePcts(cls));
  }

  const out = [];
  for (const [subject, entry] of bySubject.entries()) {
    out.push({
      subject,
      classCount: entry.classes.length,
      stats: stats.summarize(entry.studentPcts),
      histogram: stats.histogram(entry.studentPcts),
      classes: entry.classes.sort(
        (a, b) => gradeSortKey(a.grade) - gradeSortKey(b.grade) || (b.classAvg ?? -1) - (a.classAvg ?? -1),
      ),
    });
  }
  return out.sort((a, b) => a.subject.localeCompare(b.subject));
}

/** Grade/subject avg diffs between two matrices (current vs compare). */
function buildTermDiff(currentMatrix, compareMatrix) {
  const avgByGrade = (matrix) => {
    const map = new Map();
    for (const [grade, students] of groupStudentsByGrade(matrix).entries()) {
      const pcts = students.map((s) => s.overallAvg).filter((p) => p != null);
      map.set(grade, pcts.length ? stats.mean(pcts) : null);
    }
    return map;
  };
  const avgBySubject = (matrix) => {
    const map = new Map(); // subject -> pcts[]
    for (const cls of matrix.classes.values()) {
      const subject = cls.subject || 'Unspecified';
      if (!map.has(subject)) map.set(subject, []);
      map.get(subject).push(...classStats.everyonePcts(cls));
    }
    const out = new Map();
    for (const [subject, pcts] of map.entries()) {
      out.set(subject, pcts.length ? stats.mean(pcts) : null);
    }
    return out;
  };

  const curGrades = avgByGrade(currentMatrix);
  const prevGrades = avgByGrade(compareMatrix);
  const byGrade = [];
  for (const [grade, cur] of curGrades.entries()) {
    const prev = prevGrades.get(grade) ?? null;
    byGrade.push({
      grade,
      currentAvg: stats.round1(cur),
      previousAvg: stats.round1(prev),
      avgDiff: cur != null && prev != null ? stats.round1(cur - prev) : null,
    });
  }
  byGrade.sort((a, b) => gradeSortKey(a.grade) - gradeSortKey(b.grade));

  const curSubjects = avgBySubject(currentMatrix);
  const prevSubjects = avgBySubject(compareMatrix);
  const bySubject = [];
  for (const [subject, cur] of curSubjects.entries()) {
    const prev = prevSubjects.get(subject) ?? null;
    bySubject.push({
      subject,
      currentAvg: stats.round1(cur),
      previousAvg: stats.round1(prev),
      avgDiff: cur != null && prev != null ? stats.round1(cur - prev) : null,
    });
  }
  bySubject.sort((a, b) => a.subject.localeCompare(b.subject));

  // Whole-school delta, computed over every student rather than averaged
  // from the grade rows, so it is exact instead of a weighted estimate.
  const schoolAvg = (matrix) => {
    const pcts = [];
    for (const students of groupStudentsByGrade(matrix).values()) {
      for (const s of students) if (s.overallAvg != null) pcts.push(s.overallAvg);
    }
    return pcts.length ? stats.mean(pcts) : null;
  };
  const cur = schoolAvg(currentMatrix);
  const prev = schoolAvg(compareMatrix);
  const school = {
    currentAvg: stats.round1(cur),
    previousAvg: stats.round1(prev),
    avgDiff: cur != null && prev != null ? stats.round1(cur - prev) : null,
  };

  return { school, byGrade, bySubject };
}

/**
 * Work-status roll-up for one class: how many gradable (leaf) assessments
 * nobody has a score for yet, how many are graded but still hidden from
 * parents, and when grading last happened. Categories (is_parent) are
 * skipped — they carry no scores of their own.
 */
function classWorkStatus(cls) {
  const scoredCount = new Map(); // assessmentId -> students with evidence (graded or missing)
  for (const stu of cls.students.values()) {
    for (const r of stu.rows) {
      const state = cellState(r);
      if (state !== 'graded' && state !== 'missing') continue;
      scoredCount.set(r.assessment_id, (scoredCount.get(r.assessment_id) || 0) + 1);
    }
  }

  const leaves = cls.assessments.filter((a) => !a.is_parent);
  let ungradedAssessments = 0;
  let unpublishedGraded = 0;
  let lastGradedDate = null;
  for (const a of leaves) {
    if (!scoredCount.get(a.assessment_id)) {
      ungradedAssessments += 1;
      continue;
    }
    if (!a.is_published) unpublishedGraded += 1;
    if (a.date) {
      const iso = typeof a.date === 'string' ? a.date.slice(0, 10) : a.date.toISOString().slice(0, 10);
      if (!lastGradedDate || iso > lastGradedDate) lastGradedDate = iso;
    }
  }
  return { assessmentCount: leaves.length, ungradedAssessments, unpublishedGraded, lastGradedDate };
}

/**
 * Per-assessment stats for a class (avg/median/completion/anomaly), over the
 * counted pool, with the average including everyone beside it for staff.
 */
function buildAssessmentStats(cls) {
  const counted = classStats.assessmentPools(cls, COUNTED);
  const everyone = classStats.assessmentPools(cls, EVERYONE);
  const out = [];
  for (const a of cls.assessments) {
    if (a.parent_assessment_id) continue; // top-level only in the stats table

    const { pcts, eligible } = counted.get(a.assessment_id);
    const summary = stats.summarize(pcts);
    const completionRate = eligible > 0 ? Math.round((pcts.length / eligible) * 1000) / 1000 : 0;
    out.push({
      assessmentId: a.assessment_id,
      name: a.name,
      date: a.date,
      weightPoints: a.weight_points != null ? parseFloat(a.weight_points) : null,
      isParent: Boolean(a.is_parent),
      completionRate,
      stats: summary,
      histogram: stats.histogram(pcts),
      avgAll: stats.round1(stats.mean(everyone.get(a.assessment_id).pcts)),
      leftOutCount: classStats.leftOutCount(cls, a.assessment_id),
      modifiedCount: classStats.modifiedCount(cls, a.assessment_id),
      // Heuristic anomaly flag: very low class average or very high spread.
      isAnomalous: summary != null && (summary.avg < 50 || summary.stdDev > 25),
    });
  }
  return out;
}

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/overview?termId=&engine=&compareTerm=
// ────────────────────────────────────────────────────────────────────
const getOverview = async (req, res) => {
  const { school } = req.user;
  const { termId } = req.query;
  if (!termId) {
    return res.status(400).json({ status: 'failed', message: 'Missing required query parameter: termId' });
  }
  // Comparison is per-term only: meaningless when viewing all terms combined.
  const compareTerm =
    termId === engine.ALL_TERMS || req.query.compareTerm === engine.ALL_TERMS
      ? null
      : req.query.compareTerm;

  try {
    const eng = engine.normalizeEngine(req.query.engine);
    const [matrix, compareMatrix, termsRes] = await Promise.all([
      engine.buildAnalyticsMatrix(school, termId, eng),
      compareTerm ? engine.buildAnalyticsMatrix(school, compareTerm, eng) : Promise.resolve(null),
      db.query(q.selectTermsBySchool, [school]),
    ]);

    const byGrade = buildByGrade(matrix);
    const allPcts = byGrade.flatMap((g) => g.students.map((s) => s.overallAvg).filter((p) => p != null));

    const data = {
      termId,
      engine: eng,
      terms: termsRes.rows,
      school: {
        stats: stats.summarize(allPcts),
        histogram: stats.histogram(allPcts),
        totalStudents: matrix.students.size,
        totalClasses: matrix.classes.size,
      },
      byGrade,
      bySubject: buildBySubject(matrix),
    };
    if (compareMatrix) {
      data.compareTermId = compareTerm;
      data.termDiff = buildTermDiff(matrix, compareMatrix);
    }

    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching analytics overview' });
  }
};

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/class/:classId?termId=&engine=
// ────────────────────────────────────────────────────────────────────
const getClassDetail = async (req, res) => {
  const { school } = req.user;
  const { classId } = req.params;

  try {
    const eng = engine.normalizeEngine(req.query.engine);

    let termId = req.query.termId;
    if (!termId) {
      const { rows } = await db.query(q.selectTermIdForClass, [classId, school]);
      if (rows.length === 0) {
        return res.status(404).json({ status: 'failed', message: 'Class not found' });
      }
      termId = rows[0].term_id;
    }

    const matrix = await engine.buildAnalyticsMatrix(school, termId, eng);
    const cls = matrix.classes.get(classId);
    if (!cls) {
      return res.status(404).json({ status: 'failed', message: 'Class not found for this term' });
    }

    // Student rows: finalPct + rank + percentile + raw per-assessment scores.
    // Everyone is listed with their own grade; rank and percentile are over
    // the counted pool, so a student left out of the class has neither.
    const classPcts = classStats.classPcts(cls, COUNTED);
    const everyonePcts = classStats.everyonePcts(cls);
    const ranks = classStats.rankInClass(cls);
    const ranked = [...cls.students.values()].sort((a, b) => (b.finalPct ?? -1) - (a.finalPct ?? -1));

    const students = ranked.map((stu) => ({
      studentId: stu.studentId,
      studentName: stu.studentName,
      finalPct: stats.round1(stu.finalPct),
      rank: ranks.get(stu.studentId).rank,
      percentileInClass: ranks.get(stu.studentId).percentile,
      leftOut: Boolean(stu.leftOut?.wholeClass),
      leftOutAssessmentIds: stu.leftOut ? [...stu.leftOut.assessmentIds] : [],
      coverage: stu.coverage,
      missingCount: stu.missingCount,
      excludedCount: stu.excludedCount,
      notYetGradedCount: stu.notYetGradedCount,
      assessmentScores: stu.rows.map((r) => ({
        assessmentId: r.assessment_id,
        name: r.assessment_name,
        score: r.score == null ? null : parseFloat(r.score),
        maxScore: r.max_score == null ? null : parseFloat(r.max_score),
        status: cellState(r),
        isExcluded: Boolean(r.is_excluded),
        isParent: Boolean(r.is_parent),
        parentAssessmentId: r.parent_assessment_id,
        modified: isEffectivelyModified(r),
        modifiedLabel: isEffectivelyModified(r) ? r.modified_label ?? null : null,
      })),
    }));

    const assessments = buildAssessmentStats(cls);
    const trend = assessments
      .filter((a) => a.date != null && a.stats != null)
      .sort((a, b) => new Date(a.date) - new Date(b.date))
      .map((a) => ({ assessmentId: a.assessmentId, name: a.name, date: a.date, classAvgPct: a.stats.avg }));

    return res.status(200).json({
      status: 'success',
      data: {
        classId: cls.classId,
        subject: cls.subject,
        grade: cls.grade,
        teacherName: cls.teacherName,
        termId,
        engine: eng,
        summary: {
          stats: stats.summarize(classPcts),
          histogram: stats.histogram(classPcts),
          avgAll: stats.round1(stats.mean(everyonePcts)),
          medianAll: stats.round1(stats.median(everyonePcts)),
          leftOutCount: classStats.leftOutCount(cls),
        },
        students,
        assessments,
        trend,
      },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching class analytics' });
  }
};

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/student/:studentId?termId=&engine=&compareTerm=
// ────────────────────────────────────────────────────────────────────
const getStudentDetail = async (req, res) => {
  const { school } = req.user;
  const { studentId } = req.params;
  const { termId } = req.query;
  if (!termId) {
    return res.status(400).json({ status: 'failed', message: 'Missing required query parameter: termId' });
  }
  const compareTerm =
    termId === engine.ALL_TERMS || req.query.compareTerm === engine.ALL_TERMS
      ? null
      : req.query.compareTerm;

  try {
    // Shared with the student profile (GET /api/students/:id/grades).
    const data = await buildStudentTermDetail(school, studentId, termId, { compareTerm });
    if (!data) {
      return res.status(404).json({ status: 'failed', message: 'Student not found for this term' });
    }
    return res.status(200).json({ status: 'success', data });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching student analytics' });
  }
};

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/snapshot?termId=&engine=
// Compact per-student records for the AI features / at-risk watchlist.
// ────────────────────────────────────────────────────────────────────
const getAiSnapshot = async (req, res) => {
  const { school } = req.user;
  const { termId } = req.query;
  if (!termId) {
    return res.status(400).json({ status: 'failed', message: 'Missing required query parameter: termId' });
  }

  try {
    const snapshot = await engine.buildAiSnapshot(school, termId, req.query.engine);
    return res.status(200).json({ status: 'success', data: snapshot });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching analytics snapshot' });
  }
};

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/classes-health?termId=&engine=
// Per-class grading health for the dashboard: average, missing work,
// ungraded and unpublished assessments. Holders of classes.all see every
// class (unless they ask for ?scope=mine); anyone else only the classes they
// own or co-teach (server-enforced, mirroring requireClassOwnership), so the
// same route serves both dashboards.
// ────────────────────────────────────────────────────────────────────
const getClassesHealth = async (req, res) => {
  const { school, userId } = req.user;
  const { termId } = req.query;
  if (!termId) {
    return res.status(400).json({ status: 'failed', message: 'Missing required query parameter: termId' });
  }
  if (!req.access || !req.access.isStaffView) {
    return res.status(403).json({ status: 'failed', message: 'Staff access required' });
  }

  try {
    const eng = engine.normalizeEngine(req.query.engine);
    const matrix = await engine.buildAnalyticsMatrix(school, termId, eng);

    let allowed = null; // null = every class in the school
    // ?scope=mine: only their own, even for classes.all (an admin who also
    // teaches: the dashboard's My classes).
    if (req.query.scope === 'mine' || !can(req, 'classes.all')) {
      const { rows } = await db.query(q.selectClassIdsForTeacher, [userId]);
      allowed = new Set(rows.map((r) => r.class_id));
    }

    const classes = [];
    for (const cls of matrix.classes.values()) {
      if (allowed && !allowed.has(cls.classId)) continue;
      const students = [...cls.students.values()];
      classes.push({
        classId: cls.classId,
        subject: cls.subject,
        grade: cls.grade,
        teacherName: cls.teacherName,
        termId: cls.termId,
        studentCount: students.length,
        ...classFigures(cls),
        missingCount: students.reduce((sum, s) => sum + s.missingCount, 0),
        notYetGradedCount: students.reduce((sum, s) => sum + (s.notYetGradedCount || 0), 0),
        studentIds: students.map((s) => s.studentId),
        ...classWorkStatus(cls),
      });
    }
    classes.sort(
      (a, b) => gradeSortKey(a.grade) - gradeSortKey(b.grade) || a.subject.localeCompare(b.subject),
    );

    return res.status(200).json({
      status: 'success',
      data: { termId, engine: eng, scope: allowed ? 'mine' : 'school', classes },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching class health' });
  }
};

// ────────────────────────────────────────────────────────────────────
// POST /api/analytics/invalidate-cache
// Body (all optional): { termId, engine } — always scoped to the JWT school.
// ────────────────────────────────────────────────────────────────────
const invalidateCache = async (req, res) => {
  const { school } = req.user;
  const { termId } = req.body || {};
  try {
    engine.invalidateCache(school, termId);
    return res.status(200).json({ status: 'success', message: 'Analytics cache invalidated' });
  } catch (error) {
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error invalidating analytics cache' });
  }
};

// ────────────────────────────────────────────────────────────────────
// GET /api/analytics/term-comparison?subject=&grade=&engine=
// Cross-term comparison for one subject+grade: per-term class stats plus
// every student's grade in each term (aligned by student), so a teacher can
// see how the same course moved Term 1 → Term 2. Always computed over the
// all-terms matrix.
// ────────────────────────────────────────────────────────────────────
const getTermComparison = async (req, res) => {
  const { school } = req.user;
  const { subject, grade } = req.query;
  if (!subject || !grade) {
    return res
      .status(400)
      .json({ status: 'failed', message: 'Missing required query parameters: subject, grade' });
  }

  try {
    const eng = engine.normalizeEngine(req.query.engine);
    const [matrix, termsRes] = await Promise.all([
      engine.buildAnalyticsMatrix(school, engine.ALL_TERMS, eng),
      db.query(q.selectTermsBySchool, [school]),
    ]);

    // term_id -> { name, startDate } and chronological order.
    const termMeta = new Map();
    termsRes.rows.forEach((t, i) => termMeta.set(t.term_id, { name: t.name, order: i }));

    // Classes of this subject+grade, grouped by term.
    const matching = [...matrix.classes.values()].filter(
      (c) => c.subject === subject && c.grade === grade
    );
    if (matching.length === 0) {
      return res.status(404).json({ status: 'failed', message: 'No classes for this subject and grade' });
    }

    const byTerm = new Map(); // termId -> { classIds[], teacherName, pcts[] }
    const studentMap = new Map(); // studentId -> { studentName, byTerm: {termId: pct} }

    for (const cls of matching) {
      let term = byTerm.get(cls.termId);
      if (!term) {
        term = { termId: cls.termId, classIds: [], teacherName: cls.teacherName, pcts: [] };
        byTerm.set(cls.termId, term);
      }
      term.classIds.push(cls.classId);
      // The course's own figures: the counted pool, like the class page.
      for (const stu of cls.students.values()) {
        if (stu.finalPct != null && classStats.inPool(stu, COUNTED)) term.pcts.push(stu.finalPct);
        let rec = studentMap.get(stu.studentId);
        if (!rec) {
          rec = { studentId: stu.studentId, studentName: stu.studentName, byTerm: {} };
          studentMap.set(stu.studentId, rec);
        }
        // If a student somehow has two classes in the same term, keep the first.
        if (rec.byTerm[cls.termId] == null) rec.byTerm[cls.termId] = stats.round1(stu.finalPct);
      }
    }

    // Ordered term summaries.
    const terms = [...byTerm.values()]
      .map((t) => ({
        termId: t.termId,
        termName: termMeta.get(t.termId)?.name ?? 'Term',
        order: termMeta.get(t.termId)?.order ?? 999,
        teacherName: t.teacherName,
        studentCount: t.pcts.length,
        stats: stats.summarize(t.pcts),
      }))
      .sort((a, b) => a.order - b.order);
    const orderedTermIds = terms.map((t) => t.termId);

    // Per-student rows with delta = last graded term − first graded term.
    const students = [...studentMap.values()]
      .map((rec) => {
        const present = orderedTermIds
          .map((tid) => ({ tid, pct: rec.byTerm[tid] }))
          .filter((x) => x.pct != null);
        const delta =
          present.length >= 2
            ? stats.round1(present[present.length - 1].pct - present[0].pct)
            : null;
        return { studentId: rec.studentId, studentName: rec.studentName, byTerm: rec.byTerm, delta };
      })
      .sort((a, b) => a.studentName.localeCompare(b.studentName));

    // Pooled (enrollment-weighted) average across every term's class.
    const allPcts = [...byTerm.values()].flatMap((t) => t.pcts);
    const combined = {
      avg: stats.round1(stats.mean(allPcts)),
      median: stats.round1(stats.median(allPcts)),
      classCount: matching.length,
      studentCount: studentMap.size,
    };

    return res.status(200).json({
      status: 'success',
      data: { subject, grade, engine: eng, terms, students, combined },
    });
  } catch (error) {
    if (error.statusCode === 400) {
      return res.status(400).json({ status: 'failed', message: error.message });
    }
    logger.error(error);
    return res.status(500).json({ status: 'failed', message: 'Error fetching term comparison' });
  }
};

module.exports = {
  getOverview,
  getClassDetail,
  getStudentDetail,
  getAiSnapshot,
  getTermComparison,
  getClassesHealth,
  invalidateCache,
};
