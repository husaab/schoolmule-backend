// services/nextTerm/index.js
//
// "Prepare next term" (School Settings): make a term match the one before it.
// Every term has its own classes and gradebooks, and making a term active
// moves nothing, so the next term's classes have to be there first.
//
// preview() says what is missing. apply() makes the changes the admin picked,
// all or none: it works the differences out again under a lock and acts only
// on the ones still there, so pressing twice or a stale page changes nothing
// extra. The earlier term is never written to, and no term is made active.

const { v4: uuidv4 } = require('uuid');
const db = require('../../config/database');
const termQueries = require('../../queries/term.queries');
const q = require('../../queries/nextTerm.queries');
const { buildPlan } = require('./plan');
const { termsForGrade } = require('../../utils/terms');

const dayOf = (d) => (d instanceof Date ? d.toISOString().slice(0, 10) : String(d ?? '').slice(0, 10));
const termView = (t) => (t ? {
  termId: t.term_id, name: t.name, startDate: dayOf(t.start_date), endDate: dayOf(t.end_date), isActive: Boolean(t.is_active),
} : null);

/**
 * The two terms to compare. `all` are one school year's, by start date.
 * With no `toTermId`, the one after the active term. A high school's own terms
 * are left out: its courses start over with other students.
 * @returns {{ from, to, reason }} reason: why there is nothing to compare, else null
 */
function pickTerms(all, toTermId) {
  const terms = termsForGrade(all, null);
  if (toTermId) {
    const at = terms.findIndex((t) => t.term_id === toTermId);
    if (at < 0) return { from: null, to: null, reason: 'not_found' };
    if (at === 0) return { from: null, to: terms[0], reason: 'first_term' };
    return { from: terms[at - 1], to: terms[at], reason: null };
  }
  const at = terms.findIndex((t) => t.is_active);
  if (at < 0) return { from: null, to: null, reason: 'no_active_term' };
  if (!terms[at + 1]) return { from: terms[at], to: null, reason: 'no_next_term' };
  return { from: terms[at], to: terms[at + 1], reason: null };
}

async function loadPlan(client, { school, schoolYearId, from, to }) {
  const { rows: classes } = await client.query(q.selectClasses, [school, schoolYearId, from.term_id, from.name, to.term_id, to.name]);
  const ids = classes.map((c) => c.class_id);
  // One at a time: `client` may be a single connection in a transaction.
  const { rows: rosters } = await client.query(q.selectRosters, [ids]);
  const { rows: coTeachers } = await client.query(q.selectCoTeachers, [ids]);
  const { rows: assessmentCounts } = await client.query(q.selectAssessmentCounts, [ids]);
  const { rows: marked } = await client.query(q.selectMarked, [classes.filter((c) => !c.in_from).map((c) => c.class_id)]);
  return buildPlan({ classes, rosters, coTeachers, assessmentCounts, marked });
}

async function preview({ school, schoolYearId, toTermId }) {
  const { rows: terms } = await db.query(termQueries.selectTermsBySchool, [school, schoolYearId]);
  const { from, to, reason } = pickTerms(terms, toTermId);
  const head = { from: termView(from), to: termView(to), reason };
  if (reason) return { ...head, plan: null };
  return { ...head, plan: await loadPlan(db, { school, schoolYearId, from, to }) };
}

const pairKey = (a, b) => `${a}|${b}`;
const picked = (list, idField) => new Set(list.map((x) => pairKey(x.classId, x[idField])));

/** Copies names, weights and maximum marks into classes with an empty gradebook. No marks, no dates. */
async function copyAssessments(client, pairs) {
  if (!pairs.length) return { classes: 0, assessments: 0 };
  const { rows } = await client.query(q.selectAssessments, [[...new Set(pairs.map((p) => p.fromClassId))]]);
  const cols = { id: [], classId: [], name: [], percent: [], points: [], parent: [], isParent: [], sort: [], max: [] };
  let classes = 0;
  for (const { fromClassId, classId } of pairs) {
    const source = rows.filter((r) => r.class_id === fromClassId);
    if (source.length) classes += 1;
    const newId = new Map(source.map((r) => [r.assessment_id, uuidv4()]));
    for (const r of source) {
      cols.id.push(newId.get(r.assessment_id));
      cols.classId.push(classId);
      cols.name.push(r.name);
      cols.percent.push(r.weight_percent);
      cols.points.push(r.weight_points);
      cols.parent.push(newId.get(r.parent_assessment_id) ?? null);
      cols.isParent.push(Boolean(r.is_parent));
      cols.sort.push(Number(r.sort_order) || 0);
      cols.max.push(r.max_score);
    }
  }
  if (cols.id.length) {
    await client.query(q.insertAssessments, [
      cols.id, cols.classId, cols.name, cols.percent, cols.points, cols.parent, cols.isParent, cols.sort, cols.max,
    ]);
  }
  return { classes, assessments: cols.id.length };
}

/**
 * @param choice { newClassIds, students, coTeachers, teacherClassIds, removals, copyAssessments }
 *   students and removals: [{ classId, studentId }]; coTeachers: [{ classId, teacherId }]
 * @returns counts of what changed, or null when the terms aren't the ones previewed
 */
async function apply({ school, schoolYearId, userId, fromTermId, toTermId, choice }) {
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(q.lock, [school]);
    const { rows: terms } = await client.query(termQueries.selectTermsBySchool, [school, schoolYearId]);
    const { from, to, reason } = pickTerms(terms, toTermId);
    if (reason || from.term_id !== fromTermId) {
      await client.query('ROLLBACK');
      return null;
    }
    const plan = await loadPlan(client, { school, schoolYearId, from, to });

    const wantNew = new Set(choice.newClassIds);
    const newFrom = plan.newClasses.filter((c) => wantNew.has(c.classId)).map((c) => c.classId);
    let created = [];
    if (newFrom.length) {
      ({ rows: created } = await client.query(q.insertClasses, [newFrom, to.term_id, to.name]));
      const ids = created.map((c) => c.class_id);
      await client.query(q.copyCommentBanks, [ids, userId]);
      await client.query(q.copyRosters, [ids]);
      await client.query(q.copyCoTeachers, [ids]);
      await client.query(q.copyStatsExclusions, [ids, created.map((c) => c.copied_from_class_id), ids.map(() => null)]);
    }

    const wantStudents = picked(choice.students, 'studentId');
    const adds = plan.studentsToAdd.filter((s) => wantStudents.has(pairKey(s.classId, s.studentId)));
    if (adds.length) {
      await client.query(q.addStudents, [adds.map((s) => s.classId), adds.map((s) => s.studentId)]);
      await client.query(q.copyStatsExclusions, [
        adds.map((s) => s.classId), adds.map((s) => s.fromClassId), adds.map((s) => s.studentId),
      ]);
    }

    const wantRemovals = picked(choice.removals, 'studentId');
    const removals = plan.extraStudents.filter((s) => !s.hasMarks && wantRemovals.has(pairKey(s.classId, s.studentId)));
    if (removals.length) await client.query(q.removeStudents, [removals.map((s) => s.classId), removals.map((s) => s.studentId)]);

    const wantHelpers = picked(choice.coTeachers, 'teacherId');
    const helpers = plan.coTeachersToAdd.filter((t) => wantHelpers.has(pairKey(t.classId, t.teacherId)));
    if (helpers.length) await client.query(q.addCoTeachers, [helpers.map((t) => t.classId), helpers.map((t) => t.teacherId)]);

    const wantTeachers = new Set(choice.teacherClassIds);
    const changes = plan.teacherChanges.filter((t) => wantTeachers.has(t.classId));
    if (changes.length) {
      const ids = changes.map((t) => t.classId);
      await client.query(q.setLeadTeachers, [ids, changes.map((t) => t.fromClassId)]);
      const staying = changes.filter((t) => t.currentIsCoTeacher);
      if (staying.length) await client.query(q.addCoTeachers, [staying.map((t) => t.classId), staying.map((t) => t.current.teacherId)]);
      await client.query(q.dropLeadsFromCoTeachers, [ids]);
    }

    let copied = { classes: 0, assessments: 0 };
    if (choice.copyAssessments) {
      copied = await copyAssessments(client, [
        ...created.map((c) => ({ fromClassId: c.copied_from_class_id, classId: c.class_id })),
        ...plan.emptyGradebooks,
      ]);
    }
    await client.query('COMMIT');
    return {
      classesCreated: created.length,
      studentsAdded: new Set(adds.map((s) => s.studentId)).size,
      placesAdded: adds.length,
      studentsRemoved: new Set(removals.map((s) => s.studentId)).size,
      coTeachersAdded: new Set(helpers.map((t) => t.teacherId)).size,
      teachersChanged: changes.length,
      assessmentsCopied: copied.assessments,
      gradebooksFilled: copied.classes,
    };
  } catch (error) {
    await client.query('ROLLBACK').catch(() => {});
    throw error;
  } finally {
    client.release();
  }
}

module.exports = { preview, apply, pickTerms };
