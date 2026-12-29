// services/nextTerm/plan.js
//
// What a term is missing compared with the term before it. Pure: the rows in,
// the differences out. The preview shows it and the apply step works it out
// again, so only a difference that is still there is ever acted on.

const subjectKey = (subject) => String(subject ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const groupKey = (c) => `${c.grade}|${subjectKey(c.subject)}`;

/** rows -> Map(class_id -> rows) */
function byClass(rows) {
  const map = new Map();
  for (const row of rows) {
    if (!map.has(row.class_id)) map.set(row.class_id, []);
    map.get(row.class_id).push(row);
  }
  return map;
}

/**
 * Pairs each class with its counterpart in the next term, one to one:
 * first the class it was copied into, then the same grade and subject. Two
 * sections share both, so the most students in common wins, then the same
 * lead teacher, then the same spelling. A copy with another subject (renamed,
 * or used as a template) is its counterpart only if nothing else is.
 * @returns {Map<string, object>} from class_id -> to class
 */
function matchClasses(fromClasses, toClasses, studentsOf) {
  const pairs = new Map();
  const taken = new Set();
  const pair = (from, to) => {
    pairs.set(from.class_id, to);
    taken.add(to.class_id);
  };

  const fromById = new Map(fromClasses.map((c) => [c.class_id, c]));
  const liveFirst = [...toClasses].sort((a, b) => Number(a.archived) - Number(b.archived));
  const pairCopies = (fits) => {
    for (const to of liveFirst) {
      const from = fromById.get(to.copied_from_class_id);
      if (from && fits(from, to) && !pairs.has(from.class_id) && !taken.has(to.class_id)) pair(from, to);
    }
  };
  pairCopies((from, to) => groupKey(from) === groupKey(to));

  const candidates = [];
  const openTo = new Map();
  for (const to of toClasses) {
    if (taken.has(to.class_id)) continue;
    const key = groupKey(to);
    if (!openTo.has(key)) openTo.set(key, []);
    openTo.get(key).push(to);
  }
  for (const from of fromClasses) {
    if (pairs.has(from.class_id)) continue;
    const mine = studentsOf(from.class_id);
    for (const to of openTo.get(groupKey(from)) ?? []) {
      let shared = 0;
      for (const id of studentsOf(to.class_id)) if (mine.has(id)) shared += 1;
      candidates.push({
        from, to, shared,
        live: Number(!from.archived) + Number(!to.archived),
        lead: Number(Boolean(from.teacher_id) && from.teacher_id === to.teacher_id),
        spelling: Number(from.subject === to.subject),
      });
    }
  }
  candidates.sort((a, b) => b.live - a.live || b.shared - a.shared || b.lead - a.lead || b.spelling - a.spelling);
  for (const { from, to } of candidates) {
    if (!pairs.has(from.class_id) && !taken.has(to.class_id)) pair(from, to);
  }
  pairCopies((from, to) => from.grade === to.grade);
  return pairs;
}

const teacherOf = (c) => ({ teacherId: c.teacher_id ?? null, name: (c.teacher_name ?? '').trim() || 'No teacher' });

/**
 * How to name a class: its grade and subject, and for one of several sections
 * of the same subject, what tells it apart (its teacher; how many students
 * too, when the sections share the teacher).
 */
function labeller(classes, studentsOf) {
  const sections = new Map();
  for (const c of classes) if (!c.archived) sections.set(groupKey(c), [...(sections.get(groupKey(c)) ?? []), c]);
  return (c) => {
    const twins = (sections.get(groupKey(c)) ?? []).filter((t) => t.class_id !== c.class_id);
    const { name } = teacherOf(c);
    const size = studentsOf(c.class_id).size;
    const section = !twins.length ? null
      : twins.some((t) => teacherOf(t).name === name) ? `${name}, ${size} student${size === 1 ? '' : 's'}` : name;
    return { classId: c.class_id, grade: c.grade, subject: c.subject.trim(), section };
  };
}

/**
 * @param rows.classes          selectClasses rows (in_from says which term)
 * @param rows.rosters          selectRosters rows
 * @param rows.coTeachers       selectCoTeachers rows
 * @param rows.assessmentCounts selectAssessmentCounts rows
 * @param rows.marked           selectMarked rows, for the later term's classes
 */
function buildPlan({ classes, rosters, coTeachers, assessmentCounts, marked }) {
  const fromClasses = classes.filter((c) => c.in_from);
  const toClasses = classes.filter((c) => !c.in_from);
  const rosterOf = byClass(rosters);
  const coTeachersOf = byClass(coTeachers);
  const idSets = new Map();
  const studentsOf = (classId) => {
    if (!idSets.has(classId)) idSets.set(classId, new Set((rosterOf.get(classId) ?? []).map((r) => r.student_id)));
    return idSets.get(classId);
  };
  const assessments = new Map(assessmentCounts.map((r) => [r.class_id, r.n]));
  const hasMarks = new Set(marked.map((r) => `${r.class_id}|${r.student_id}`));

  const pairs = matchClasses(fromClasses, toClasses, studentsOf);
  const fromLabel = labeller(fromClasses, studentsOf);
  const toLabel = labeller(toClasses, studentsOf);
  const plan = {
    fromCount: fromClasses.filter((c) => !c.archived).length,
    toCount: toClasses.filter((c) => !c.archived).length,
    grades: [...new Set(fromClasses.filter((c) => !c.archived).map((c) => c.grade))],
    newClasses: [], studentsToAdd: [], coTeachersToAdd: [], teacherChanges: [], extraStudents: [], movedStudents: [], onlyInNext: [],
    // Classes already there whose gradebook is empty while the earlier one isn't.
    emptyGradebooks: [],
  };

  for (const from of fromClasses) {
    if (from.archived) continue;
    const to = pairs.get(from.class_id);
    const students = rosterOf.get(from.class_id) ?? [];
    const helpers = coTeachersOf.get(from.class_id) ?? [];
    if (!to) {
      plan.newClasses.push({
        ...fromLabel(from), teacherName: teacherOf(from).name, studentCount: students.length,
        hasAssessments: (assessments.get(from.class_id) ?? 0) > 0,
      });
      continue;
    }
    // Archived on purpose: it counts as there, and stays as it is.
    if (to.archived) continue;

    const target = { ...toLabel(to), fromClassId: from.class_id };
    const inTo = studentsOf(to.class_id);
    for (const s of students) {
      if (!inTo.has(s.student_id)) plan.studentsToAdd.push({ ...target, studentId: s.student_id, studentName: s.name });
    }
    const inFrom = studentsOf(from.class_id);
    for (const s of rosterOf.get(to.class_id) ?? []) {
      if (inFrom.has(s.student_id)) continue;
      plan.extraStudents.push({
        ...target, studentId: s.student_id, studentName: s.name, hasMarks: hasMarks.has(`${to.class_id}|${s.student_id}`),
      });
    }

    if (from.teacher_id && from.lead_teaches && from.teacher_id !== to.teacher_id) {
      plan.teacherChanges.push({
        ...target, from: teacherOf(from), current: teacherOf(to),
        // They help in this class in the earlier term, so after a change they still do.
        currentIsCoTeacher: helpers.some((t) => t.teacher_id === to.teacher_id),
      });
    }
    const already = new Set((coTeachersOf.get(to.class_id) ?? []).map((t) => t.teacher_id));
    for (const t of helpers) {
      if (already.has(t.teacher_id) || t.teacher_id === to.teacher_id) continue;
      plan.coTeachersToAdd.push({ ...target, teacherId: t.teacher_id, teacherName: t.name });
    }
    if ((assessments.get(from.class_id) ?? 0) > 0 && !assessments.get(to.class_id)) plan.emptyGradebooks.push(target);
  }

  // In another section of the same subject next term: moved on purpose, so
  // neither missing from the old section nor extra in the new one.
  const placeKey = (s) => `${groupKey(s)}|${s.studentId}`;
  const missing = new Set(plan.studentsToAdd.map(placeKey));
  plan.movedStudents = plan.extraStudents.filter((s) => missing.has(placeKey(s)));
  const moved = new Set(plan.movedStudents.map(placeKey));
  plan.studentsToAdd = plan.studentsToAdd.filter((s) => !moved.has(placeKey(s)));
  plan.extraStudents = plan.extraStudents.filter((s) => !moved.has(placeKey(s)));

  const paired = new Map([...pairs].map(([fromId, to]) => [to.class_id, fromId]));
  const archivedFrom = new Set(fromClasses.filter((c) => c.archived).map((c) => c.class_id));
  for (const to of toClasses) {
    if (to.archived) continue;
    const fromId = paired.get(to.class_id);
    if (fromId && !archivedFrom.has(fromId)) continue;
    plan.onlyInNext.push({
      ...toLabel(to), teacherName: teacherOf(to).name, studentCount: studentsOf(to.class_id).size, archivedBefore: Boolean(fromId),
    });
  }
  return plan;
}

module.exports = { buildPlan, matchClasses, subjectKey };
